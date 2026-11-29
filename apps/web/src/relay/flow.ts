/**
 * Alice-to-Bob flow (end to end, in code — no fake chain step).
 *
 * 1. Alice selects a file + a verified recipient.
 * 2. The file is sealed locally with QoreSeal (hybrid ML-KEM-1024+X25519,
 *    AAD binds doc id + recipient fingerprint).
 * 3. Only the ciphertext envelope is uploaded to storage.
 * 4. A metadata record is stored with the SHA-256 commitment. On-chain
 *    registration is recorded honestly as `pending-wallet-support`: QoreX
 *    0.3.x cannot submit an EVM transaction from a website, so no
 *    RelayRegistry transaction is attempted or faked. When QoreX ships
 *    eth_sendTransaction support (or the owner registers manually with
 *    `cast send`, see docs/RELAY_PHASE0.md), the record is updated with
 *    the real tx hash.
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
import type { RelayRecipient } from "./recipients";
import type { RelayDocumentMetadata, RelayStorage } from "./storage";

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
  if (!args.recipient.recipient.mlkemPublicKey?.length) {
    throw new Error("This recipient has no usable public encryption key. Verify their recipient card first.");
  }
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
  const now = new Date(args.nowMs ?? Date.now()).toISOString();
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
        ? "RelayRegistry is deployed, but QoreX 0.3.x cannot submit an EVM transaction from a website, so registration is pending wallet support. Register manually with `cast send` (see docs/RELAY_PHASE0.md)."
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
