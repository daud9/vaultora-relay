/**
 * Alice-to-Bob flow (end to end, in code — no fake chain step).
 *
 * 1. Alice selects a file + a verified recipient.
 * 2. The file is sealed locally with QoreSeal (hybrid ML-KEM-1024+X25519,
 *    AAD binds doc id + recipient fingerprint).
 * 3. Only the ciphertext envelope is uploaded to storage.
 * 4. A metadata record is stored with the SHA-256 commitment. On-chain
 *    registration is recorded honestly: `not-attempted` while the
 *    registry is undeployed, `pending-wallet-support` while no wallet
 *    has been observed to submit an EVM transaction. No RelayRegistry
 *    transaction is attempted or faked here — registration happens
 *    through the QoreX path in `qorex.ts` once a wallet proves it can
 *    submit (see docs/RELAY_PHASE0.md), and the record is updated with
 *    the real tx hash only after a receipt is verified.
 * 5. Bob retrieves the envelope, verifies the commitment against the
 *    stored bytes, then decrypts locally. Any mismatch refuses to show
 *    the file.
 */
import { envelopeCommitment, RELAY_REGISTRY_ADDRESS } from "./qorechain";
import {
  openDocumentEnvelope,
  sealDocumentForRecipient,
} from "./qoreseal";
import type { SealKeyPair } from "./qoreseal";
import type { RelayRecipient, RecipientStatus } from "./recipients";
import type { RelayDocumentMetadata, RelayStorage } from "./storage";

/** Recipient states a document may be sealed for. Anything else (an
 * `imported` card that was never verified, or `unverified`) must not
 * receive a document: a typed address alone is never proof of
 * ownership of the encryption key. */
export const VERIFIED_RECIPIENT_STATUSES: readonly RecipientStatus[] = [
  "signature-verified",
  "on-chain-registered",
];

export function isVerifiedRelayRecipient(status: RecipientStatus): boolean {
  return (VERIFIED_RECIPIENT_STATUSES as readonly string[]).includes(status);
}

/** Expiry is 1–365 whole days (the contract's own bound). Returns
 * undefined for "no expiry". Throws on anything else — including
 * non-numeric, fractional, zero, negative, or out-of-range input —
 * so a bad value can never produce a NaN expiry date downstream. */
export function parseExpiryDays(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error("Expiry must be a whole number of days between 1 and 365.");
  }
  const days = Number(trimmed);
  if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
    throw new Error("Expiry must be a whole number of days between 1 and 365.");
  }
  return days;
}

/** Validate an absolute expiry timestamp the same way: in the future,
 * no more than 365 days out. */
export function validateExpiresAtMs(expiresAtMs: number | undefined, nowMs: number): void {
  if (expiresAtMs === undefined) return;
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new Error("Expiry must be in the future.");
  }
  if (expiresAtMs > nowMs + 365 * 24 * 60 * 60 * 1000) {
    throw new Error("Expiry must be no more than 365 days out.");
  }
}

export interface SendDocumentArgs {
  file: { name: string; type: string; bytes: Uint8Array };
  senderAddress: string;
  recipient: RelayRecipient;
  storage: RelayStorage;
  expiresAtMs?: number;
  nowMs?: number;
}

export interface SendDocumentResult {
  doc: RelayDocumentMetadata;
  envelopeBytes: number;
}

