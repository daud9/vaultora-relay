import { afterEach, describe, expect, it, vi } from "vitest";
import { createQorexMock } from "@qorechain/qorex-wallet-mock";
import type { QorexEip1193Provider } from "@qorechain/qorex-types";
import {
  connectQorexEvm,
  connectQorexNative,
  discoverQorex,
  getQorexEvm,
  mapQorexError,
  probeQorexStatus,
  qorexInstalled,
  recordQorexTxObservation,
  sendQorexTransaction,
  signQorexMessage,
  waitForQorexReceipt,
  watchQorexEvm,
} from "./qorex";
import type { QorexStatus } from "./qorex";
import { checkDianaChain, QORECHAIN_EVM_CHAIN_ID } from "./qorechain";
import {
  relayWalletFromLocal,
  relayWalletFromQorex,
  relayWalletFromStellarPasskey,
} from "./walletAdapter";

// Mock default EVM account (public test mnemonic "abandon" x11 + "about").
// Note: the mock's NATIVE account is a different (coin-118) account, so
// there is no single mock qor fixture — see the native-lane test.
const MOCK_EVM = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
const MOCK_TX_HASH = `0x${"ab".repeat(32)}`;

describe("QoreX error mapping", () => {
  it("maps 4001 to user-refused", () => {
    const err = Object.assign(new Error("user rejected"), { code: 4001 });
    expect(mapQorexError(err).kind).toBe("user-refused");
  });
  it("maps the mock's codeless signature rejection to user-refused", () => {
    // The mock throws "QoreX: signature rejected" with NO code.
    expect(mapQorexError(new Error("QoreX: signature rejected")).kind).toBe("user-refused");
  });
  it("maps 4100 to not-authorised", () => {
    const err = Object.assign(new Error("4100 not authorised"), { code: 4100 });
    expect(mapQorexError(err).kind).toBe("not-authorised");
  });
  it("maps the QoreX unsupported-method message to unsupported-method", () => {
    expect(
      mapQorexError(new Error("QoreX: EVM method eth_sendTransaction not yet supported")).kind,
    ).toBe("unsupported-method");
  });
  it("maps 4902 to unknown-chain", () => {
    const err = Object.assign(new Error("QoreX: unrecognized chain 0x1"), { code: 4902 });
    expect(mapQorexError(err).kind).toBe("unknown-chain");
  });
});

describe("QoreX detection without the extension", () => {
  it("reports not installed in this environment", async () => {
    expect(qorexInstalled()).toBe(false);
    const status = await probeQorexStatus();
    expect(status.installed).toBe(false);
    expect(status.readiness).toBe("not-installed");
    // Nothing has been observed: EVM support is unknown, not false.
    expect(status.evmTxSupported).toBeNull();
  });
});

function qorexStatusOnDiana(overrides: Partial<QorexStatus> = {}): QorexStatus {
  return {
    installed: true,
    readiness: "evm-connected",
    evmAddress: "0x2222222222222222222222222222222222222222",
    nativeAddress: "qor1test",
    evmChainIdHex: "0x2648",
    evmOnDiana: true,
    nativeCapabilities: ["signAndBroadcast"],
    evmTxSupported: null,
    nativeSignAndBroadcast: true,
    pqcRegistered: true,
    kemRegistered: true,
    evmWindowLive: true,
    nativeKeyAlgo: "ethsecp256k1",
    coinType: 60,
    notes: [],
    ...overrides,
  };
}

