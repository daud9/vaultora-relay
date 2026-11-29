import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import * as localVault from "./lib/localVault";
import * as wallet from "./lib/wallet";
import * as passkeyWallet from "./lib/passkeyWallet";
import { fakeIndexedDB, resetFakeIdb } from "./relay/__tests__/fakeIdb";

vi.mock("./lib/passkeyWallet", () => ({
  PasskeyAmbiguousError: class extends Error {
    candidates: string[];
    constructor(candidates: string[]) {
      super("This passkey is linked to more than one smart account.");
      this.name = "PasskeyAmbiguousError";
      this.candidates = candidates;
    }
  },
  addBackupPasskey: vi.fn(),
  connectPasskeyWallet: vi.fn(),
  connectPasskeyWalletToContract: vi.fn(),
  createPasskeyWallet: vi.fn(),
  disconnectPasskeyWallet: vi.fn(),
  explorerAccountUrl: (address: string) => `https://stellar.expert/explorer/testnet/account/${address}`,
  fundPasskeyWallet: vi.fn(),
  getNativeBalance: vi.fn(async () => null),
  getPasskeyKit: vi.fn(() => ({})),
  getPasskeyRegistryDeps: vi.fn(() => undefined),
  passkeyErrorMessage: vi.fn((error: unknown) => (error instanceof Error ? error.message : "Passkey error")),
  restorePasskeySession: vi.fn(async () => null),
}));

vi.mock("./lib/localVault", () => ({
  addActivity: vi.fn(),
  createVaultSession: vi.fn(),
  decryptDocument: vi.fn(),
  deleteDocument: vi.fn(),
  deleteSavedLink: vi.fn(),
  deleteWorkspace: vi.fn(),
  getVaultStorageEstimate: vi.fn(),
  hasLocalVault: vi.fn(),
  listActivity: vi.fn(),
  listDocuments: vi.fn(),
  listSavedLinks: vi.fn(),
  listWorkspaces: vi.fn(),
  lockVaultSession: vi.fn(),
  metadataFingerprint: vi.fn(),
  saveDocument: vi.fn(),
  saveSavedLink: vi.fn(),
  saveWorkspace: vi.fn(),
  unlockVaultSession: vi.fn(),
  updateDocument: vi.fn(),
}));

const session = {} as localVault.VaultSession;

function setEmptyVaultMocks() {
  vi.mocked(localVault.hasLocalVault).mockResolvedValue(false);
  vi.mocked(localVault.createVaultSession).mockResolvedValue(session);
  vi.mocked(localVault.unlockVaultSession).mockResolvedValue(session);
  vi.mocked(localVault.listDocuments).mockResolvedValue([]);
  vi.mocked(localVault.listWorkspaces).mockResolvedValue([]);
  vi.mocked(localVault.listSavedLinks).mockResolvedValue([]);
  vi.mocked(localVault.listActivity).mockResolvedValue([]);
  vi.mocked(localVault.addActivity).mockResolvedValue({ type: "vault.created", at: new Date().toISOString(), entityId: "vault", label: "Encrypted vault created" });
  vi.mocked(localVault.getVaultStorageEstimate).mockResolvedValue({ usage: 0, quota: 0 });
  vi.mocked(localVault.lockVaultSession).mockImplementation(() => undefined);
  vi.mocked(localVault.saveSavedLink).mockImplementation(async (_session, input) => ({
    ...input,
    id: input.id ?? "link-id",
    createdAt: input.createdAt ?? new Date().toISOString(),
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  }));
}