export async function sendRelayDocument(args: SendDocumentArgs): Promise<SendDocumentResult> {
  if (!isVerifiedRelayRecipient(args.recipient.status)) {
    throw new Error(
      args.recipient.status === "imported"
        ? "This recipient was imported but never verified. Verify their card against the chain registry first."
        : "This recipient is Unverified. Verify their card against the chain registry first.",
    );
  }
  if (!args.recipient.recipient.mlkemPublicKey?.length) {
    throw new Error("This recipient has no usable public encryption key. Verify their recipient card first.");
  }
  const nowMs = args.nowMs ?? Date.now();
  validateExpiresAtMs(args.expiresAtMs, nowMs);
  const docId = globalThis.crypto.randomUUID
    ? globalThis.crypto.randomUUID()
    : `relay-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  const envelope = sealDocumentForRecipient({
    docId,
    recipient: args.recipient.recipient,
    recipientFingerprint: args.recipient.fingerprint,
    plaintext: args.file.bytes,
  });
  const commitment = await envelopeCommitment(envelope);
  const now = new Date(nowMs).toISOString();
  const doc: RelayDocumentMetadata = {
    docId,
    fileName: args.file.name,
    fileType: args.file.type || "application/octet-stream",
    fileSize: args.file.bytes.length,
    senderAddress: args.senderAddress,
    recipientAddress: args.recipient.address,
    recipientFingerprint: args.recipient.fingerprint,
    commitment,
    storageRef: docId,
    storageProvider: args.storage.provider,
    createdAt: now,
    expiresAt: args.expiresAtMs ? new Date(args.expiresAtMs).toISOString() : null,
    revoked: false,
    revokedAt: null,
    onChain: {
      status: RELAY_REGISTRY_ADDRESS ? "pending-wallet-support" : "not-attempted",
      registryAddress: RELAY_REGISTRY_ADDRESS || null,
      txHash: null,
      note: RELAY_REGISTRY_ADDRESS
        ? "RelayRegistry is deployed, but registration needs a QoreX wallet observed to submit an EVM transaction. No transaction was attempted or faked."
        : "RelayRegistry is not deployed yet. No transaction was attempted or faked.",
    },
    events: [
      { at: now, type: "document.sealed", detail: "Sealed locally with QoreSeal (hybrid ML-KEM-1024+X25519)." },
      { at: now, type: "document.stored", detail: `Ciphertext only stored via ${args.storage.provider}.` },
    ],
  };
  await args.storage.putEnvelope(doc, envelope);
  return { doc, envelopeBytes: envelope.length };
}

export interface ReceiveDocumentArgs {
  doc: RelayDocumentMetadata;
  storage: RelayStorage;
  keys: SealKeyPair;
  nowMs?: number;
}

export interface ReceiveDocumentResult {
  fileName: string;
  fileType: string;
  bytes: Uint8Array;
}

/**
 * Bob's side: fetch the envelope, verify the commitment against the stored
 * bytes FIRST, check revocation/expiry, then decrypt locally. Any failure
 * throws before the file is shown.
 */
export async function receiveRelayDocument(args: ReceiveDocumentArgs): Promise<ReceiveDocumentResult> {
  const { doc } = args;
  if (doc.revoked) throw new Error("This document was revoked by the sender.");
  if (doc.expiresAt && (args.nowMs ?? Date.now()) > Date.parse(doc.expiresAt)) {
    throw new Error("This document has expired.");
  }
  const envelope = await args.storage.getEnvelope(doc.docId);
  if (!envelope) throw new Error("The encrypted envelope could not be retrieved from storage.");
  const commitment = await envelopeCommitment(envelope);
  if (commitment !== doc.commitment) {
    throw new Error("Commitment mismatch: the stored ciphertext does not match the recorded commitment. The file may have been tampered with.");
  }
  const bytes = openDocumentEnvelope({
    docId: doc.docId,
    recipientFingerprint: doc.recipientFingerprint,
    envelope,
    keys: args.keys,
    expiresAtMs: doc.expiresAt ? Date.parse(doc.expiresAt) : undefined,
    nowMs: args.nowMs,
  });
  return { fileName: doc.fileName, fileType: doc.fileType, bytes };
}

/** Sender-only revocation. Updates the metadata record (and, once on-chain, the contract). */
export async function revokeRelayDocument(args: {
  doc: RelayDocumentMetadata;
  storage: RelayStorage;
  senderAddress: string;
  nowMs?: number;
}): Promise<RelayDocumentMetadata> {
  if (args.doc.senderAddress.toLowerCase() !== args.senderAddress.toLowerCase()) {
    throw new Error("Only the sender can revoke this document.");
  }
  if (args.doc.revoked) return args.doc;
  const now = new Date(args.nowMs ?? Date.now()).toISOString();
  const updated: RelayDocumentMetadata = {
    ...args.doc,
    revoked: true,
    revokedAt: now,
    events: [...args.doc.events, { at: now, type: "document.revoked", detail: "Revoked by the sender (metadata record). On-chain revocation follows once the registry is deployed and the wallet can submit." }],
  };
  await args.storage.updateDocument(updated);
  return updated;
}

export function documentStatus(doc: RelayDocumentMetadata, nowMs: number = Date.now()): "active" | "revoked" | "expired" {
  if (doc.revoked) return "revoked";
  if (doc.expiresAt && nowMs > Date.parse(doc.expiresAt)) return "expired";
  return "active";
}