describe("Relay wallet adapter honesty", () => {
  it("never reports a passkey local wallet as transaction-ready", () => {
    const wallet = relayWalletFromLocal({
      evmAddress: "0x1111111111111111111111111111111111111111",
      qorAddress: "qor1test",
      svmAddress: "TestSvm",
      wrapping: "passphrase",
      createdAt: new Date().toISOString(),
    });
    expect(wallet.transactionReady).toBe(false);
    expect(wallet.capabilities.canSubmitEvmTx).toBe(false);
    expect(wallet.capabilities.canSubmitNativeTx).toBe(false);
    expect(wallet.readiness).toMatch(/cannot submit QoreChain transactions/);
  });
  it("never reports a Stellar passkey wallet as QoreChain transaction-ready", () => {
    const wallet = relayWalletFromStellarPasskey("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
    expect(wallet.transactionReady).toBe(false);
    expect(wallet.capabilities.canSubmitEvmTx).toBe(false);
  });
  it("never reports QoreX as EVM transaction-ready when support is untested", () => {
    // Premise changed in Phase 1: EVM support is OBSERVED, not assumed.
    // Untested (null) must not be reported as ready.
    const wallet = relayWalletFromQorex(qorexStatusOnDiana({ evmTxSupported: null }));
    expect(wallet).not.toBeNull();
    expect(wallet!.transactionReady).toBe(false);
    expect(wallet!.capabilities.canSubmitEvmTx).toBe(false);
    expect(wallet!.readiness).toMatch(/untested/);
  });
  it("never reports QoreX as EVM transaction-ready when the build refused", () => {
    const wallet = relayWalletFromQorex(qorexStatusOnDiana({ evmTxSupported: false }));
    expect(wallet!.transactionReady).toBe(false);
    expect(wallet!.capabilities.canSubmitEvmTx).toBe(false);
    expect(wallet!.readiness).toMatch(/refused/);
  });
  it("reports QoreX as transaction-ready only after an EVM tx was observed", () => {
    const wallet = relayWalletFromQorex(qorexStatusOnDiana({ evmTxSupported: true }));
    expect(wallet!.transactionReady).toBe(true);
    expect(wallet!.capabilities.canSubmitEvmTx).toBe(true);
    expect(wallet!.readiness).toMatch(/confirmed working/);
  });
  it("a coin-118 account is never EVM transaction-ready, even when observed", () => {
    const wallet = relayWalletFromQorex(
      qorexStatusOnDiana({ evmTxSupported: true, coinType: 118, nativeKeyAlgo: "secp256k1" }),
    );
    expect(wallet!.transactionReady).toBe(false);
    expect(wallet!.readiness).toMatch(/coin-118/);
  });
  it("an unregistered PQC key vetoes EVM transaction readiness", () => {
    const wallet = relayWalletFromQorex(
      qorexStatusOnDiana({ evmTxSupported: true, pqcRegistered: false }),
    );
    expect(wallet!.transactionReady).toBe(false);
    expect(wallet!.readiness).toMatch(/PQC.*not registered/);
  });
});

describe("Diana chain check", () => {
  it("accepts chain 9800 and rejects other chains (mocked RPC)", async () => {
    const fetchOk = (async () => ({
      ok: true,
      json: async () => [
        { id: 1, result: "0x2648" },
        { id: 2, result: "0xa76d29" },
      ],
    })) as unknown as typeof fetch;
    const ok = await checkDianaChain("https://evm-testnet.qore.host", fetchOk);
    expect(ok.ok).toBe(true);
    expect(ok.chainId).toBe(QORECHAIN_EVM_CHAIN_ID);
    expect(ok.blockNumber).toBe(0xa76d29);
    const fetchWrong = (async () => ({
      ok: true,
      json: async () => [
        { id: 1, result: "0x1" },
        { id: 2, result: "0x1" },
      ],
    })) as unknown as typeof fetch;
    const bad = await checkDianaChain("https://evm-testnet.qore.host", fetchWrong);
    expect(bad.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Official QoreX mock (@qorechain/qorex-wallet-mock 0.1.0).
//
// Mock success is NOT proof of real-wallet compatibility: the mock signs
// with a test key and broadcasts to a stubbed RPC. The `current` profile
// refuses EVM signing ("not yet supported"); the `planned` profile is the
// closer match to current QoreX builds (app 1.2.5 / extension 0.4.5).
//
// Cleanup note: the mock has no uninstall API — each install() leaves its
// `eip6963:requestProvider` listener on the window. All `planned` mocks in
// this file are equivalent (same default mnemonic, same chain), so
// first-announcement-wins is harmless for discovery; tests that need a
// mock's control object always use `window.qorex.evm` (the fresh install)
// instead of discovery. The `current` profile describe runs last and
// never uses discovery.
// ---------------------------------------------------------------------------

/** Stub for the JSON-RPC calls the mock makes when submitting a transaction. */
function stubRpcFetch() {
  return vi.fn(async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
    const result =
      body.method === "eth_getTransactionCount"
        ? "0x0"
        : body.method === "eth_estimateGas"
          ? "0x5208"
          : body.method === "eth_gasPrice"
            ? "0x1"
            : body.method === "eth_sendRawTransaction"
              ? MOCK_TX_HASH
              : null;
    return { ok: true, json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
  }) as unknown as typeof fetch;
}

function uninstallMockWindow(): void {
  const w = window as unknown as Record<string, unknown>;
  delete w.qorex;
  delete w.__qorexMock;
}

describe("QoreX mock (planned profile)", () => {
  afterEach(() => {
    uninstallMockWindow();
  });

  it("discovers the mock only through its own rdns, never as the real QoreX", async () => {
    const mock = createQorexMock({ profile: "planned", fetch: stubRpcFetch() });
    mock.install(window);
    const found = await discoverQorex({ allowMock: true, timeoutMs: 100 });
    expect(found).toBeDefined();
    expect(await found!.request({ method: "eth_chainId" })).toBe("0x2648");
    // Without allowMock the mock rdns is ignored — and with window.qorex
    // removed there is no fallback provider either.
    uninstallMockWindow();
    const notFound = await discoverQorex({ timeoutMs: 100 });
    expect(notFound).toBeUndefined();
  });

  it("connects the EVM lane and reports Diana, with EVM support untested", async () => {
    const mock = createQorexMock({ profile: "planned", fetch: stubRpcFetch() });
    mock.install(window);
    const c = await connectQorexEvm();
    expect(c.address).toBe(MOCK_EVM);
    expect(c.chainIdHex).toBe("0x2648");
    expect(c.onDiana).toBe(true);
    const status = await probeQorexStatus();
    expect(status.installed).toBe(true);
    expect(status.evmAddress).toBe(MOCK_EVM);
    expect(status.evmOnDiana).toBe(true);
    expect(status.evmTxSupported).toBeNull();
  });

  it("submits an EVM transaction and records the observation", async () => {
    const mock = createQorexMock({ profile: "planned", fetch: stubRpcFetch() });
    mock.install(window);
    await connectQorexEvm();
    const { hash } = await sendQorexTransaction({
      from: MOCK_EVM,
      to: MOCK_EVM,
      value: "0x0",
    });
    expect(hash).toBe(MOCK_TX_HASH);
    const status = qorexStatusOnDiana({ evmTxSupported: null });
    const observed = recordQorexTxObservation(status, "submitted");
    expect(observed.evmTxSupported).toBe(true);
    expect(relayWalletFromQorex(observed)!.transactionReady).toBe(true);
  });

  it("signs a message with personal_sign", async () => {
    const mock = createQorexMock({ profile: "planned", fetch: stubRpcFetch() });
    mock.install(window);
    await connectQorexEvm();
    const sig = await signQorexMessage("hello relay", MOCK_EVM);
    expect(sig).toMatch(/^0x[0-9a-fA-F]+$/);
    expect(sig.length).toBeGreaterThan(10);
  });

  it("a user rejection maps to user-refused and records nothing", async () => {
    const mock = createQorexMock({ profile: "planned", fetch: stubRpcFetch() });
    mock.install(window);
    await connectQorexEvm();
    mock.rejectNext();
    await expect(
      sendQorexTransaction({ from: MOCK_EVM, to: MOCK_EVM, value: "0x0" }),
    ).rejects.toThrow(/refused/);
    const status = qorexStatusOnDiana({ evmTxSupported: null });
    expect(recordQorexTxObservation(status, "other").evmTxSupported).toBeNull();
  });

  it("emits accountsChanged and chainChanged to subscribers", async () => {
    const mock = createQorexMock({ profile: "planned", fetch: stubRpcFetch(), allowMainnet: true });
    mock.install(window);
    await connectQorexEvm();
    const evm = getQorexEvm() as QorexEip1193Provider;
    const seenAccounts: string[][] = [];
    const seenChains: string[] = [];
    const unsubscribe = watchQorexEvm(evm, {
      onAccountsChanged: (accounts) => seenAccounts.push(accounts),
      onChainChanged: (chainIdHex) => seenChains.push(chainIdHex),
    });
    mock.switchAccount(1);
    expect(seenAccounts).toHaveLength(1);
    expect(seenAccounts[0]).toHaveLength(1);
    expect(seenAccounts[0]![0]).not.toBe(MOCK_EVM);
    mock.switchNetwork("qorechain-vladi");
    expect(seenChains).toEqual(["0x2649"]);
    unsubscribe();
    mock.switchAccount(2);
    expect(seenAccounts).toHaveLength(1);
  });

  it("connects the native lane and maps the key algorithm to a coin type", async () => {
    const mock = createQorexMock({ profile: "planned", fetch: stubRpcFetch() });
    mock.install(window);
    const c = await connectQorexNative();
    // The mock's native account is a DIFFERENT account from its EVM
    // account: the native lane derives coin-118, the EVM lane coin-60.
    // (The wallet-adapter's unified wallet renders one 20-byte account
    // in all three encodings; the mock does not.) So the expected
    // native address comes from the mock itself, not the EVM fixture.
    expect(c.address).toBe(mock.addresses().native);
    expect(c.address).toMatch(/^qor1/);
    // The mock hardcodes algo "secp256k1", so this tests the mapping
    // (secp256k1 -> coin-118), not a real wallet's coin type.
    expect(c.algo).toBe("secp256k1");
    expect(c.coinType).toBe(118);
  });

  it("polls a receipt from the Diana RPC, never through the provider", async () => {
    const calls: Array<{ method?: string }> = [];
    const fetchFn = (async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      calls.push(body);
      const mined = calls.length >= 2;
      return {
        ok: true,
        json: async () =>
          mined
            ? {
                result: {
                  transactionHash: MOCK_TX_HASH,
                  blockNumber: "0x10",
                  status: "0x1",
                  gasUsed: "0x5208",
                },
              }
            : { result: null },
      };
    }) as unknown as typeof fetch;
    const receipt = await waitForQorexReceipt(MOCK_TX_HASH, {
      fetchFn,
      timeoutMs: 1000,
      pollIntervalMs: 5,
    });
    expect(receipt.transactionHash).toBe(MOCK_TX_HASH);
    expect(receipt.blockNumber).toBe(16);
    expect(receipt.status).toBe("0x1");
    expect(receipt.gasUsed).toBe("0x5208");
    expect(calls.every((c) => c.method === "eth_getTransactionReceipt")).toBe(true);
  });
});

describe("QoreX mock (current profile)", () => {
  afterEach(() => {
    uninstallMockWindow();
  });

  it("refuses eth_sendTransaction as unsupported and records the observation", async () => {
    const mock = createQorexMock({ profile: "current", fetch: stubRpcFetch() });
    mock.install(window);
    await connectQorexEvm();
    await expect(
      sendQorexTransaction({ from: MOCK_EVM, to: MOCK_EVM, value: "0x0" }),
    ).rejects.toThrow(/does not support this method/);
    const status = qorexStatusOnDiana({ evmTxSupported: null });
    const observed = recordQorexTxObservation(status, "unsupported");
    expect(observed.evmTxSupported).toBe(false);
    expect(relayWalletFromQorex(observed)!.transactionReady).toBe(false);
  });

  it("refuses personal_sign as unsupported", async () => {
    const mock = createQorexMock({ profile: "current", fetch: stubRpcFetch() });
    mock.install(window);
    await connectQorexEvm();
    await expect(signQorexMessage("hello relay", MOCK_EVM)).rejects.toThrow(
      /does not support this method/,
    );
  });
});