/** Mock for POST /api/email-otp, routing on the action field. */
function otpFetchMock(options: {
  status?: Record<string, unknown>;
  correctCode?: string;
  sendError?: { status: number; payload: unknown };
  resendAvailableInMs?: number;
} = {}) {
  const correct = options.correctCode ?? "123456";
  return vi.fn(async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      action: string;
      email?: string;
      code?: string;
      contractId?: string;
    };
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    if (body.action === "send" || body.action === "resend") {
      if (options.sendError) {
        return { ok: false, status: options.sendError.status, json: async () => options.sendError!.payload };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          sent: true,
          email: body.email,
          sentAt: iso(0),
          expiresAt: iso(600_000),
          resendAvailableAt: iso(options.resendAvailableInMs ?? 60_000),
        }),
      };
    }
    if (body.action === "verify") {
      if (body.code === correct) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, verified: true, email: body.email, verifiedAt: iso(0) }),
        };
      }
      return {
        ok: false,
        status: 400,
        json: async () => ({
          success: false,
          error: "invalid_code",
          message: "That code is not correct.",
          attemptsRemaining: 4,
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        email: null,
        codeSent: false,
        sentAt: null,
        expiresAt: null,
        resendAvailableAt: null,
        verified: false,
        verifiedAt: null,
        providerConfigured: true,
        persistentStore: true,
        ...(options.status ?? {}),
      }),
    };
  });
}

function fillOtp(code: string) {
  const boxes = screen.getAllByLabelText(/Digit \d of 6/);
  expect(boxes).toHaveLength(6);
  for (let i = 0; i < 6; i++) fireEvent.change(boxes[i], { target: { value: code[i] } });
}

async function openPasskeyCreate(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Connect wallet" }));
  await user.click(screen.getByRole("menuitem", { name: /Create wallet with passkey/ }));
  const dialog = screen.getByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Create wallet with passkey" }));
}

const passkeyAddress = "C" + "B".repeat(55);

function mockCreatePasskeyWallet() {
  return vi.mocked(passkeyWallet.createPasskeyWallet).mockResolvedValue({
    wallet: {
      address: passkeyAddress,
      network: { network: "Testnet", networkPassphrase: "Test SDF Network ; September 2015" },
      kind: "passkey",
      provider: "Passkey smart account",
      credentialId: "cred-1",
      balance: null,
    },
    transactionHash: "deploy-hash",
  });
}

async function createEmptyVault() {
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole("heading", { name: "Set up your vault" });
  await user.type(screen.getByLabelText("Vault passphrase"), "correct horse battery staple");
  await user.type(screen.getByLabelText("Confirm passphrase"), "correct horse battery staple");
  await user.click(screen.getByRole("button", { name: "Create encrypted vault" }));
  await screen.findByRole("heading", { name: /Your documents, in your hands\./ });
  return user;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  // restoreAllMocks does not reset vi.fn() implementations, so reset the
  // passkey mocks explicitly — otherwise a restore mock set by one test
  // leaks into the next and silently connects a wallet there.
  vi.mocked(passkeyWallet.restorePasskeySession).mockResolvedValue(null);
  vi.mocked(passkeyWallet.createPasskeyWallet).mockReset();
  vi.mocked(passkeyWallet.connectPasskeyWallet).mockReset();
  vi.mocked(passkeyWallet.connectPasskeyWalletToContract).mockReset();
  vi.mocked(passkeyWallet.addBackupPasskey).mockReset();
  vi.mocked(passkeyWallet.disconnectPasskeyWallet).mockReset();
  vi.mocked(passkeyWallet.fundPasskeyWallet).mockReset();
  vi.mocked(passkeyWallet.getNativeBalance).mockResolvedValue(null);
  setEmptyVaultMocks();
  vi.stubGlobal("fetch", otpFetchMock());
  window.localStorage.clear();
  window.location.hash = "#overview";
});

