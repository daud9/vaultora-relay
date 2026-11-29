/**
 * QoreSeal wrapper — @qorechain/qoreseal@0.1.0 (verified dist/index.d.ts).
 *
 * Construction (package-verified): ML-KEM-1024 + X25519, SHA3-256 combiner,
 * HKDF-SHA-256, AES-256-GCM. Default mode `hybrid`.
 *
 * AAD binds the envelope to its document: `vaultora-relay-v1|<docId>|<recipient fingerprint>`.
 * The envelope itself carries no expiry — expiry lives in the document
 * metadata record and is enforced by the app/contract before decryption.
 *
 * Phase 0 plaintext cap: 10 MiB (envelope is ~56 + 1664 bytes per recipient
 * + plaintext; larger files are rejected rather than silently chunked).
 */
import {
  ENVELOPE_VERSION,
  MAX_RECIPIENTS,
  envelopeFromText,
  envelopeSize,
  envelopeToText,
  generateSealKeys,
  deriveSealKeys,
  open,
  parseEnvelope,
  recipientOf,
  seal,
  sealKeysFromSeed,
  validateMlkemPublicKey,
  validateX25519PublicKey,
  isQoreSealError,
} from "@qorechain/qoreseal";
import type { SealKeyPair, SealRecipient } from "@qorechain/qoreseal";
import { QORECHAIN_NATIVE_CHAIN_ID } from "./qorechain";

export const RELAY_SEAL_PURPOSE = "vaultora-relay-document";
export const RELAY_CHAIN_ID = QORECHAIN_NATIVE_CHAIN_ID;
export const MAX_RELAY_PLAINTEXT_BYTES = 10 * 1024 * 1024;
export const MAX_RELAY_RECIPIENTS = 1; // Phase 0: one recipient per document.

export type { SealKeyPair, SealRecipient };
export { ENVELOPE_VERSION, MAX_RECIPIENTS, isQoreSealError };

export function relayAad(docId: string, recipientFingerprint: string): Uint8Array {
  return new TextEncoder().encode(
    `vaultora-relay-v1|${docId}|${recipientFingerprint}`,
  );
}

/** Fingerprint of a recipient's public keys (SHA-256 hex, first 32 chars shown in UI). */
export async function recipientFingerprint(recipient: SealRecipient): Promise<string> {
  const parts = [recipient.mlkemPublicKey];
  if (recipient.x25519PublicKey) parts.push(recipient.x25519PublicKey);
  const total = parts.reduce((n, p) => n + p.length, 0);
  const joined = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    joined.set(p, off);
    off += p.length;
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", joined as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function newSealKeys(): SealKeyPair {
  return generateSealKeys();
}
export function sealKeysFromMnemonic(mnemonic: string, index = 0): SealKeyPair {
  return deriveSealKeys({ mnemonic, index });
}
export function sealKeysFromSeedBytes(seed: Uint8Array): SealKeyPair {
  if (seed.length !== 32) throw new Error("Seal seed must be 32 bytes.");
  return sealKeysFromSeed(seed);
}
export function publicRecipientOf(keys: SealKeyPair): SealRecipient {
  return recipientOf(keys);
}
export function validateRecipientKeys(recipient: SealRecipient): void {
  validateMlkemPublicKey(recipient.mlkemPublicKey);
  if (recipient.x25519PublicKey) validateX25519PublicKey(recipient.x25519PublicKey);
}

export interface SealDocumentArgs {
  docId: string;
  recipient: SealRecipient;
  recipientFingerprint: string;
  plaintext: Uint8Array;
}

/** Seal a document for exactly one recipient. Throws on oversize input. */
export function sealDocumentForRecipient(args: SealDocumentArgs): Uint8Array {
  if (args.plaintext.length > MAX_RELAY_PLAINTEXT_BYTES) {
    throw new Error(
      `Document is ${args.plaintext.length} bytes; Relay Phase 0 caps a document at ${MAX_RELAY_PLAINTEXT_BYTES} bytes.`,
    );
  }
  validateRecipientKeys(args.recipient);
  return seal({
    chainId: RELAY_CHAIN_ID,
    purpose: RELAY_SEAL_PURPOSE,
    recipients: [args.recipient],
    plaintext: args.plaintext,
    aad: relayAad(args.docId, args.recipientFingerprint),
  });
}

export interface OpenDocumentArgs {
  docId: string;
  recipientFingerprint: string;
  envelope: Uint8Array;
  keys: SealKeyPair;
  /** Unix ms; when set, envelopes past it are refused before decryption. */
  expiresAtMs?: number;
  nowMs?: number;
}

/**
 * Open (decrypt) an envelope. Rejects tampered ciphertext, wrong recipient,
 * wrong AAD, malformed envelopes and expired documents. QoreSeal throws
 * QoreSealError (NOT_A_RECIPIENT / DECRYPTION_FAILED / MALFORMED_ENVELOPE);
 * those are rethrown unchanged so callers can distinguish them.
 */
export function openDocumentEnvelope(args: OpenDocumentArgs): Uint8Array {
  if (args.expiresAtMs !== undefined) {
    const now = args.nowMs ?? Date.now();
    if (now > args.expiresAtMs) {
      throw new Error("This document has expired and can no longer be opened.");
    }
  }
  // Structural validation first: parseEnvelope throws MALFORMED_ENVELOPE.
  const parsed = parseEnvelope(args.envelope);
  if (parsed.version !== ENVELOPE_VERSION) {
    throw new Error(`Unsupported envelope version ${parsed.version}.`);
  }
  if (parsed.entries.length !== 1) {
    throw new Error(`Expected a single-recipient envelope, found ${parsed.entries.length} entries.`);
  }
  return open({
    chainId: RELAY_CHAIN_ID,
    purpose: RELAY_SEAL_PURPOSE,
    envelope: args.envelope,
    keys: args.keys,
    aad: relayAad(args.docId, args.recipientFingerprint),
  });
}

export function expectedEnvelopeSize(plaintextLength: number, recipients = 1): number {
  return envelopeSize({ recipients, plaintextLength });
}

export function envelopeToShareText(envelope: Uint8Array): string {
  return envelopeToText(envelope);
}
export function envelopeFromShareText(text: string): Uint8Array {
  return envelopeFromText(text);
}

/** Parse-only inspection (no decryption): version, mode, entry count, size. */
export function inspectEnvelope(envelope: Uint8Array): {
  version: number;
  mode: string;
  anonymous: boolean;
  entries: number;
  ciphertextBytes: number;
} {
  const parsed = parseEnvelope(envelope);
  return {
    version: parsed.version,
    mode: parsed.mode,
    anonymous: parsed.anonymous,
    entries: parsed.entries.length,
    ciphertextBytes: parsed.ciphertext.length,
  };
}
