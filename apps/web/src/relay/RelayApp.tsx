/**
 * Vaultora Relay UI (Phase 0) — hash-routed under `#relay`.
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
 * Wiring: App.tsx renders <RelayApp/> when the hash starts with `#relay`
 * (see sectionFromHash). Relay never touches the Stellar vault state.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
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
  RelayPipeline,
  RelaySectionHead,
  RelayStat,
  recipientTone,
} from "./ui";
import type { RelayPipelineItem } from "./ui";
import { checkDianaChain, envelopeCommitment, explorerTxUrl, QORECHAIN_EXPLORER_URL, RELAY_REGISTRY_ADDRESS } from "./qorechain";
import type { LiveChainCheck } from "./qorechain";
import {
  connectQorexEvm,
  connectQorexNative,
  fetchChainKeyStatus,
  probeQorexStatus,
  QOREX_DOWNLOAD_URLS,
  QOREX_EVM_TX_UNSUPPORTED_NOTE,
} from "./qorex";
import type { QorexStatus } from "./qorex";
import {
  createRelayLocalWallet,
  deleteRelayLocalWallet,
  getStoredRelayLocalWalletInfo,
  getUnlockedRelayLocalWallet,
  lockRelayLocalWallet,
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
import { documentStatus, receiveRelayDocument, revokeRelayDocument, sendRelayDocument } from "./flow";
import {
  relayWalletFromLocal,
  relayWalletFromQorex,
  RELAY_LOCAL_WALLET_LIMIT_NOTE,
} from "./walletAdapter";
import type { RelayWallet } from "./walletAdapter";
import { fetchVerificationStatus, requestCode, verifyCode } from "../lib/emailVerification";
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

const PIPELINE_ITEMS: RelayPipelineItem[] = [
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

  async function createLocalWallet(): Promise<void> {
    await run("create-wallet", async () => {
      const info = await createRelayLocalWallet({
        method: wrapMethod,
        passphrase: wrapMethod === "passphrase" ? passphrase : undefined,
      });
      setLocalInfo(info);
      setWallet(relayWalletFromLocal(info));
      setNotice(
        "Relay local wallet created. It is wrapped and stored encrypted on this device. " +
          RELAY_LOCAL_WALLET_LIMIT_NOTE,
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
      setNotice("Relay local wallet unlocked for this session.");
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
        try {
          const keys = await fetchChainKeyStatus(c.address);
          setQorex((s) => (s ? { ...s, pqcRegistered: keys.pqcRegistered, kemRegistered: keys.kemRegistered, evmWindowLive: keys.evmWindowLive } : s));
        } catch {
          // Read-only status is best-effort; connection itself succeeded.
        }
        setNotice("QoreX connected on Diana. " + QOREX_EVM_TX_UNSUPPORTED_NOTE);
      } else {
        const c = await connectQorexNative();
        const status = await probeQorexStatus();
        status.nativeAddress = c.address;
        setQorex(status);
        const w = relayWalletFromQorex(status);
        if (w) setWallet(w);
        setNotice(`QoreX native account connected: ${c.address}.`);
      }
    });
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
      setNotice(`Imported ${rec.displayName}. Status: Imported — verify it against the chain registry before sending.`);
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
      setNotice(`Recipient ${verified.displayName}: ${verified.status} — ${verified.statusDetail}`);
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
      if (sendRecipient.status === "unverified") {
        throw new Error("This recipient is Unverified. Verify their card against the chain registry first.");
      }
      if (!sendFile) throw new Error("Choose a file.");
      const bytes = new Uint8Array(await sendFile.arrayBuffer());
      const expiresAtMs = expiryDays ? Date.now() + Number(expiryDays) * 24 * 60 * 60 * 1000 : undefined;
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
        `Sealed and stored ciphertext only. Commitment ${doc.commitment.slice(0, 24)}…. ` +
          (RELAY_REGISTRY_ADDRESS
            ? "On-chain registration is pending QoreX EVM transaction support — no transaction was faked."
            : "RelayRegistry is not deployed yet — no transaction was attempted."),
      );
    });
  }

  // ---- receive / verify ----
  const [receiveResult, setReceiveResult] = useState<{ name: string; url: string } | null>(null);
  async function receiveDocument(doc: RelayDocumentMetadata): Promise<void> {
    await run(`receive-${doc.docId}`, async () => {
      const material = getUnlockedRelayLocalWallet();
      if (!material) throw new Error("Unlock your Relay local wallet first — decryption needs its seal keys. QoreX-held keys cannot decrypt from a website.");
      const seed = Uint8Array.from(atob(material.sealSeedBase64), (c) => c.charCodeAt(0));
      const keys = sealKeysFromSeedBytes(seed);
      const out = await receiveRelayDocument({ doc, storage, keys });
      const url = URL.createObjectURL(new Blob([out.bytes as BlobPart], { type: out.fileType }));
      setReceiveResult({ name: out.fileName, url });
      setNotice(`Verified: commitment matches the stored ciphertext. Decrypted ${out.fileName} locally.`);
    });
  }
  const [verifyDocId, setVerifyDocId] = useState("");
  const [verifyResult, setVerifyResult] = useState<string>("");
  const [exportedCard, setExportedCard] = useState("");
  async function exportMyCard(): Promise<void> {
    await run("export-card", async () => {
      const material = getUnlockedRelayLocalWallet();
      if (!material) throw new Error("Unlock your Relay local wallet first — signing your card needs its keys.");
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
      setNotice("Your recipient card is signed. Share the JSON with senders — it contains only public keys and a signature.");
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
        setVerifyResult(`INVALID — commitment mismatch. The stored ciphertext does not match the recorded commitment. Status: ${status}.`);
        return;
      }
      setVerifyResult(
        `VERIFIED — commitment matches the stored ciphertext. Status: ${status}. ` +
          (doc.onChain.txHash
            ? `On-chain tx: ${doc.onChain.txHash}.`
            : "Not registered on chain (no transaction has been submitted)."),
      );
    });
  }

  return (
    <div className="relay-root">
      <header className="relay-header">
        <div className="relay-shell">
          <div className="relay-header__row">
            <RelayBrand onHome={() => go("landing")} />
            <div className="relay-header__chips">
              <RelayBadge>QoreChain Diana testnet · chain 9800</RelayBadge>
              <RelayBadge tone={chain?.ok ? "gold" : "muted"}>
                {chain?.ok ? `RPC live · block ${chain.blockNumber ?? "?"}` : "RPC status unknown"}
              </RelayBadge>
            </div>
          </div>
          <hr className="relay-signal" aria-hidden="true" />
          <RelayPipeline
            items={PIPELINE_ITEMS}
            activeId={PIPELINE_ITEMS.some((i) => i.id === section) ? section : ""}
            onNavigate={(id) => go(id as RelaySection)}
          />
        </div>
      </header>

      <main className="relay-shell relay-main">
        {error && <RelayAlert kind="error">{error}</RelayAlert>}
        {notice && <RelayAlert kind="notice">{notice}</RelayAlert>}
        {busy && <RelayBusy label={busy} />}

        {section === "landing" && (
          <div className="relay-section">
            <div className="relay-hero">
              <div className="relay-hero__seal" aria-hidden="true">◆</div>
              <p className="relay-kicker">QoreChain Diana · Encrypted document relay</p>
              <h1 className="relay-display">
                Send a document <em>only its recipient</em> can open.
              </h1>
              <p className="relay-lede">
                Vaultora Relay encrypts a document locally with QoreSeal (ML-KEM-1024 + X25519, AES-256-GCM),
                uploads only ciphertext, and records a SHA-256 commitment you can verify independently.
                Built for QoreChain Diana testnet.
              </p>
              <div className="relay-hero__actions">
                <RelayButton onClick={() => go("onboarding")}>Create wallet with passkey</RelayButton>
                <RelayButton variant="ghost" onClick={() => go("onboarding")}>Connect QoreX</RelayButton>
              </div>
              <div className="relay-hero__strip" aria-label="Sealing scheme">
                <RelayBadge>ML-KEM-1024 + X25519</RelayBadge>
                <RelayBadge>AES-256-GCM</RelayBadge>
                <RelayBadge>SHA-256 commitment</RelayBadge>
              </div>
            </div>
            <RelayCard title="Honest limits (Phase 0)" featured>
              <ul className="relay-limits">
                <li>
                  <span className="relay-limits__num" aria-hidden="true">01</span>
                  <span>Passkey onboarding creates a Relay local wallet. It is <strong>not</strong> a QoreChain hybrid signer — WebAuthn cannot produce ML-DSA-87 signatures. QoreChain transactions require QoreX.</span>
                </li>
                <li>
                  <span className="relay-limits__num" aria-hidden="true">02</span>
                  <span>QoreX 0.3.x does not answer <code className="relay-mono">eth_sendTransaction</code> from a website, so on-chain RelayRegistry registration is pending wallet support. No transaction is faked.</span>
                </li>
                <li>
                  <span className="relay-limits__num" aria-hidden="true">03</span>
                  <span>QoreX refuses KEM/PQC key management from any website. On-chain KEM registration happens inside QoreX; Relay only reads the registry and verifies signed recipient cards against it.</span>
                </li>
                <li>
                  <span className="relay-limits__num" aria-hidden="true">04</span>
                  <span>Documents are capped at 10 MiB in Phase 0. Storage is this device (IndexedDB) unless Supabase is configured.</span>
                </li>
              </ul>
            </RelayCard>
          </div>
        )}

        {section === "onboarding" && (
          <div className="relay-section">
            <RelaySectionHead
              kicker="Onboarding"
              title="Set up your Relay wallet"
              lede="Two paths in. Either one gives you a wallet that can seal documents for a verified recipient — nothing more, and nothing is faked."
            />
            <div className="relay-grid relay-grid--2">
              <RelayCard title="Path A — Create a Relay wallet with a passkey" kicker="Local wallet">
                <p className="relay-copy">
                  Creates a local QoreChain EVM key + QoreSeal keys, wrapped with AES-256-GCM. Wrapping key:
                  WebAuthn PRF (preferred) or a passphrase (PBKDF2, 250,000 iterations). Plaintext keys are never stored.
                </p>
                {localInfo ? (
                  <div className="relay-stack">
                    <p className="relay-copy">Wallet exists on this device — {shortAddr(localInfo.evmAddress)} ({localInfo.wrapping} wrapping).</p>
                    <div className="relay-actions">
                      <RelayButton disabled={busy !== ""} onClick={() => void unlockLocalWallet()}>
                        {busy === "unlock-wallet" ? "Unlocking…" : "Unlock wallet"}
                      </RelayButton>
                      <RelayButton variant="ghost" onClick={() => { lockRelayLocalWallet(); setWallet(null); setNotice("Relay local wallet locked."); }}>
                        Lock
                      </RelayButton>
                    </div>
                    {localInfo.wrapping === "passphrase" && (
                      <input className="relay-input" type="password" placeholder="Passphrase to unlock" value={passphrase}
                        onChange={(e) => setPassphrase(e.target.value)} />
                    )}
                  </div>
                ) : (
                  <div className="relay-stack">
                    <div className="relay-actions" role="group" aria-label="Wrapping method">
                      <RelayButton variant={wrapMethod === "prf" ? "primary" : "ghost"} onClick={() => setWrapMethod("prf")}>Passkey PRF</RelayButton>
                      <RelayButton variant={wrapMethod === "passphrase" ? "primary" : "ghost"} onClick={() => setWrapMethod("passphrase")}>Passphrase</RelayButton>
                    </div>
                    {wrapMethod === "passphrase" && (
                      <input className="relay-input" type="password" placeholder="Passphrase (min 12 characters)" value={passphrase}
                        onChange={(e) => setPassphrase(e.target.value)} />
                    )}
                    <div>
                      <RelayButton disabled={busy !== ""} onClick={() => void createLocalWallet()}>
                        {busy === "create-wallet" ? "Creating…" : "Create Relay wallet"}
                      </RelayButton>
                    </div>
                    <p className="relay-fine">After creation, verify your email below. Email alone never recovers this wallet.</p>
                  </div>
                )}
              </RelayCard>

              <RelayCard title="Path B — Connect QoreX" kicker="Extension wallet">
                <p className="relay-copy">
                  QoreX is detected via <code className="relay-mono">window.qorex</code> and EIP-6963 — never <code className="relay-mono">window.ethereum</code>.
                  {qorex && !qorex.installed && " QoreX is not installed in this browser."}
                </p>
                <div className="relay-actions">
                  <RelayButton disabled={busy !== ""} onClick={() => void connectQorex("evm")}>
                    {busy === "connect-qorex" ? "Connecting…" : "Connect QoreX (EVM)"}
                  </RelayButton>
                  <RelayButton variant="ghost" disabled={busy !== ""} onClick={() => void connectQorex("native")}>
                    Connect QoreX (native)
                  </RelayButton>
                  <a className="relay-btn relay-btn--ghost" href={QOREX_DOWNLOAD_URLS.chrome} target="_blank" rel="noreferrer">Get QoreX</a>
                </div>
                {qorex?.installed && (
                  <div className="relay-stack">
                    <p className="relay-copy">EVM on Diana: {qorex.evmOnDiana ? "yes" : "no — switch networks inside QoreX"}</p>
                    <p className="relay-copy">Native signAndBroadcast: {qorex.nativeSignAndBroadcast ? "declared" : "not declared"}</p>
                    <p className="relay-copy">EVM transactions from this page: not supported by QoreX 0.3.x</p>
                    {qorex.pqcRegistered !== null && <p className="relay-copy">PQC key registered: {qorex.pqcRegistered ? "yes" : "no"}</p>}
                    {qorex.kemRegistered !== null && <p className="relay-copy">KEM key registered: {qorex.kemRegistered ? "yes" : "no"}</p>}
                    {qorex.evmWindowLive !== null && <p className="relay-copy">EVM window live: {qorex.evmWindowLive ? "yes" : "no"}</p>}
                  </div>
                )}
              </RelayCard>

              <RelayCard title="Email verification" kicker="Identity">
                <p className="relay-copy">
                  Reuses the existing server-side OTP (Resend). Codes are 10 minutes, single-use, hashed server-side.
                  {emailVerified ? " This device's email is verified." : ""}
                </p>
                <div className="relay-stack">
                  <input className="relay-input" type="email" placeholder="you@example.com" value={email}
                    onChange={(e) => setEmail(e.target.value)} />
                  <div>
                    <RelayButton variant="ghost" disabled={busy !== "" || !email || !wallet}
                      onClick={() => void run("email-send", async () => {
                        await requestCode(wallet!.address, email);
                        setEmailSent(true);
                        setNotice("Verification code sent (if email is configured on the server).");
                      })}>
                      Send code
                    </RelayButton>
                  </div>
                  {emailSent && (
                    <div className="relay-actions">
                      <input className="relay-input" placeholder="6-digit code" value={otpCode}
                        onChange={(e) => setOtpCode(e.target.value)} />
                      <RelayButton disabled={busy !== ""}
                        onClick={() => void run("email-verify", async () => {
                          await verifyCode(wallet!.address, email, otpCode);
                          setEmailVerified(true);
                          setNotice("Email verified.");
                        })}>
                        Verify
                      </RelayButton>
                    </div>
                  )}
                  {!wallet && <p className="relay-fine">Create or connect a wallet first — the code is tied to the wallet address.</p>}
                </div>
              </RelayCard>

              <RelayCard title="Recovery" kicker="No way back">
                <p className="relay-copy">
                  The Relay local wallet has no recovery without its passkey (PRF) or passphrase. No recovery codes
                  are emailed. If you lose both, the wallet — and documents only you can decrypt — are unrecoverable.
                  Back up the wallet mnemonic shown at creation time in a safe place (it is shown once, never stored).
                </p>
                <RelayButton
                  variant="danger"
                  onClick={() => void run("delete-wallet", async () => {
                    await deleteRelayLocalWallet();
                    setLocalInfo(null);
                    setWallet(null);
                    setNotice("Stored Relay local wallet deleted from this device.");
                  })}
                  disabled={!localInfo}
                >
                  Delete stored wallet from this device
                </RelayButton>
              </RelayCard>
            </div>
          </div>
        )}

        {section === "dashboard" && (
          <div className="relay-section">
            <RelaySectionHead kicker="Dashboard" title="Dashboard" />
            {!wallet && (
              <p className="relay-copy">
                No wallet connected. <button type="button" className="relay-btn relay-btn--ghost" onClick={() => go("onboarding")}>Create or connect one</button> to send and receive.
              </p>
            )}
            {wallet && (
              <RelayCard featured>
                <p className="relay-copy"><strong>{wallet.label}</strong> — {shortAddr(wallet.address)}</p>
                <p className="relay-copy">{wallet.readiness}</p>
                <p className="relay-copy">Network: {wallet.network} · Transaction-ready: {wallet.transactionReady ? "yes" : "no"}</p>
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
                <RelayStat value={recipients.filter((r) => r.status === "unverified" || r.status === "imported").length} label="Recipients needing verification" />
              </RelayCard>
            </div>
            <div className="relay-actions relay-mt-5">
              <RelayButton onClick={() => go("send")}>Send document</RelayButton>
              <RelayButton variant="ghost" onClick={() => go("received")}>View received</RelayButton>
            </div>
            <hr className="relay-divider" />
            <RelaySectionHead level={2} title="Recent activity" />
            {docs.length === 0 ? (
              <RelayEmptyState title="No Relay documents yet">
                <p>Nothing sealed on this device. Send your first document and it will appear here.</p>
              </RelayEmptyState>
            ) : (
              <RelayCard flat>
                <div className="relay-list">
                  {docs.slice(0, 8).map((d) => (
                    <div key={d.docId} className="relay-list__row">
                      <div className="relay-list__main">
                        <div className="relay-list__title">{d.fileName}</div>
                        <div className="relay-list__meta">{documentStatus(d)} · {d.createdAt.slice(0, 10)} · commitment <code className="relay-mono">{d.commitment.slice(0, 18)}…</code></div>
                      </div>
                      {d.onChain.txHash && (
                        <a href={explorerTxUrl(d.onChain.txHash)} target="_blank" rel="noreferrer">tx</a>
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
            <RelaySectionHead kicker="Send" title="Seal & send" lede="Encrypt locally, store ciphertext only. A recipient is never trusted from a typed address — only from a verified card." />
            <div className="relay-grid relay-grid--2">
              <RelayCard title="Send a document">
                <div className="relay-stack">
                  <RelayField label="Recipient">
                    <select className="relay-input" value={sendRecipientId} onChange={(e) => setSendRecipientId(e.target.value)}>
                      <option value="">Choose a verified recipient…</option>
                      {recipients.map((r) => (
                        <option key={r.id} value={r.id}>{r.displayName} — {r.status} ({shortAddr(r.address)})</option>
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
                      {busy === "send" ? "Sealing…" : "Encrypt locally & store ciphertext"}
                    </RelayButton>
                  </div>
                  {!wallet && <p className="relay-fine">Connect or create a wallet first.</p>}
                </div>
                {lastSent && (
                  <p className="relay-copy relay-mt-4">
                    Sent: {lastSent.fileName} · doc id <code className="relay-mono">{lastSent.docId}</code><br />
                    Commitment: <code className="relay-mono">{lastSent.commitment}</code>
                  </p>
                )}
              </RelayCard>
              <RelayCard title="Recipients" kicker="Verify first">
                <p className="relay-copy">
                  Import a QoreSeal recipient card (JSON) from the recipient, then verify it against the Diana registry.
                  A recipient is never verified just because an address was typed in.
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
                        <div className="relay-list__title">{r.displayName} · {shortAddr(r.address)}</div>
                        <div className="relay-list__meta">{r.statusDetail}</div>
                      </div>
                      <RelayBadge tone={recipientTone(r.status)}>{r.status}</RelayBadge>
                      <div className="relay-list__actions">
                        <RelayButton variant="ghost" disabled={busy !== "" || !r.card} onClick={() => void verifyRecipient(r.id)}>
                          Verify against chain registry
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
              kicker="Received"
              title="Received documents"
              lede="Only documents addressed to your connected identity are listed. Retrieval verifies the commitment before decryption; a mismatch refuses to show the file."
            />
            {receivedDocs.length === 0 ? (
              <RelayEmptyState title="Nothing received yet">
                <p>Documents sealed for you will appear here once someone sends them to your address.</p>
              </RelayEmptyState>
            ) : (
              <RelayCard flat>
                <div className="relay-list">
                  {receivedDocs.map((d) => (
                    <div key={d.docId} className="relay-list__row">
                      <div className="relay-list__main">
                        <div className="relay-list__title">{d.fileName}</div>
                        <div className="relay-list__meta">from {shortAddr(d.senderAddress)} · {d.createdAt.slice(0, 10)} · {documentStatus(d)}</div>
                      </div>
                      <div className="relay-list__actions">
                        <RelayButton disabled={busy !== ""} onClick={() => void receiveDocument(d)}>
                          {busy === `receive-${d.docId}` ? "Verifying…" : "Verify & decrypt"}
                        </RelayButton>
                        <RelayButton variant="ghost" disabled={busy !== "" || d.revoked}
                          onClick={() => void run(`revoke-${d.docId}`, async () => {
                            await revokeRelayDocument({ doc: d, storage, senderAddress: wallet?.address ?? "" });
                            await refreshDocs();
                            setNotice("Document revoked.");
                          })}>
                          Revoke
                        </RelayButton>
                      </div>
                      {receiveResult && (
                        <a href={receiveResult.url} download={receiveResult.name}>
                          Download decrypted file ({receiveResult.name})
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
            <RelayCard title="Verify a document" kicker="Commitment check" featured>
              <p className="relay-copy">
                Enter a document id. Relay recomputes the SHA-256 commitment of the stored ciphertext and compares it
                with the recorded commitment. It only shows VERIFIED when the comparison succeeds.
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
                Registry contract: {RELAY_REGISTRY_ADDRESS ? RELAY_REGISTRY_ADDRESS : "not deployed yet"} ·
                Explorer: <a href={QORECHAIN_EXPLORER_URL} target="_blank" rel="noreferrer">{QORECHAIN_EXPLORER_URL}</a>
              </p>
            </RelayCard>
          </div>
        )}

        {section === "security" && (
          <div className="relay-section">
            <RelaySectionHead kicker="Security" title="Wallet & network" />
            <div className="relay-grid relay-grid--2">
              <RelayCard title="Wallet & signing capability">
                {wallet ? (
                  <div className="relay-stack">
                    <p className="relay-copy">{wallet.label} — {shortAddr(wallet.address)}</p>
                    <p className="relay-copy">{wallet.readiness}</p>
                    <p className="relay-copy">Can submit EVM tx: {wallet.capabilities.canSubmitEvmTx ? "yes" : "no"}</p>
                    <p className="relay-copy">Can submit native tx: {wallet.capabilities.canSubmitNativeTx ? "yes" : "no"}</p>
                    <p className="relay-copy">Can decrypt Relay documents: {wallet.capabilities.canDecryptRelayDocuments ? "yes" : "no"}</p>
                  </div>
                ) : (
                  <p className="relay-copy">No wallet connected.</p>
                )}
                <div className="relay-actions relay-mt-4">
                  <RelayButton variant="ghost" onClick={() => { lockRelayLocalWallet(); setWallet(null); setNotice("Relay local wallet locked."); }}>
                    Lock local wallet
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
                  <p className="relay-copy">Diana EVM RPC: {chain?.ok ? `live, chain 9800, block ${chain.blockNumber ?? "?"}` : `unreachable (${chain?.error ?? "unknown"})`}</p>
                  <p className="relay-copy">QoreX installed: {qorex?.installed ? "yes" : "no"}</p>
                  <p className="relay-copy">Registry contract: {RELAY_REGISTRY_ADDRESS || "not deployed"}</p>
                  <p className="relay-copy">Storage: IndexedDB on this device (ciphertext only){/* Supabase when configured */}</p>
                </div>
                <div className="relay-mt-4">
                  <RelayButton variant="ghost" onClick={() => void run("recheck", async () => {
                    setChain(await checkDianaChain());
                    setQorex(await probeQorexStatus());
                    setNotice("Status re-checked.");
                  })}>
                    Re-check status
                  </RelayButton>
                </div>
              </RelayCard>
            </div>
          </div>
        )}

        {section === "history" && (
          <div className="relay-section">
            <RelaySectionHead
              kicker="History"
              title="Transaction history"
              lede="Only real QoreChain transactions are listed. Phase 0 has submitted none — QoreX 0.3.x cannot submit EVM transactions from a website — so this list is empty until a real registration happens."
            />
            {docs.filter((d) => d.onChain.txHash).length === 0 ? (
              <RelayEmptyState title="No on-chain Relay transactions yet">
                <p>When a real registration is submitted, its transaction will be listed here.</p>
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
        <p className="relay-footer">VAULTORA RELAY · QORECHAIN DIANA TESTNET · CHAIN 9800 · CIPHERTEXT ONLY</p>
      </footer>
    </div>
  );
}
