/**
 * Vaultora Relay UI (Phase 1).
 *
 * Screens: landing, onboarding, dashboard, send, received, verify,
 * security, history. Every number shown is real (IndexedDB records, live
 * chain probe, QoreX probe). Nothing is faked: when a capability is
 * unavailable the UI says why instead of showing a dead button or a
 * fabricated transaction.
 *
 * Presentation is Relay's own: the gold-on-black design system in
 * relay.css, composed from the components in ui.tsx. Relay does not reuse
 * the Vaultora vault shell, header, or patterns.
 *
 * Wiring: App.tsx renders <RelayApp/> by default — an empty hash opens
 * Relay, and #relay/... routes within it (see sectionFromHash). Relay
 * never touches the Stellar vault state.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./relay.css";
import {
  RelayAlert,
  RelayBadge,
  RelayBrand,
  RelayButton,
  RelayBusy,
  RelayCard,
  RelayEmptyState,
  RelayField,
  RelayNav,
  RelaySectionHead,
  RelayStat,
  recipientTone,
} from "./ui";
import type { RelayNavItem } from "./ui";
import { checkDianaChain, envelopeCommitment, explorerTxUrl, QORECHAIN_EXPLORER_URL, RELAY_REGISTRY_ADDRESS } from "./qorechain";
import type { LiveChainCheck } from "./qorechain";
import {
  connectQorexEvm,
  connectQorexNative,
  disconnectQorex,
  fetchChainKeyStatus,
  getQorexEvm,
  probeQorexStatus,
  watchQorexEvm,
  QOREX_DOWNLOAD_URLS,
} from "./qorex";
import type { QorexStatus } from "./qorex";
import {
  createRelayLocalWallet,
  deleteRelayLocalWallet,
  getStoredRelayLocalWalletInfo,
  getUnlockedRelayLocalWallet,
  lockRelayLocalWallet,
  restoreRelayLocalWalletFromMnemonic,
  unlockRelayLocalWallet,
} from "./localWallet";
import type { RelayLocalWalletPublic } from "./localWallet";
import { sealKeysFromSeedBytes, RELAY_CHAIN_ID } from "./qoreseal";
import {
  importRecipientCardUnchecked,
  signOwnRecipientCard,
  verifyRecipientCardAgainstChain,
} from "./recipients";
import type { RecipientCard, RelayRecipient } from "./recipients";
import { createRelayStorage, readStoredEnvelopeBytes } from "./storage";
import type { RelayDocumentMetadata, RelayStorage } from "./storage";
import { documentStatus, isVerifiedRelayRecipient, parseExpiryDays, receiveRelayDocument, revokeRelayDocument, sendRelayDocument } from "./flow";
import {
  relayWalletFromLocal,
  relayWalletFromQorex,
} from "./walletAdapter";
import type { RelayWallet } from "./walletAdapter";
import { fetchVerificationStatus, formatCountdown, msUntil, requestCode, resendCode, verifyCode } from "../lib/emailVerification";
import { classicalKeyFromPrivate } from "@qorechain/qoresign";

type RelaySection =
  | "landing"
  | "onboarding"
  | "dashboard"
  | "send"
  | "received"
  | "verify"
  | "security"
  | "history";

const NAV_ITEMS: RelayNavItem[] = [
  { id: "dashboard", label: "Dashboard" },
  { id: "send", label: "Send" },
  { id: "received", label: "Received" },
  { id: "verify", label: "Verify" },
  { id: "security", label: "Security" },
];

const RECIPIENTS_KEY = "vaultora.relay.recipients.v1";

function sectionFromHash(): RelaySection {
  const part = window.location.hash.replace(/^#relay\/?/, "").split("/")[0];
  switch (part) {
    case "": return "landing";
    case "onboarding": return "onboarding";
    case "dashboard": return "dashboard";
    case "send": return "send";
    case "received": return "received";
    case "verify": return "verify";
    case "security": return "security";
    case "history": return "history";
    default: return "landing";
  }
}
function go(section: RelaySection): void {
  window.location.hash = section === "landing" ? "#relay" : `#relay/${section}`;
}
function shortAddr(a: string): string {
  return a.length > 13 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}
function loadRecipients(): RelayRecipient[] {
  try {
    const raw = localStorage.getItem(RECIPIENTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as RelayRecipient[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
function saveRecipients(list: RelayRecipient[]): void {
  localStorage.setItem(RECIPIENTS_KEY, JSON.stringify(list));
}

export default function RelayApp() {
  const [section, setSection] = useState<RelaySection>(() => sectionFromHash());
  // Sidebar drawer state (small screens only; the sidebar is always
  // visible on desktop). Closed on every navigation.
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [wallet, setWallet] = useState<RelayWallet | null>(null);
  const [localInfo, setLocalInfo] = useState<RelayLocalWalletPublic | null>(null);
  const [qorex, setQorex] = useState<QorexStatus | null>(null);
  const [chain, setChain] = useState<LiveChainCheck | null>(null);
  const [docs, setDocs] = useState<RelayDocumentMetadata[]>([]);
  const [recipients, setRecipients] = useState<RelayRecipient[]>(() => loadRecipients());
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [storage] = useState<RelayStorage>(() => createRelayStorage());

  const refreshDocs = useCallback(async () => {
    setDocs(await storage.listDocuments());
  }, [storage]);

  useEffect(() => {
    const onHash = () => setSection(sectionFromHash());
    window.addEventListener("hashchange", onHash);
    void refreshDocs();
    void getStoredRelayLocalWalletInfo().then((info) => {
      setLocalInfo(info);
      if (info) setWallet(relayWalletFromLocal(info));
    });
    void probeQorexStatus().then(setQorex);
    void checkDianaChain().then(setChain);
    return () => window.removeEventListener("hashchange", onHash);
  }, [refreshDocs]);

  useEffect(() => {
    setSidebarOpen(false);
  }, [section]);

  useEffect(() => {
    if (!sidebarOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSidebarOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sidebarOpen]);

  const myAddresses = useMemo(() => {
    const addrs = new Set<string>();
    if (wallet) {
      addrs.add(wallet.address.toLowerCase());
      if (wallet.evmAddress) addrs.add(wallet.evmAddress.toLowerCase());
      if (wallet.qorAddress) addrs.add(wallet.qorAddress.toLowerCase());
    }
    return addrs;
  }, [wallet]);
  const sentDocs = docs.filter((d) => myAddresses.has(d.senderAddress.toLowerCase()));
  const receivedDocs = docs.filter((d) => myAddresses.has(d.recipientAddress.toLowerCase()));

  async function run(label: string, fn: () => Promise<void>): Promise<void> {
    setBusy(label);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy("");
    }
  }

  // ---- onboarding: passkey local wallet ----
  const [wrapMethod, setWrapMethod] = useState<"prf" | "passphrase">("passphrase");
  const [passphrase, setPassphrase] = useState("");
  const [email, setEmail] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [emailSent, setEmailSent] = useState(false);
  const [emailVerified, setEmailVerified] = useState(false);
  const [codeExpiresAt, setCodeExpiresAt] = useState<string | null>(null);
  const [resendAvailableAt, setResendAvailableAt] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  // Recovery phrase shown ONCE, at creation, in memory only. Cleared
  // from state the moment the user confirms they saved it — it is never
  // stored in plaintext, never logged, never emailed, never in a URL.
  const [createdMnemonic, setCreatedMnemonic] = useState<string | null>(null);
  const [restorePhrase, setRestorePhrase] = useState("");
  const [restoreMethod, setRestoreMethod] = useState<"prf" | "passphrase">("passphrase");
  const [restorePassphrase, setRestorePassphrase] = useState("");
  const qorexUnsubscribeRef = useRef<(() => void) | null>(null);

  // Onboarding steps (presentation only): the first screen offers two
  // choices; each choice opens its own screen. No wallet logic lives
  // here — every action below calls the existing implementations.
  type OnboardingStep = "choose" | "create" | "connect" | "restore";
  const [onboardingStep, setOnboardingStep] = useState<OnboardingStep>("choose");
  const [createChoice, setCreateChoice] = useState<"passkey" | "phrase" | null>(null);
  // Whether the stored local wallet's material is unlocked in memory
  // for this session. Set only by create / restore / unlock / lock.
  const [localUnlocked, setLocalUnlocked] = useState(false);
  const [qorexDiscovering, setQorexDiscovering] = useState(false);

  // Entering the wallet screens always starts at the two choices. The
  // recovery-phrase screen is driven by createdMnemonic, not this step,
  // so a phrase waiting to be confirmed is never lost by navigating.
  useEffect(() => {
    if (section === "onboarding") {
      setOnboardingStep("choose");
      setCreateChoice(null);
    }
  }, [section]);

  // Entering the Connect QoreX screen re-runs discovery, so a QoreX
  // installed after the first probe is found without a reload.
  useEffect(() => {
    if (section !== "onboarding" || onboardingStep !== "connect") return;
    setQorexDiscovering(true);
    void probeQorexStatus().then((s) => {
      setQorex(s);
      setQorexDiscovering(false);
    });
  }, [section, onboardingStep]);

  // Tick the OTP countdowns while a code is waiting.
  useEffect(() => {
    if (!emailSent || emailVerified) return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [emailSent, emailVerified]);

  async function createLocalWallet(): Promise<void> {
    await run("create-wallet", async () => {
      const info = await createRelayLocalWallet({
        method: wrapMethod,
        passphrase: wrapMethod === "passphrase" ? passphrase : undefined,
      });
      setLocalInfo(info);
      setWallet(relayWalletFromLocal(info));
      setLocalUnlocked(true);
      // Show the recovery phrase once, now. It comes from the unlocked
      // in-memory material only — never from storage.
      setCreatedMnemonic(getUnlockedRelayLocalWallet()?.mnemonic ?? null);
      setOnboardingStep("choose");
      setCreateChoice(null);
      setNotice("Wallet created.");
      go("onboarding");
    });
  }
  async function restoreLocalWallet(): Promise<void> {
    await run("restore-wallet", async () => {
      const info = await restoreRelayLocalWalletFromMnemonic({
        mnemonic: restorePhrase,
        method: restoreMethod,
        passphrase: restoreMethod === "passphrase" ? restorePassphrase : undefined,
      });
      setLocalInfo(info);
      setWallet(relayWalletFromLocal(info));
      setLocalUnlocked(true);
      setRestorePhrase("");
      setRestorePassphrase("");
      setOnboardingStep("choose");
      setNotice(
        "Wallet restored from its recovery phrase. It is a local wallet: it can encrypt and decrypt documents, but it cannot submit QoreChain transactions — that still needs QoreX.",
      );
      go("onboarding");
    });
  }
  async function unlockLocalWallet(): Promise<void> {
    await run("unlock-wallet", async () => {
      const info = await unlockRelayLocalWallet({
        method: localInfo?.wrapping ?? "passphrase",
        passphrase: localInfo?.wrapping === "passphrase" ? passphrase : undefined,
      });
      setLocalInfo(info);
      setWallet(relayWalletFromLocal(info));
      setLocalUnlocked(true);
      setOnboardingStep("choose");
      setNotice("Wallet unlocked for this session.");
    });
  }
  async function connectQorex(kind: "evm" | "native"): Promise<void> {
    await run("connect-qorex", async () => {
      if (kind === "evm") {
        const c = await connectQorexEvm();
        if (!c.onDiana) throw new Error("QoreX connected, but not on the Diana testnet (chain 9800). Switch networks inside QoreX.");
        const status = await probeQorexStatus();
        status.evmAddress = c.address;
        status.evmOnDiana = true;
        setQorex(status);
        const w = relayWalletFromQorex(status);
        if (w) setWallet(w);
        // Account / chain changes: re-probe instead of trusting stale state.
        qorexUnsubscribeRef.current?.();
        const evm = getQorexEvm();
        if (evm) {
          qorexUnsubscribeRef.current = watchQorexEvm(evm, {
            onAccountsChanged: () => {
              void probeQorexStatus().then((s) => {
                setQorex(s);
                const next = relayWalletFromQorex(s);
                if (next) setWallet(next);
                else setWallet(null);
              });
            },
            onChainChanged: () => {
              void probeQorexStatus().then((s) => {
                setQorex(s);
                const next = relayWalletFromQorex(s);
                if (next) setWallet(next);
                else setWallet(null);
              });
            },
            onDisconnect: () => {
              qorexUnsubscribeRef.current?.();
              qorexUnsubscribeRef.current = null;
              setQorex(null);
              setWallet(null);
              setNotice("QoreX disconnected.");
            },
          });
        }
        try {
          const keys = await fetchChainKeyStatus(c.address);
          setQorex((s) => (s ? { ...s, pqcRegistered: keys.pqcRegistered, kemRegistered: keys.kemRegistered, evmWindowLive: keys.evmWindowLive } : s));
        } catch {
          // Read-only status is best-effort; connection itself succeeded.
        }
        setNotice(w ? w.readiness : "QoreX connected on Diana.");
        setOnboardingStep("choose");
      } else {
        const c = await connectQorexNative();
        const status = await probeQorexStatus();
        status.nativeAddress = c.address;
        status.nativeKeyAlgo = c.algo;
        status.coinType = c.coinType;
        setQorex(status);
        const w = relayWalletFromQorex(status);
        if (w) setWallet(w);
        setNotice(w ? w.readiness : `QoreX native account connected: ${c.address}.`);
        setOnboardingStep("choose");
      }
    });
  }
  function disconnectQorexWallet(): void {
    disconnectQorex(qorexUnsubscribeRef.current ?? undefined);
    qorexUnsubscribeRef.current = null;
    setQorex(null);
    setWallet(null);
    setNotice("QoreX disconnected. The wallet stays authorized in QoreX until you revoke this site there.");
  }

  // ---- recipients ----
  const [cardText, setCardText] = useState("");
  const [cardName, setCardName] = useState("");
  async function importCard(): Promise<void> {
    await run("import-card", async () => {
      const parsed = JSON.parse(cardText) as RecipientCard;
      if (!parsed || typeof parsed.address !== "string" || !parsed.mlkemKeySha3) {
        throw new Error("That is not a QoreSeal recipient card (expected JSON with address and mlkemKeySha3).");
      }
      const rec = importRecipientCardUnchecked({ card: parsed, displayName: cardName || undefined });
      const next = [...recipients.filter((r) => r.id !== rec.id), rec];
      setRecipients(next);
      saveRecipients(next);
      setNotice(`Imported ${rec.displayName}. Verify it against the chain registry before sending.`);
      setCardText("");
      setCardName("");
    });
  }
  async function verifyRecipient(id: string): Promise<void> {
    await run(`verify-${id}`, async () => {
      const rec = recipients.find((r) => r.id === id);
      if (!rec?.card) throw new Error("This recipient has no card to verify.");
      const verified = await verifyRecipientCardAgainstChain({ card: rec.card, displayName: rec.displayName });
      const next = recipients.map((r) => (r.id === id ? verified : r));
      setRecipients(next);
      saveRecipients(next);
      setNotice(`Recipient ${verified.displayName}: ${verified.status}. ${verified.statusDetail}`);
    });
  }

  // ---- send ----
  const [sendRecipientId, setSendRecipientId] = useState("");
  const [sendFile, setSendFile] = useState<File | null>(null);
  const [expiryDays, setExpiryDays] = useState("");
  const [lastSent, setLastSent] = useState<RelayDocumentMetadata | null>(null);
  const sendRecipient = recipients.find((r) => r.id === sendRecipientId);
  async function sendDocument(): Promise<void> {
    await run("send", async () => {
      if (!wallet) throw new Error("Connect or create a wallet first.");
      if (!sendRecipient) throw new Error("Choose a recipient.");
      if (!isVerifiedRelayRecipient(sendRecipient.status)) {
        throw new Error(
          sendRecipient.status === "imported"
            ? "This recipient was imported but never verified. Verify their card against the chain registry first."
            : "This recipient is Unverified. Verify their card against the chain registry first.",
        );
      }
      if (!sendFile) throw new Error("Choose a file.");
      // The local wallet's email verification is real now: the send
      // gate re-checks the SERVER state instead of trusting local
      // React state. A QoreX wallet has no email step — its identity
      // is proven by the wallet connection itself — so the gate applies
      // to the local wallet only.
      if (wallet.kind === "passkey-relay-local") {
        const verification = await fetchVerificationStatus(wallet.address);
        if (!verification.verified) {
          throw new Error("Verify your email first. Sending is blocked until the server confirms the code.");
        }
      }
      const bytes = new Uint8Array(await sendFile.arrayBuffer());
      const expiryDaysValue = parseExpiryDays(expiryDays);
      const expiresAtMs = expiryDaysValue ? Date.now() + expiryDaysValue * 24 * 60 * 60 * 1000 : undefined;
      const { doc } = await sendRelayDocument({
        file: { name: sendFile.name, type: sendFile.type, bytes },
        senderAddress: wallet.address,
        recipient: sendRecipient,
        storage,
        expiresAtMs,
      });
      setLastSent(doc);
      await refreshDocs();
      setNotice(
        `Sealed as ciphertext. Commitment ${doc.commitment.slice(0, 24)}…. ` +
          (RELAY_REGISTRY_ADDRESS
            ? "On-chain registration is pending QoreX EVM transaction support. No transaction was faked."
            : "RelayRegistry is not deployed yet. No transaction was attempted."),
      );
    });
  }

  // ---- receive / verify / revoke ----
  const [receiveResult, setReceiveResult] = useState<{ docId: string; name: string; url: string } | null>(null);
  async function receiveDocument(doc: RelayDocumentMetadata): Promise<void> {
    await run(`receive-${doc.docId}`, async () => {
      const material = getUnlockedRelayLocalWallet();
      if (!material) throw new Error("Unlock your Relay wallet first. Decryption needs its seal keys.");
      const seed = Uint8Array.from(atob(material.sealSeedBase64), (c) => c.charCodeAt(0));
      const keys = sealKeysFromSeedBytes(seed);
      const out = await receiveRelayDocument({ doc, storage, keys });
      const url = URL.createObjectURL(new Blob([out.bytes as BlobPart], { type: out.fileType }));
      setReceiveResult({ docId: doc.docId, name: out.fileName, url });
      setNotice(`Verified. The commitment matches the stored ciphertext. Decrypted ${out.fileName} locally.`);
    });
  }
  /** Sender-only revocation. Enforces the off-chain metadata state now;
   * on-chain revocation follows once the registry is deployed and the
   * wallet can submit — the stored event says so, and the notice does
   * not claim otherwise. */
  async function revokeDocument(doc: RelayDocumentMetadata): Promise<void> {
    await run(`revoke-${doc.docId}`, async () => {
      await revokeRelayDocument({ doc, storage, senderAddress: wallet?.address ?? "" });
      await refreshDocs();
      setNotice("Document revoked on this device. On-chain revocation follows once the registry is deployed.");
    });
  }
  const [verifyDocId, setVerifyDocId] = useState("");
  const [verifyResult, setVerifyResult] = useState<string>("");
  const [exportedCard, setExportedCard] = useState("");
  async function exportMyCard(): Promise<void> {
    await run("export-card", async () => {
      const material = getUnlockedRelayLocalWallet();
      if (!material) throw new Error("Unlock your Relay wallet first. Signing needs its keys.");
      const seed = Uint8Array.from(atob(material.sealSeedBase64), (c) => c.charCodeAt(0));
      const keys = sealKeysFromSeedBytes(seed);
      const hex = material.privateKeyHex.startsWith("0x") ? material.privateKeyHex.slice(2) : material.privateKeyHex;
      const priv = new Uint8Array(hex.length / 2);
      for (let i = 0; i < priv.length; i++) priv[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      const classicalKey = classicalKeyFromPrivate(priv, "eth_secp256k1");
      const pqSecret = Uint8Array.from(atob(material.pqcSecretKeyBase64), (c) => c.charCodeAt(0));
      const card = signOwnRecipientCard({
        chainId: RELAY_CHAIN_ID,
        address: material.qorAddress,
        keys,
        classicalKey: classicalKey as never,
        pqKey: { secretKey: pqSecret },
      });
      setExportedCard(JSON.stringify(card, null, 2));
      setNotice("Your card is signed. Share the JSON with senders; it contains only public keys and a signature.");
    });
  }
  async function verifyDocument(): Promise<void> {
    await run("verify-doc", async () => {
      const doc = await storage.getDocument(verifyDocId.trim());
      if (!doc) throw new Error("No Relay document with that id is stored on this device.");
      const envelope = await readStoredEnvelopeBytes(doc.docId);
      if (!envelope) throw new Error("The envelope bytes are missing from storage.");
      const commitment = await envelopeCommitment(envelope);
      const status = documentStatus(doc);
      if (commitment !== doc.commitment) {
        setVerifyResult(`Invalid. The stored ciphertext does not match the recorded commitment. Status: ${status}.`);
        return;
      }
      setVerifyResult(
        `Verified. The commitment matches the stored ciphertext. Status: ${status}. ` +
          (doc.onChain.txHash
            ? `On-chain tx: ${doc.onChain.txHash}.`
            : "Not registered on chain (no transaction has been submitted)."),
      );
    });
  }

    // Email verification (the send gate's prerequisite). Unchanged logic,
  // moved out of the crowded wallet screen: it renders under the
  // connected wallet state only, never on the initial choices.
  const emailVerifyCard = (
    <RelayCard title="Verify your email">
      <p className="relay-copy">
        Codes last 5 minutes and are single-use.{emailVerified ? " This email is verified." : ""}
      </p>
      <div className="relay-stack">
        <input className="relay-input" type="email" placeholder="you@example.com" value={email}
          onChange={(e) => setEmail(e.target.value)} />
        <div>
          <RelayButton variant="ghost" disabled={busy !== "" || !email || !wallet}
            onClick={() => void run("email-send", async () => {
              const sent = await requestCode(wallet!.address, email);
              setEmailSent(true);
              setCodeExpiresAt(sent.expiresAt);
              setResendAvailableAt(sent.resendAvailableAt);
              setNotice("Code sent.");
            })}>
            Send code
          </RelayButton>
        </div>
        {emailSent && (
          <div className="relay-stack">
            <p className="relay-fine">
              Code expires in {formatCountdown(msUntil(codeExpiresAt, nowTick))}.
              {resendAvailableAt && msUntil(resendAvailableAt, nowTick) > 0
                ? ` Resend available in ${formatCountdown(msUntil(resendAvailableAt, nowTick))}.`
                : " You can request a new code."}
            </p>
            <div className="relay-actions">
              <input className="relay-input" placeholder="6-digit code" value={otpCode}
                onChange={(e) => setOtpCode(e.target.value)} />
              <RelayButton disabled={busy !== ""}
                onClick={() => void run("email-verify", async () => {
                  await verifyCode(wallet!.address, email, otpCode);
                  // The server confirmed the code; only now is the
                  // email verified. Sending checks the server again.
                  setEmailVerified(true);
                  setCodeExpiresAt(null);
                  setNotice("Email verified.");
                })}>
                Verify
              </RelayButton>
              <RelayButton variant="ghost" disabled={busy !== "" || !resendAvailableAt || msUntil(resendAvailableAt, nowTick) > 0}
                onClick={() => void run("email-resend", async () => {
                  const sent = await resendCode(wallet!.address, email);
                  setCodeExpiresAt(sent.expiresAt);
                  setResendAvailableAt(sent.resendAvailableAt);
                  setNotice("New code sent.");
                })}>
                Resend code
              </RelayButton>
            </div>
          </div>
        )}
        {!wallet && <p className="relay-fine">Create or connect a wallet first. The code is tied to the wallet address.</p>}
      </div>
    </RelayCard>
  );

  // Plain-language line for the connected QoreX state, derived from the
  // same status the adapter uses — no implementation terms on screen.
  const qorexConnectedLine = !qorex?.evmOnDiana
    ? "Connected, but not on the Diana testnet. Switch networks inside QoreX."
    : qorex.coinType === 118
      ? "This account cannot use the network's transaction lane. Switch to your other QoreX account in QoreX."
      : qorex.pqcRegistered === false
        ? "QoreX needs a key registered for this account before it can submit transactions. Register it inside QoreX."
        : wallet?.transactionReady
          ? "Ready to send documents and register them on the network."
          : "Connected to the Diana testnet. Whether this QoreX build submits transactions from a website is untested until the first one is sent.";

  return (
    <div className={section === "landing" ? "relay-root" : "relay-root relay-root--app"}>
      {section === "landing" ? (
        <header className="relay-header">
          <div className="relay-shell">
            <div className="relay-header__row">
              <RelayBrand onHome={() => go("landing")} />
              <div className="relay-header__status">
                <strong>Diana testnet</strong>
                <span>{chain?.ok ? `RPC live, block ${chain.blockNumber ?? "?"}` : "RPC status unknown"}</span>
              </div>
            </div>
            <hr className="relay-signal" aria-hidden="true" />
          </div>
        </header>
      ) : (
        <>
          <aside id="relay-sidebar" className={`relay-sidebar${sidebarOpen ? " relay-sidebar--open" : ""}`}>
            <div className="relay-sidebar__brand">
              <RelayBrand onHome={() => go("landing")} />
            </div>
            <RelayNav
              items={NAV_ITEMS}
              activeId={NAV_ITEMS.some((i) => i.id === section) ? section : ""}
              onNavigate={(id) => {
                setSidebarOpen(false);
                go(id as RelaySection);
              }}
            />
            <div className="relay-sidebar__foot">
              <strong>Diana testnet</strong>
              <span>{chain?.ok ? `RPC live, block ${chain.blockNumber ?? "?"}` : "RPC status unknown"}</span>
              {wallet && <span>{shortAddr(wallet.address)}</span>}
            </div>
          </aside>
          {sidebarOpen && (
            <button type="button" className="relay-backdrop" aria-label="Close navigation" onClick={() => setSidebarOpen(false)} />
          )}
          <div className="relay-topbar">
            <button
              type="button"
              className="relay-btn relay-btn--ghost relay-menu-btn"
              aria-expanded={sidebarOpen}
              aria-controls="relay-sidebar"
              onClick={() => setSidebarOpen((v) => !v)}
            >
              Menu
            </button>
            <RelayBrand onHome={() => go("landing")} />
          </div>
        </>
      )}

      <main className="relay-shell relay-main">
        {error && <RelayAlert kind="error">{error}</RelayAlert>}
        {notice && <RelayAlert kind="notice">{notice}</RelayAlert>}
        {busy && <RelayBusy />}

        {section === "landing" && (
          <div className="relay-section">
            <div className="relay-hero">
              <h1 className="relay-display">
                Only the recipient can open it.
              </h1>
              <p className="relay-lede">
                Vaultora Relay is a sealed-document relay on the QoreChain Diana testnet. A document is sealed on your
                device and travels as ciphertext — only the named recipient can open it.
              </p>
              <div className="relay-hero__actions">
                <RelayButton onClick={() => go("onboarding")}>Create a wallet</RelayButton>
                <RelayButton variant="ghost" onClick={() => go("onboarding")}>Connect QoreX</RelayButton>
              </div>
              <p className="relay-hero__note">
                Sealed with ML-KEM-1024 and X25519, AES-256-GCM. Commitments are SHA-256.
              </p>
            </div>
            <section className="relay-card relay-sealed" aria-labelledby="relay-sealed-title">
              <div className="relay-sealed__head">
                <span className="relay-mark" aria-hidden="true">◆</span>
                <h2 id="relay-sealed-title" className="relay-card__title">A sealed document</h2>
              </div>
              <div className="relay-list">
                <div className="relay-list__row">
                  <div className="relay-list__main">
                    <div className="relay-list__title">Sealed</div>
                    <div className="relay-list__meta">The document is encrypted on this device, before it is sent or stored.</div>
                  </div>
                </div>
                <div className="relay-list__row">
                  <div className="relay-list__main">
                    <div className="relay-list__title">Carried</div>
                    <div className="relay-list__meta">What travels is ciphertext. The commitment is its SHA-256 fingerprint.</div>
                  </div>
                </div>
                <div className="relay-list__row">
                  <div className="relay-list__main">
                    <div className="relay-list__title">Opened</div>
                    <div className="relay-list__meta">Only the named recipient can decrypt it, after the commitment is checked.</div>
                  </div>
                </div>
              </div>
            </section>
            <section className="relay-built" aria-labelledby="relay-built-title">
              <h2 id="relay-built-title" className="relay-h2">Built on</h2>
              <div className="relay-list">
                <div className="relay-list__row">
                  <div className="relay-list__main">
                    <div className="relay-list__title">Network</div>
                    <div className="relay-list__meta">QoreChain Diana testnet, chain 9800.</div>
                  </div>
                </div>
                <div className="relay-list__row">
                  <div className="relay-list__main">
                    <div className="relay-list__title">Storage</div>
                    <div className="relay-list__meta">Ciphertext only. Nothing readable leaves this device.</div>
                  </div>
                </div>
                <div className="relay-list__row">
                  <div className="relay-list__main">
                    <div className="relay-list__title">Seal keys</div>
                    <div className="relay-list__meta">Made on this device and stored wrapped, never sent.</div>
                  </div>
                </div>
              </div>
            </section>
          </div>
        )}

        {section === "onboarding" && (
          <div className="relay-section relay-onboard">
            {createdMnemonic ? (
              // The recovery phrase, shown once at creation. Setup does
              // not advance past this screen until the user confirms.
              <>
                <RelaySectionHead title="Save your recovery phrase" />
                <p className="relay-copy">
                  <strong>Shown once.</strong> Write these words down on paper, offline, in order.
                  Anyone with them can recreate this wallet. They will never be shown again.
                </p>
                <textarea className="relay-input relay-textarea--tall" readOnly value={createdMnemonic}
                  onFocus={(e) => e.target.select()} aria-label="Recovery phrase" />
                <p className="relay-fine">
                  The phrase is never stored in plaintext, never emailed, and never shown again.
                </p>
                <div className="relay-actions">
                  <RelayButton onClick={() => { setCreatedMnemonic(null); setLocalUnlocked(true); setOnboardingStep("choose"); setCreateChoice(null); setNotice("Recovery phrase confirmed saved. It will not be shown again."); }}>
                    I saved my recovery phrase
                  </RelayButton>
                </div>
              </>
            ) : onboardingStep === "create" ? (
              // Create: two ways to protect the wallet, then the action.
              <>
                <button type="button" className="relay-backlink" onClick={() => { setOnboardingStep("choose"); setCreateChoice(null); }}>
                  Back
                </button>
                <RelaySectionHead title="Create a wallet" />
                <div className="relay-choices">
                  <button type="button" className="relay-choice" onClick={() => { setCreateChoice("passkey"); setWrapMethod("prf"); }}>
                    <span className="relay-choice__mark" aria-hidden="true">◆</span>
                    <span className="relay-choice__main">
                      <span className="relay-choice__title">Create with Passkey</span>
                      <span className="relay-choice__meta">Your device passkey protects the wallet stored here.</span>
                    </span>
                  </button>
                  <button type="button" className="relay-choice" onClick={() => { setCreateChoice("phrase"); setWrapMethod("passphrase"); }}>
                    <span className="relay-choice__mark" aria-hidden="true">◆</span>
                    <span className="relay-choice__main">
                      <span className="relay-choice__title">Create with Recovery Phrase</span>
                      <span className="relay-choice__meta">Protect it with a passphrase and back it up with a recovery phrase.</span>
                    </span>
                  </button>
                </div>
                {createChoice === "passkey" && (
                  <div className="relay-stack relay-mt-5">
                    <p className="relay-copy">Your device will ask you to create a passkey. It protects the wallet stored on this device and never leaves it. A recovery phrase is still shown once, as your backup.</p>
                    <div>
                      <RelayButton disabled={busy !== ""} onClick={() => void createLocalWallet()}>
                        {busy === "create-wallet" ? "Creating…" : "Create passkey wallet"}
                      </RelayButton>
                    </div>
                  </div>
                )}
                {createChoice === "phrase" && (
                  <div className="relay-stack relay-mt-5">
                    <p className="relay-copy">Choose a passphrase to protect the wallet on this device. Your recovery phrase is the backup — anyone with it can recreate the wallet.</p>
                    <input className="relay-input" type="password" placeholder="Passphrase (at least 12 characters)" value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)} aria-label="Passphrase" />
                    <div>
                      <RelayButton disabled={busy !== ""} onClick={() => void createLocalWallet()}>
                        {busy === "create-wallet" ? "Creating…" : "Create wallet"}
                      </RelayButton>
                    </div>
                  </div>
                )}
              </>
            ) : onboardingStep === "connect" ? (
              // Connect QoreX: discovery first, then one connect action.
              <>
                <button type="button" className="relay-backlink" onClick={() => setOnboardingStep("choose")}>
                  Back
                </button>
                <RelaySectionHead title="Connect QoreX" />
                {qorexDiscovering ? (
                  <p className="relay-copy">Looking for QoreX…</p>
                ) : qorex && !qorex.installed ? (
                  <div className="relay-stack">
                    <p className="relay-copy">QoreX isn't installed in this browser. Install it, then come back here — nothing on this device changes either way.</p>
                    <div className="relay-actions">
                      <a className="relay-btn relay-btn--primary" href={QOREX_DOWNLOAD_URLS.android} target="_blank" rel="noreferrer">Install QoreX for Android</a>
                      <a className="relay-btn relay-btn--ghost" href={QOREX_DOWNLOAD_URLS.chrome} target="_blank" rel="noreferrer">Get the browser extension</a>
                    </div>
                    <div>
                      <RelayButton variant="ghost" disabled={busy !== ""} onClick={() => { setQorexDiscovering(true); void probeQorexStatus().then((s) => { setQorex(s); setQorexDiscovering(false); }); }}>
                        Check again
                      </RelayButton>
                    </div>
                  </div>
                ) : (
                  <div className="relay-stack">
                    <p className="relay-copy">QoreX will ask you to approve this site. Approve in QoreX to continue.</p>
                    <div>
                      <RelayButton disabled={busy !== ""} onClick={() => void connectQorex("evm")}>
                        {busy === "connect-qorex" ? "Connecting…" : "Connect QoreX"}
                      </RelayButton>
                    </div>
                    <div>
                      <button type="button" className="relay-backlink" disabled={busy !== ""} onClick={() => void connectQorex("native")}>
                        Connect a native QoreX account instead
                      </button>
                    </div>
                  </div>
                )}
              </>
            ) : onboardingStep === "restore" ? (
              // Restore: phrase + new protection, on its own screen.
              <>
                <button type="button" className="relay-backlink" onClick={() => setOnboardingStep("choose")}>
                  Back
                </button>
                <RelaySectionHead title="Restore existing wallet" />
                <div className="relay-stack">
                  <p className="relay-copy">
                    Enter the recovery phrase shown once at creation to recreate the wallet on this device. Restoring needs the
                    phrase, plus a new passkey or passphrase to protect it here.
                  </p>
                  <textarea className="relay-input" placeholder="Enter the recovery phrase, words separated by spaces" value={restorePhrase}
                    onChange={(e) => setRestorePhrase(e.target.value)} aria-label="Recovery phrase" />
                  <div className="relay-actions" role="group" aria-label="Protection for restored wallet">
                    <RelayButton variant={restoreMethod === "prf" ? "primary" : "ghost"} onClick={() => setRestoreMethod("prf")}>Device passkey</RelayButton>
                    <RelayButton variant={restoreMethod === "passphrase" ? "primary" : "ghost"} onClick={() => setRestoreMethod("passphrase")}>Passphrase</RelayButton>
                  </div>
                  {restoreMethod === "passphrase" && (
                    <input className="relay-input" type="password" placeholder="New passphrase (at least 12 characters)" value={restorePassphrase}
                      onChange={(e) => setRestorePassphrase(e.target.value)} aria-label="New passphrase" />
                  )}
                  <div>
                    <RelayButton disabled={busy !== "" || !restorePhrase.trim()} onClick={() => void restoreLocalWallet()}>
                      {busy === "restore-wallet" ? "Restoring…" : "Restore wallet"}
                    </RelayButton>
                  </div>
                  <p className="relay-fine">
                    Wallets created after phrase backup was added restore exactly. A wallet created before then restores the same
                    addresses, but documents sealed with the original wallet cannot be opened on the restored device — its seal keys
                    were random, not derived from the phrase.
                  </p>
                  <p className="relay-fine">
                    A restored wallet is still a local wallet: it can seal and open documents, but it cannot submit network
                    transactions — that still needs QoreX.
                  </p>
                </div>
              </>
            ) : wallet?.kind === "qorex" ? (
              // QoreX connected: address, what it can do, disconnect.
              <>
                <RelaySectionHead title="Wallet connected" />
                <RelayCard featured>
                  <p className="relay-copy"><strong>QoreX</strong></p>
                  <p className="relay-copy"><code className="relay-mono">{shortAddr(wallet.address)}</code></p>
                  <p className="relay-copy">{qorexConnectedLine}</p>
                </RelayCard>
                <div className="relay-actions relay-mt-5">
                  <RelayButton variant="ghost" disabled={busy !== ""} onClick={() => disconnectQorexWallet()}>
                    Disconnect QoreX
                  </RelayButton>
                </div>
              </>
            ) : wallet && localUnlocked ? (
              // Local wallet, unlocked: what it can do, lock, connect QoreX, recovery.
              <>
                <RelaySectionHead title="Wallet ready" />
                <RelayCard featured>
                  <p className="relay-copy"><strong>Relay wallet on this device</strong></p>
                  <p className="relay-copy"><code className="relay-mono">{shortAddr(wallet.address)}</code></p>
                  <p className="relay-copy">Can seal and open documents. It cannot submit network transactions — connect QoreX for that.</p>
                </RelayCard>
                <div className="relay-actions relay-mt-5">
                  <RelayButton variant="ghost" onClick={() => { lockRelayLocalWallet(); setWallet(null); setLocalUnlocked(false); setNotice("Wallet locked."); }}>
                    Lock wallet
                  </RelayButton>
                  <RelayButton variant="ghost" onClick={() => setOnboardingStep("connect")}>
                    Connect QoreX
                  </RelayButton>
                </div>
                <div className="relay-mt-6">
                  <RelayCard title="Recovery">
                    <p className="relay-copy">
                      There is no recovery without your passkey or passphrase. No codes are emailed. Lose both and the
                      wallet is gone. Your recovery phrase is shown once, at creation — write it down offline. It is never
                      stored in plaintext, never emailed, and never shown again.
                    </p>
                    <RelayButton
                      variant="danger"
                      onClick={() => void run("delete-wallet", async () => {
                        await deleteRelayLocalWallet();
                        setLocalInfo(null);
                        setWallet(null);
                        setLocalUnlocked(false);
                        setNotice("Wallet deleted from this device.");
                      })}
                      disabled={!localInfo}
                    >
                      Delete stored wallet
                    </RelayButton>
                  </RelayCard>
                </div>
              </>
            ) : localInfo ? (
              // A wallet is stored on this device but locked: one job, unlock it.
              <>
                <RelaySectionHead title="Your wallet is on this device" />
                <p className="relay-copy">
                  <code className="relay-mono">{shortAddr(localInfo.evmAddress)}</code>
                </p>
                <div className="relay-stack">
                  {localInfo.wrapping === "passphrase" && (
                    <input className="relay-input" type="password" placeholder="Passphrase to unlock" value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)} aria-label="Passphrase to unlock" />
                  )}
                  <div>
                    <RelayButton disabled={busy !== ""} onClick={() => void unlockLocalWallet()}>
                      {busy === "unlock-wallet" ? "Unlocking…" : "Unlock wallet"}
                    </RelayButton>
                  </div>
                  <p className="relay-fine">
                    {localInfo.wrapping === "prf"
                      ? "Your device will ask for your passkey."
                      : "Enter the passphrase you chose when this wallet was created."}
                  </p>
                </div>
                <div className="relay-mt-6">
                  <button type="button" className="relay-backlink" onClick={() => setOnboardingStep("connect")}>
                    Connect QoreX instead
                  </button>
                </div>
              </>
            ) : (
              // The two choices, and nothing else.
              <>
                <RelaySectionHead title="Set up your wallet" />
                <p className="relay-copy">Your wallet holds the keys that seal and open your documents.</p>
                <div className="relay-choices">
                  <button type="button" className="relay-choice" onClick={() => setOnboardingStep("create")}>
                    <span className="relay-choice__mark" aria-hidden="true">◆</span>
                    <span className="relay-choice__main">
                      <span className="relay-choice__title">Create a wallet</span>
                      <span className="relay-choice__meta">Create a secure Vaultora Relay wallet on this device.</span>
                    </span>
                  </button>
                  <button type="button" className="relay-choice" onClick={() => setOnboardingStep("connect")}>
                    <span className="relay-choice__mark" aria-hidden="true">◆</span>
                    <span className="relay-choice__main">
                      <span className="relay-choice__title">Connect QoreX</span>
                      <span className="relay-choice__meta">Connect your existing QoreX wallet.</span>
                    </span>
                  </button>
                </div>
                <div className="relay-mt-6">
                  <button type="button" className="relay-backlink" onClick={() => setOnboardingStep("restore")}>
                    Restore existing wallet
                  </button>
                </div>
              </>
            )}
            {wallet && !createdMnemonic && (wallet.kind === "qorex" || localUnlocked) && (
              <div className="relay-mt-6">{emailVerifyCard}</div>
            )}
          </div>
        )}


        {section === "dashboard" && (
          <div className="relay-section">
            <RelaySectionHead title="Dashboard" />
            {!wallet && (
              <p className="relay-copy">
                No wallet connected. <button type="button" className="relay-btn relay-btn--ghost" onClick={() => go("onboarding")}>Set up a wallet</button> to send and receive.
              </p>
            )}
            {wallet && (
              <RelayCard featured>
                <p className="relay-copy"><strong>{wallet.label}</strong></p>
                <p className="relay-copy"><code className="relay-mono">{shortAddr(wallet.address)}</code></p>
                <p className="relay-copy">{wallet.readiness}</p>
                <p className="relay-copy">Network: {wallet.network}. Can send transactions: {wallet.transactionReady ? "yes" : "no"}</p>
              </RelayCard>
            )}
            <div className="relay-grid relay-grid--3 relay-mt-5">
              <RelayCard flat>
                <RelayStat value={sentDocs.length} label="Documents sent" />
              </RelayCard>
              <RelayCard flat>
                <RelayStat value={receivedDocs.length} label="Documents received" />
              </RelayCard>
              <RelayCard flat>
                <RelayStat value={recipients.filter((r) => r.status === "unverified" || r.status === "imported").length} label="Recipients to verify" />
              </RelayCard>
            </div>
            <div className="relay-actions relay-mt-5">
              <RelayButton onClick={() => go("send")}>Send a document</RelayButton>
              <RelayButton variant="ghost" onClick={() => go("received")}>View received</RelayButton>
            </div>
            <hr className="relay-divider" />
            <RelaySectionHead level={2} title="Recent activity" />
            {docs.length === 0 ? (
              <RelayEmptyState title="No Relay documents yet">
                <p>Send your first document and it will appear here.</p>
              </RelayEmptyState>
            ) : (
              <RelayCard flat>
                <div className="relay-list">
                  {docs.slice(0, 8).map((d) => (
                    <div key={d.docId} className="relay-list__row">
                      <div className="relay-list__main">
                        <div className="relay-list__title">{d.fileName}</div>
                        <div className="relay-list__meta">{documentStatus(d)}, {d.createdAt.slice(0, 10)}, commitment <code className="relay-mono">{d.commitment.slice(0, 18)}…</code></div>
                      </div>
                      {d.onChain.txHash && (
                        <a href={explorerTxUrl(d.onChain.txHash)} target="_blank" rel="noreferrer">View transaction</a>
                      )}
                      {wallet && d.senderAddress.toLowerCase() === wallet.address.toLowerCase() && !d.revoked && (
                        <div className="relay-list__actions">
                          <RelayButton variant="ghost" disabled={busy !== ""} onClick={() => void revokeDocument(d)}>
                            Revoke
                          </RelayButton>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </RelayCard>
            )}
          </div>
        )}

        {section === "send" && (
          <div className="relay-section">
            <RelaySectionHead title="Send a document" lede="Encrypt locally. Store ciphertext only." />
            <div className="relay-grid relay-grid--2">
              <RelayCard>
                <div className="relay-stack">
                  <RelayField label="Recipient">
                    <select className="relay-input" value={sendRecipientId} onChange={(e) => setSendRecipientId(e.target.value)}>
                      <option value="">Choose a verified recipient…</option>
                      {recipients.map((r) => (
                        <option key={r.id} value={r.id}>{r.displayName}, {r.status} ({shortAddr(r.address)})</option>
                      ))}
                    </select>
                  </RelayField>
                  {sendRecipient && (
                    <p className="relay-copy">
                      Fingerprint: <code className="relay-mono">{sendRecipient.fingerprint.slice(0, 32)}…</code><br />{sendRecipient.statusDetail}
                    </p>
                  )}
                  <RelayField label="File (max 10 MiB)">
                    <input className="relay-input" type="file" onChange={(e) => setSendFile(e.target.files?.[0] ?? null)} />
                  </RelayField>
                  <RelayField label="Expiry (days, optional)">
                    <input className="relay-input" type="number" min="1" max="365" placeholder="No expiry" value={expiryDays}
                      onChange={(e) => setExpiryDays(e.target.value)} />
                  </RelayField>
                  <div>
                    <RelayButton disabled={busy !== "" || !wallet || !sendRecipient || !sendFile}
                      onClick={() => void sendDocument()}>
                      {busy === "send" ? "Sealing…" : "Encrypt and store"}
                    </RelayButton>
                  </div>
                  {!wallet && <p className="relay-fine">Connect or create a wallet first.</p>}
                </div>
                {lastSent && (
                  <p className="relay-copy relay-mt-4">
                    Sent: {lastSent.fileName}. Document <code className="relay-mono">{lastSent.docId}</code><br />
                    Commitment: <code className="relay-mono">{lastSent.commitment}</code>
                  </p>
                )}
              </RelayCard>
              <RelayCard title="Recipients">
                <p className="relay-copy">
                  Import a QoreSeal recipient card (JSON), then verify it against the Diana registry. A recipient is
                  trusted only from a verified card, never from a typed address.
                </p>
                <div className="relay-stack">
                  <input className="relay-input" placeholder="Display name (e.g. Bob)" value={cardName}
                    onChange={(e) => setCardName(e.target.value)} />
                  <textarea className="relay-input" placeholder="Paste recipient card JSON here…" value={cardText}
                    onChange={(e) => setCardText(e.target.value)} />
                  <div>
                    <RelayButton variant="ghost" disabled={busy !== "" || !cardText} onClick={() => void importCard()}>Import card</RelayButton>
                  </div>
                </div>
                <div className="relay-list relay-mt-4">
                  {recipients.length === 0 && <p className="relay-copy">No recipients yet.</p>}
                  {recipients.map((r) => (
                    <div key={r.id} className="relay-list__row">
                      <div className="relay-list__main">
                        <div className="relay-list__title">{r.displayName}, {shortAddr(r.address)}</div>
                        <div className="relay-list__meta">{r.statusDetail}</div>
                      </div>
                      <RelayBadge tone={recipientTone(r.status)}>{r.status}</RelayBadge>
                      <div className="relay-list__actions">
                        <RelayButton variant="ghost" disabled={busy !== "" || !r.card} onClick={() => void verifyRecipient(r.id)}>
                          Verify on chain
                        </RelayButton>
                      </div>
                    </div>
                  ))}
                </div>
              </RelayCard>
            </div>
          </div>
        )}

        {section === "received" && (
          <div className="relay-section">
            <RelaySectionHead
              title="Received"
              lede="Only documents addressed to you. Each is verified before it is decrypted."
            />
            {receivedDocs.length === 0 ? (
              <RelayEmptyState title="Nothing received yet">
                <p>Documents sealed for you will appear here.</p>
              </RelayEmptyState>
            ) : (
              <RelayCard flat>
                <div className="relay-list">
                  {receivedDocs.map((d) => (
                    <div key={d.docId} className="relay-list__row">
                      <div className="relay-list__main">
                        <div className="relay-list__title">{d.fileName}</div>
                        <div className="relay-list__meta">From {shortAddr(d.senderAddress)}, {d.createdAt.slice(0, 10)}, {documentStatus(d)}</div>
                      </div>
                      <div className="relay-list__actions">
                        <RelayButton disabled={busy !== ""} onClick={() => void receiveDocument(d)}>
                          {busy === `receive-${d.docId}` ? "Verifying…" : "Verify and decrypt"}
                        </RelayButton>
                        <RelayButton variant="ghost"
                          disabled={busy !== "" || d.revoked || wallet?.address.toLowerCase() !== d.senderAddress.toLowerCase()}
                          title={wallet?.address.toLowerCase() === d.senderAddress.toLowerCase() ? undefined : "Only the sender can revoke this document."}
                          onClick={() => void revokeDocument(d)}>
                          Revoke
                        </RelayButton>
                      </div>
                      {receiveResult && receiveResult.docId === d.docId && (
                        <a href={receiveResult.url} download={receiveResult.name}>
                          Download {receiveResult.name}
                        </a>
                      )}
                    </div>
                  ))}
                </div>
              </RelayCard>
            )}
          </div>
        )}

        {section === "verify" && (
          <div className="relay-section">
            <RelayCard title="Verify a document" featured>
              <p className="relay-copy">
                Enter a document id. Relay recomputes the SHA-256 commitment of the stored ciphertext and compares it
                with the recorded one.
              </p>
              <div className="relay-actions">
                <input className="relay-input" placeholder="Document id" value={verifyDocId}
                  onChange={(e) => setVerifyDocId(e.target.value)} />
                <RelayButton disabled={busy !== "" || !verifyDocId} onClick={() => void verifyDocument()}>
                  Verify
                </RelayButton>
              </div>
              {verifyResult && <p className="relay-copy relay-mt-4">{verifyResult}</p>}
              <p className="relay-copy relay-mt-4">
                Registry contract: {RELAY_REGISTRY_ADDRESS ? RELAY_REGISTRY_ADDRESS : "not deployed yet"}
              </p>
              <p className="relay-copy">
                Explorer: <a href={QORECHAIN_EXPLORER_URL} target="_blank" rel="noreferrer">{QORECHAIN_EXPLORER_URL}</a>
              </p>
            </RelayCard>
          </div>
        )}

        {section === "security" && (
          <div className="relay-section">
            <RelaySectionHead title="Wallet and network" />
            <div className="relay-grid relay-grid--2">
              <RelayCard title="Wallet">
                {wallet ? (
                  <div className="relay-stack">
                    <p className="relay-copy">{wallet.label}, {shortAddr(wallet.address)}</p>
                    <p className="relay-copy">{wallet.readiness}</p>
                    <p className="relay-copy">Can send EVM transactions: {wallet.capabilities.canSubmitEvmTx ? "yes" : "no"}</p>
                    <p className="relay-copy">Can send native transactions: {wallet.capabilities.canSubmitNativeTx ? "yes" : "no"}</p>
                    <p className="relay-copy">Can decrypt Relay documents: {wallet.capabilities.canDecryptRelayDocuments ? "yes" : "no"}</p>
                  </div>
                ) : (
                  <p className="relay-copy">No wallet connected.</p>
                )}
                <div className="relay-actions relay-mt-4">
                  <RelayButton variant="ghost" onClick={() => { lockRelayLocalWallet(); setWallet(null); setLocalUnlocked(false); setNotice("Wallet locked."); }}>
                    Lock wallet
                  </RelayButton>
                  <RelayButton variant="ghost" onClick={() => void fetchVerificationStatus(wallet?.address ?? "").then((s) => setNotice(`Email verification: ${s.verified ? "verified" : "not verified"}.`)).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))} disabled={!wallet}>
                    Check email verification
                  </RelayButton>
                </div>
                <div className="relay-mt-4">
                  <RelayButton disabled={busy !== ""} onClick={() => void exportMyCard()}>
                    {busy === "export-card" ? "Signing…" : "Export my recipient card"}
                  </RelayButton>
                  {exportedCard && (
                    <textarea className="relay-input relay-textarea--tall relay-mt-3" readOnly value={exportedCard}
                      onFocus={(e) => e.target.select()} />
                  )}
                </div>
              </RelayCard>
              <RelayCard title="Network">
                <div className="relay-stack">
                  <p className="relay-copy">Diana RPC: {chain?.ok ? `live, chain 9800, block ${chain.blockNumber ?? "?"}` : `unreachable (${chain?.error ?? "unknown"})`}</p>
                  <p className="relay-copy">QoreX installed: {qorex?.installed ? "yes" : "no"}</p>
                  <p className="relay-copy">Registry contract: {RELAY_REGISTRY_ADDRESS || "not deployed"}</p>
                  <p className="relay-copy">Storage: this device, ciphertext only</p>
                </div>
                <div className="relay-mt-4">
                  <RelayButton variant="ghost" onClick={() => void run("recheck", async () => {
                    setChain(await checkDianaChain());
                    setQorex(await probeQorexStatus());
                    setNotice("Status checked.");
                  })}>
                    Check again
                  </RelayButton>
                </div>
              </RelayCard>
            </div>
          </div>
        )}

        {section === "history" && (
          <div className="relay-section">
            <RelaySectionHead
              title="Transaction history"
              lede="Only real QoreChain transactions appear here. Phase 0 has submitted none."
            />
            {docs.filter((d) => d.onChain.txHash).length === 0 ? (
              <RelayEmptyState title="No on-chain transactions yet">
                <p>A real registration will appear here when one is submitted.</p>
              </RelayEmptyState>
            ) : (
              <RelayCard flat>
                <div className="relay-list">
                  {docs.filter((d) => d.onChain.txHash).map((d) => (
                    <div key={d.docId} className="relay-list__row">
                      <div className="relay-list__main">
                        <div className="relay-list__title">{d.fileName}</div>
                        <div className="relay-list__meta"><code className="relay-mono">{d.onChain.txHash}</code></div>
                      </div>
                      <a href={explorerTxUrl(d.onChain.txHash!)} target="_blank" rel="noreferrer">View transaction</a>
                    </div>
                  ))}
                </div>
              </RelayCard>
            )}
          </div>
        )}
      </main>

      <footer className="relay-shell">
        <p className="relay-footer">Vaultora Relay. QoreChain Diana testnet. Only ciphertext leaves this device.</p>
      </footer>
    </div>
  );
}