describe("VAULTORA Phase 1 app", () => {
  it("creates an empty encrypted local vault and shows real zero states without fabricated data", async () => {
    await createEmptyVault();

    expect(localVault.createVaultSession).toHaveBeenCalledWith("correct horse battery staple");
    expect(screen.getAllByText("Encrypted on this device").length).toBeGreaterThan(0);
    expect(screen.getByText("Your vault is stored in this browser. Cloud sync and guardian recovery are not configured.")).toBeTruthy();
    expect(screen.getByText("Your vault is empty")).toBeTruthy();
    expect(document.body.textContent).not.toContain(String.fromCharCode(0x2014));
  });

  it("routes to Recovery Shield and Settings and closes the vault session when locked", async () => {
    const user = await createEmptyVault();

    await user.click(screen.getByRole("button", { name: "Recovery Shield" }));
    expect(await screen.findByRole("heading", { name: "Recovery Shield", level: 2 })).toBeTruthy();
    expect(screen.getByText("No guardian recovery is enabled for this vault.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: "Storage and encryption" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Lock vault" }));
    expect(await screen.findByRole("heading", { name: "Unlock your vault" })).toBeTruthy();
    expect(localVault.lockVaultSession).toHaveBeenCalledWith(session);
  });

  it("locks the vault after 15 minutes of inactivity", async () => {
    const timeoutSpy = vi.spyOn(window, "setTimeout");
    await createEmptyVault();
    const idleCallback = timeoutSpy.mock.calls
      .filter(([, delay]) => delay === 15 * 60 * 1000)
      .map(([handler]) => handler)
      .find((handler) => typeof handler === "function") as (() => void) | undefined;
    expect(idleCallback).toBeDefined();

    const dateNow = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60 * 1000);
    try {
      act(() => idleCallback?.());
      expect(await screen.findByRole("heading", { name: "Unlock your vault" })).toBeTruthy();
      expect(localVault.lockVaultSession).toHaveBeenCalledWith(session);
    } finally {
      dateNow.mockRestore();
      timeoutSpy.mockRestore();
    }
  });

  it("labels an unchecked document Not checked rather than Not registered", async () => {
    const user = await createEmptyVault();
    const doc: localVault.VaultDocument = {
      id: "document-id",
      metadata: {
        fileName: "report.txt",
        mimeType: "text/plain",
        size: 1,
        createdAt: "2026-11-23T00:00:00.000Z",
        updatedAt: "2026-11-23T00:00:00.000Z",
        digest: "a".repeat(64),
        starred: false,
      },
    };
    vi.mocked(localVault.saveDocument).mockResolvedValue(doc);
    vi.mocked(localVault.listDocuments).mockResolvedValue([doc]);

    await user.upload(screen.getByLabelText("Choose document to encrypt"), new File(["x"], "report.txt", { type: "text/plain" }));

    expect(await screen.findByRole("heading", { name: "report.txt" })).toBeTruthy();
    expect(screen.getByText("Not checked").classList.contains("status-pill")).toBe(true);
    expect(screen.queryByText("No matching record")).toBeNull();
  });

  it("rejects unsafe saved-link schemes before persistence", async () => {
    const user = await createEmptyVault();
    await user.click(screen.getByRole("button", { name: "Saved Links" }));
    await screen.findByRole("heading", { name: "Saved Links", level: 2 });
    await user.click(screen.getAllByRole("button", { name: "Save a link" })[0]);
    await user.type(screen.getByLabelText("Title"), "Unsafe link");
    await user.type(screen.getByLabelText("URL"), "javascript://example.com/alert");
    fireEvent.submit(screen.getByRole("dialog").querySelector("form")!);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/http or https/i));
    expect(localVault.saveSavedLink).not.toHaveBeenCalled();
  });

  it("sanitizes em dashes in wallet errors before displaying them", async () => {
    const emDash = String.fromCharCode(0x2014);
    const connectWallet = vi.spyOn(wallet, "connectWallet").mockRejectedValue(new Error(`Wallet request${emDash}rejected`));
    try {
      const user = await createEmptyVault();
      await user.click(screen.getByRole("button", { name: "Connect wallet" }));
      await user.click(screen.getByRole("menuitem", { name: /Connect existing Stellar wallet/ }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Wallet request; rejected");
      expect(alert.textContent).not.toContain(emDash);
    } finally {
      connectWallet.mockRestore();
    }
  });

  it("opens a wallet menu instead of disconnecting when the connected address is clicked", async () => {
    const user = await createEmptyVault();
    const address = "G" + "A".repeat(55);
    const connectWallet = vi.spyOn(wallet, "connectWallet").mockResolvedValue({
      address,
      network: { network: "Testnet", networkPassphrase: "Test SDF Network ; September 2015" },
      kind: "varial",
      provider: "Varial",
      balance: null,
    });
    const disconnectWallet = vi.spyOn(wallet, "disconnectWallet").mockResolvedValue(undefined);
    try {
      await user.click(screen.getByRole("button", { name: "Connect wallet" }));
      await user.click(screen.getByRole("menuitem", { name: /Connect existing Stellar wallet/ }));
      const shortAddress = `${address.slice(0, 5)}…${address.slice(-5)}`;
      const addressButton = await screen.findByRole("button", { name: shortAddress });
      expect(disconnectWallet).not.toHaveBeenCalled();
      await user.click(addressButton);
      expect(await screen.findByText("Varial")).toBeTruthy();
      expect(screen.getByText(address)).toBeTruthy();
      expect(disconnectWallet).not.toHaveBeenCalled();
      await user.click(screen.getByRole("menuitem", { name: "Disconnect" }));
      expect(disconnectWallet).toHaveBeenCalledTimes(1);
      expect(await screen.findByRole("button", { name: "Connect wallet" })).toBeTruthy();
    } finally {
      connectWallet.mockRestore();
      disconnectWallet.mockRestore();
    }
  });

  it("creates a passkey wallet and walks the email OTP flow to recovery setup", async () => {
    const user = await createEmptyVault();
    const createPasskeyWallet = mockCreatePasskeyWallet();
    try {
      await openPasskeyCreate(user);
      // Creation now goes to the email entry stage, not success.
      expect(await screen.findByText("Secure your account.")).toBeTruthy();
      expect(screen.getByText(passkeyAddress)).toBeTruthy();
      expect(createPasskeyWallet).toHaveBeenCalledTimes(1);
      // The modal cannot be closed on the email stage.
      expect(screen.getByRole("button", { name: "Close wallet onboarding" })).toHaveProperty("disabled", true);
      await user.keyboard("{Escape}");
      expect(screen.getByText("Secure your account.")).toBeTruthy();
      // An invalid email is rejected before anything is sent.
      await user.type(screen.getByLabelText("Email address"), "not-an-email");
      await user.click(screen.getByRole("button", { name: "Send verification code" }));
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(screen.queryByText("Check your email")).toBeNull();
      await user.clear(screen.getByLabelText("Email address"));
      await user.type(screen.getByLabelText("Email address"), "you@example.com");
      await user.click(screen.getByRole("button", { name: "Send verification code" }));
      // OTP stage: live expiry countdown, resend in cooldown, no Continue yet.
      expect(await screen.findByText("Check your email")).toBeTruthy();
      expect(screen.getByText(/expires in \d+:\d{2}/)).toBeTruthy();
      expect(screen.getByRole("button", { name: /Resend code/ })).toHaveProperty("disabled", true);
      expect(screen.queryByRole("button", { name: "Continue to VAULTORA" })).toBeNull();
      // A wrong code shows the server error with attempts remaining.
      fillOtp("000000");
      await user.click(screen.getByRole("button", { name: "Verify email" }));
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toMatch(/not correct/i);
      expect(screen.getByRole("alert").textContent).toMatch(/4 attempts remaining/);
      expect(screen.queryByText("Set up recovery")).toBeNull();
      // The correct code advances to recovery setup.
      fillOtp("123456");
      await user.click(screen.getByRole("button", { name: "Verify email" }));
      expect(await screen.findByText("Set up recovery")).toBeTruthy();
      expect(screen.getByText("Email verified: you@example.com")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Continue to VAULTORA" })).toHaveProperty("disabled", false);
      await user.click(screen.getByRole("button", { name: "Continue to VAULTORA" }));
      expect(await screen.findByText("Wallet ready on Stellar Testnet")).toBeTruthy();
      expect(screen.getByText("Email verified: you@example.com")).toBeTruthy();
      expect(screen.getByText("No backup passkey yet")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Continue to VAULTORA" }));
      expect(screen.queryByRole("heading", { name: "Your vault starts here." })).toBeNull();
    } finally {
      createPasskeyWallet.mockReset();
    }
  }, 20000);

  it("shows the provider-not-configured error plainly and does not advance", async () => {
    vi.stubGlobal(
      "fetch",
      otpFetchMock({
        sendError: {
          status: 503,
          payload: {
            success: false,
            error: "email_not_configured",
            message: "Email is not configured on this deployment.",
          },
        },
      }),
    );
    const user = await createEmptyVault();
    const createPasskeyWallet = mockCreatePasskeyWallet();
    try {
      await openPasskeyCreate(user);
      expect(await screen.findByText("Secure your account.")).toBeTruthy();
      await user.type(screen.getByLabelText("Email address"), "you@example.com");
      await user.click(screen.getByRole("button", { name: "Send verification code" }));
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toMatch(/not configured/i);
      expect(screen.getByText("Secure your account.")).toBeTruthy();
      expect(screen.queryByText("Check your email")).toBeNull();
    } finally {
      createPasskeyWallet.mockReset();
    }
  }, 15000);

  it("resends a code once the cooldown has passed and clears the old code", async () => {
    const fetchMock = otpFetchMock({ resendAvailableInMs: -1000 });
    vi.stubGlobal("fetch", fetchMock);
    const user = await createEmptyVault();
    const createPasskeyWallet = mockCreatePasskeyWallet();
    try {
      await openPasskeyCreate(user);
      expect(await screen.findByText("Secure your account.")).toBeTruthy();
      await user.type(screen.getByLabelText("Email address"), "you@example.com");
      await user.click(screen.getByRole("button", { name: "Send verification code" }));
      expect(await screen.findByText("Check your email")).toBeTruthy();
      fillOtp("000000");
      const resend = screen.getByRole("button", { name: "Resend code" });
      expect(resend).toHaveProperty("disabled", false);
      await user.click(resend);
      await waitFor(() => {
        const calls = fetchMock.mock.calls.map((call) => JSON.parse(String((call[1] as { body: string }).body)).action);
        expect(calls).toContain("resend");
      });
      expect(screen.getAllByLabelText(/Digit \d of 6/).every((box) => (box as HTMLInputElement).value === "")).toBe(true);
      // Change email goes back to the email stage and clears the code.
      await user.click(screen.getByRole("button", { name: "Change email" }));
      expect(await screen.findByText("Secure your account.")).toBeTruthy();
      expect((screen.getByLabelText("Email address") as HTMLInputElement).value).toBe("you@example.com");
    } finally {
      createPasskeyWallet.mockReset();
    }
  }, 15000);

  it("sends a returning passkey user without verification to the email step", async () => {
    vi.mocked(passkeyWallet.restorePasskeySession).mockResolvedValue({
      address: passkeyAddress,
      network: { network: "Testnet", networkPassphrase: "Test SDF Network ; September 2015" },
      kind: "passkey",
      provider: "Passkey smart account",
      credentialId: "cred-1",
      balance: null,
    });
    await createEmptyVault();
    // The silent restore runs when the vault unlocks; the server says
    // nothing is verified, so the email stage opens.
    expect(await screen.findByText("Secure your account.")).toBeTruthy();
    expect(screen.getByText(passkeyAddress)).toBeTruthy();
  });

  it("restores the verify stage for a returning user with a live code (refresh during verification)", async () => {
    const now = Date.now();
    vi.stubGlobal(
      "fetch",
      otpFetchMock({
        status: {
          email: "you@example.com",
          codeSent: true,
          sentAt: new Date(now - 60_000).toISOString(),
          expiresAt: new Date(now + 540_000).toISOString(),
          resendAvailableAt: new Date(now - 1000).toISOString(),
          verified: false,
        },
      }),
    );
    vi.mocked(passkeyWallet.restorePasskeySession).mockResolvedValue({
      address: passkeyAddress,
      network: { network: "Testnet", networkPassphrase: "Test SDF Network ; September 2015" },
      kind: "passkey",
      provider: "Passkey smart account",
      credentialId: "cred-1",
      balance: null,
    });
    await createEmptyVault();
    expect(await screen.findByText("Check your email")).toBeTruthy();
    expect(screen.getByText(/you@example.com/)).toBeTruthy();
    expect(screen.queryByText("Secure your account.")).toBeNull();
  });

  it("sends a verified returning user to recovery setup, never back to email", async () => {
    vi.stubGlobal(
      "fetch",
      otpFetchMock({ status: { email: "you@example.com", verified: true, verifiedAt: "2026-11-29T12:02:00.000Z" } }),
    );
    window.localStorage.setItem(
      "vaultora-passkey-recovery:v1",
      JSON.stringify({
        [passkeyAddress]: {
          contractId: passkeyAddress,
          email: "you@example.com",
          sentAt: "2026-11-29T12:00:00.000Z",
          emailVerified: true,
          emailVerifiedAt: "2026-11-29T12:02:00.000Z",
          recoverySetupDone: false,
          backupPasskeyAdded: false,
        },
      }),
    );
    vi.mocked(passkeyWallet.restorePasskeySession).mockResolvedValue({
      address: passkeyAddress,
      network: { network: "Testnet", networkPassphrase: "Test SDF Network ; September 2015" },
      kind: "passkey",
      provider: "Passkey smart account",
      credentialId: "cred-1",
      balance: null,
    });
    await createEmptyVault();
    expect(await screen.findByText("Set up recovery")).toBeTruthy();
    expect(screen.queryByText("Secure your account.")).toBeNull();
    expect(screen.queryByText("Check your email")).toBeNull();
  });

  it("does not force verification on a returning passkey user who already completed setup", async () => {
    vi.stubGlobal(
      "fetch",
      otpFetchMock({ status: { email: "you@example.com", verified: true, verifiedAt: "2026-11-29T12:02:00.000Z" } }),
    );
    window.localStorage.setItem(
      "vaultora-passkey-recovery:v1",
      JSON.stringify({
        [passkeyAddress]: {
          contractId: passkeyAddress,
          email: "you@example.com",
          sentAt: "2026-11-29T12:00:00.000Z",
          emailVerified: true,
          emailVerifiedAt: "2026-11-29T12:02:00.000Z",
          recoverySetupDone: true,
          completedAt: "2026-11-29T12:03:00.000Z",
          backupPasskeyAdded: false,
        },
      }),
    );
    vi.mocked(passkeyWallet.restorePasskeySession).mockResolvedValue({
      address: passkeyAddress,
      network: { network: "Testnet", networkPassphrase: "Test SDF Network ; September 2015" },
      kind: "passkey",
      provider: "Passkey smart account",
      credentialId: "cred-1",
      balance: null,
    });
    await createEmptyVault();
    await waitFor(() => expect(screen.queryByText("Secure your account.")).toBeNull());
    await waitFor(() => expect(screen.queryByText("Check your email")).toBeNull());
    expect(screen.getByRole("heading", { name: /Your documents, in your hands\./ })).toBeTruthy();
  });

  it("adds a backup passkey from the recovery setup step", async () => {
    const user = await createEmptyVault();
    const createPasskeyWallet = mockCreatePasskeyWallet();
    const addBackupPasskey = vi.mocked(passkeyWallet.addBackupPasskey).mockResolvedValue({
      credentialId: "cred-backup",
      hash: "backup-hash",
    });
    try {
      await openPasskeyCreate(user);
      expect(await screen.findByText("Secure your account.")).toBeTruthy();
      await user.type(screen.getByLabelText("Email address"), "you@example.com");
      await user.click(screen.getByRole("button", { name: "Send verification code" }));
      expect(await screen.findByText("Check your email")).toBeTruthy();
      fillOtp("123456");
      await user.click(screen.getByRole("button", { name: "Verify email" }));
      expect(await screen.findByText("Set up recovery")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: /Add a backup passkey/ }));
      expect(addBackupPasskey).toHaveBeenCalledWith("you@example.com");
      expect(await screen.findByText("Backup passkey added. It can connect this wallet on its own. Transaction: backup-hash")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Continue to VAULTORA" }));
      expect(await screen.findByText("Wallet ready on Stellar Testnet")).toBeTruthy();
      expect(screen.getByText("Backup passkey added")).toBeTruthy();
    } finally {
      createPasskeyWallet.mockReset();
      addBackupPasskey.mockReset();
    }
  }, 15000);
});

describe("Relay is the default route on the Relay site", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", fakeIndexedDB);
    resetFakeIdb();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders Relay on an empty hash instead of the vault setup screen", async () => {
    window.location.hash = "";
    render(<App />);
    expect(await screen.findByRole("heading", { name: /Send a document only its recipient can open\./i })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Set up your vault" })).toBeNull();
  });

  it("still renders the vault when a vault section hash is used", async () => {
    window.location.hash = "#overview";
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Set up your vault" })).toBeTruthy();
  });
});
