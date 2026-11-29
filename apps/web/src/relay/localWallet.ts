/**
 * Relay local wallet (Passkey Path A fallback) — READ THE LIMITS FIRST.
 *
 * There is no passkey-native QoreChain signer anywhere: WebAuthn does not
 * produce ML-DSA-87 signatures and no QoreChain hybrid signer can be
 * derived from a passkey. This module implements the safest functional
 * fallback, labelled honestly in the UI as
 * "Relay local wallet — not a QoreChain hybrid signer; QoreChain
 * transactions require QoreX":
 *
 * 1. A QoreChain EVM key is generated locally with
 *    `@qorechain/wallet-adapter` `generateQoreWallet` (secp256k1 + a
 *    locally-generated ML-DSA-87 PQC keypair) plus QoreSeal seal keys.
 * 2. The key material is NEVER stored in plaintext — not in localStorage,
 *    sessionStorage, IndexedDB, logs or analytics. It is wrapped with
 *    AES-256-GCM under a wrapping key derived either from a WebAuthn PRF
 *    output (preferred, when the authenticator supports PRF) or from a
 *    user passphrase via PBKDF2-SHA-256 (250,000 iterations). Only the
 *    wrapped blob lives in IndexedDB (`vaultora-relay` / `local-wallet`).
 * 3. Unlocking requires the same passkey ceremony (PRF) or the passphrase.
 *    There is no recovery without one of those two — email alone never
 *    recovers a wallet, and no recovery code is emailed.
 *
 * Security notes: the wrapped blob is only as strong as the wrapping key.
 * A passphrase wrapping key depends on passphrase entropy; PRF depends on
 * the authenticator actually returning a PRF output (not all do — when it
 * does not, we fall back to the passphrase path and say so). Browser
 * memory / GC limits mean in-memory key material cannot be provably
 * zeroized; we overwrite buffers we control on lock.
 */
import { generateQoreWallet } from "@qorechain/wallet-adapter";
import type { QoreWallet } from "@qorechain/wallet-adapter";
import { generateSealKeys } from "@qorechain/qoreseal";
import {
  deleteLocalWalletBlob,
  getLocalWalletBlob,
  putLocalWalletBlob,
} from "./storage";

export const RELAY_LOCAL_WALLET_STORE_KEY = "relay-local-wallet-v1";
const PBKDF2_ITERATIONS = 250_000;

export interface RelayLocalWalletPublic {
  evmAddress: string;
  qorAddress: string;
  svmAddress: string;
  wrapping: "prf" | "passphrase";
  createdAt: string;
}

/** In-memory only. Never persisted, never logged, zeroized on lock. */
export interface RelayLocalWalletMaterial {
  evmAddress: string;
  qorAddress: string;
  svmAddress: string;
  mnemonic: string | null;
  privateKeyHex: string;
  pqcSecretKeyBase64: string;
  sealSeedBase64: string;
}

interface WrappedBlobV1 {
  v: 1;
  method: "prf" | "passphrase";
  saltB64: string;
  ivB64: string;
  dataB64: string;
  credentialIdB64?: string;
  publicInfo: RelayLocalWalletPublic;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

async function importWrappingKey(raw: Uint8Array): Promise<CryptoKey> {
  const hashed = await globalThis.crypto.subtle.digest("SHA-256", raw as BufferSource);
  return globalThis.crypto.subtle.importKey("raw", hashed, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

async function derivePassphraseKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await globalThis.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    { name: "PBKDF2" },
    false,
    ["deriveKey"],
  );
  return globalThis.crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function materialToJson(m: RelayLocalWalletMaterial): string {
  return JSON.stringify({
    evmAddress: m.evmAddress,
    qorAddress: m.qorAddress,
    svmAddress: m.svmAddress,
    mnemonic: m.mnemonic,
    privateKeyHex: m.privateKeyHex,
    pqcSecretKeyBase64: m.pqcSecretKeyBase64,
    sealSeedBase64: m.sealSeedBase64,
  });
}
function materialFromJson(json: string): RelayLocalWalletMaterial {
  const p = JSON.parse(json) as RelayLocalWalletMaterial;
  if (!p.privateKeyHex || !p.sealSeedBase64) throw new Error("Wrapped wallet material is incomplete.");
  return p;
}

export async function wrapMaterial(
  material: RelayLocalWalletMaterial,
  wrappingKey: CryptoKey,
  method: "prf" | "passphrase",
  salt: Uint8Array,
  credentialIdB64?: string,
): Promise<{ blob: Uint8Array; publicInfo: RelayLocalWalletPublic }> {
  const iv = randomBytes(12);
  const data = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    wrappingKey,
    new TextEncoder().encode(materialToJson(material)),
  );
  const publicInfo: RelayLocalWalletPublic = {
    evmAddress: material.evmAddress,
    qorAddress: material.qorAddress,
    svmAddress: material.svmAddress,
    wrapping: method,
    createdAt: new Date().toISOString(),
  };
  const wrapped: WrappedBlobV1 = {
    v: 1,
    method,
    saltB64: b64(salt),
    ivB64: b64(iv),
    dataB64: b64(new Uint8Array(data)),
    credentialIdB64,
    publicInfo,
  };
  return { blob: new TextEncoder().encode(JSON.stringify(wrapped)), publicInfo };
}

export async function unwrapMaterial(
  blob: Uint8Array,
  wrappingKey: CryptoKey,
): Promise<RelayLocalWalletMaterial> {
  const wrapped = JSON.parse(new TextDecoder().decode(blob)) as WrappedBlobV1;
  if (wrapped.v !== 1) throw new Error("Unsupported wrapped wallet version.");
  const plain = await globalThis.crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(wrapped.ivB64) as BufferSource },
    wrappingKey,
    unb64(wrapped.dataB64) as BufferSource,
  );
  return materialFromJson(new TextDecoder().decode(plain));
}

export function readWrappedBlobInfo(blob: Uint8Array): RelayLocalWalletPublic | null {
  try {
    const wrapped = JSON.parse(new TextDecoder().decode(blob)) as WrappedBlobV1;
    return wrapped.v === 1 ? wrapped.publicInfo : null;
  } catch {
    return null;
  }
}

/** In-memory unlocked material. Null when locked / never created. */
let unlockedMaterial: RelayLocalWalletMaterial | null = null;

export function getUnlockedRelayLocalWallet(): RelayLocalWalletMaterial | null {
  return unlockedMaterial;
}

export function lockRelayLocalWallet(): void {
  if (unlockedMaterial) {
    // Best-effort zeroization of the strings we control (JS strings are
    // immutable; the copies in the wrapped blob remain encrypted at rest).
    unlockedMaterial.privateKeyHex = "";
    unlockedMaterial.pqcSecretKeyBase64 = "";
    unlockedMaterial.sealSeedBase64 = "";
    unlockedMaterial.mnemonic = null;
  }
  unlockedMaterial = null;
}

export async function hasStoredRelayLocalWallet(): Promise<boolean> {
  return (await getLocalWalletBlob(RELAY_LOCAL_WALLET_STORE_KEY)) !== null;
}

export async function getStoredRelayLocalWalletInfo(): Promise<RelayLocalWalletPublic | null> {
  const blob = await getLocalWalletBlob(RELAY_LOCAL_WALLET_STORE_KEY);
  return blob ? readWrappedBlobInfo(blob) : null;
}

interface PrfResult {
  output: Uint8Array;
  credentialIdB64: string;
}

function prfExtensionResults(cred: Credential | null): Uint8Array | null {
  if (!cred || typeof (cred as PublicKeyCredential).getClientExtensionResults !== "function") {
    return null;
  }
  const results = (cred as PublicKeyCredential).getClientExtensionResults() as {
    prf?: { results?: { first?: ArrayBuffer } };
  };
  const first = results?.prf?.results?.first;
  return first ? new Uint8Array(first) : null;
}

/** Create a Relay passkey (PRF-capable request) and return its PRF output. */
async function createPrfPasskey(salt: Uint8Array): Promise<PrfResult> {
  if (!window.PublicKeyCredential || !navigator.credentials?.create) {
    throw new Error("This browser does not support passkeys.");
  }
  const challenge = randomBytes(32);
  const userId = randomBytes(32);
  const cred = await navigator.credentials.create({
    publicKey: {
      rp: { name: "VAULTORA Relay", id: window.location.hostname },
      user: { id: userId as BufferSource, name: "relay-user", displayName: "VAULTORA Relay" },
      challenge: challenge as BufferSource,
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: { userVerification: "required", residentKey: "required" },
      timeout: 120_000,
      attestation: "none",
      extensions: { prf: { eval: { first: salt as BufferSource } } } as never,
    },
  });
  const output = prfExtensionResults(cred);
  if (!output) {
    throw new Error(
      "The authenticator did not return a PRF output for this passkey, so PRF wrapping is unavailable here. Use the passphrase option instead.",
    );
  }
  if (!cred?.id) throw new Error("Passkey creation did not return a credential id.");
  return { output, credentialIdB64: cred.id };
}

/** Re-run the PRF ceremony for the stored Relay credential. */
async function getPrfOutput(salt: Uint8Array, credentialIdB64: string): Promise<Uint8Array> {
  // credentialIdB64 is the base64url credential id returned at creation.
  const base64 = credentialIdB64.replace(/-/g, "+").replace(/_/g, "/");
  const credIdBytes = unb64(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="));
  const cred = await navigator.credentials.get({
    publicKey: {
      challenge: randomBytes(32) as BufferSource,
      allowCredentials: [{ type: "public-key", id: credIdBytes as BufferSource }],
      userVerification: "required",
      timeout: 120_000,
      extensions: { prf: { eval: { first: salt as BufferSource } } } as never,
    },
  });
  const output = prfExtensionResults(cred);
  if (!output) throw new Error("The authenticator did not return a PRF output. Try the passphrase instead.");
  return output;
}

function materialFromQoreWallet(wallet: QoreWallet): RelayLocalWalletMaterial {
  const sealKeys = generateSealKeys();
  return {
    evmAddress: wallet.evm,
    qorAddress: wallet.cosmos,
    svmAddress: wallet.svm,
    mnemonic: wallet.mnemonic,
    privateKeyHex: wallet.privateKey,
    pqcSecretKeyBase64: b64(wallet.pqc.secretKey),
    sealSeedBase64: b64(sealKeys.seed),
  };
}

export interface CreateRelayLocalWalletArgs {
  /** "prf" tries a WebAuthn PRF passkey first; "passphrase" uses a passphrase. */
  method: "prf" | "passphrase";
  passphrase?: string;
}

/**
 * Generate a Relay local wallet and store it wrapped. The plaintext key
 * material exists only in memory during this call and is locked afterwards
 * (kept unlocked in memory for the current session via `unlockedMaterial`).
 */
export async function createRelayLocalWallet(
  args: CreateRelayLocalWalletArgs,
): Promise<RelayLocalWalletPublic> {
  if (await hasStoredRelayLocalWallet()) {
    throw new Error("A Relay local wallet already exists on this device. Unlock it instead of creating another.");
  }
  const wallet = await generateQoreWallet();
  const material = materialFromQoreWallet(wallet);
  const salt = randomBytes(32);
  let wrappingKey: CryptoKey;
  let credentialIdB64: string | undefined;
  if (args.method === "prf") {
    const prf = await createPrfPasskey(salt);
    wrappingKey = await importWrappingKey(prf.output);
    credentialIdB64 = prf.credentialIdB64;
  } else {
    if (!args.passphrase || args.passphrase.length < 12) {
      throw new Error("A passphrase of at least 12 characters is required to wrap the Relay local wallet.");
    }
    wrappingKey = await derivePassphraseKey(args.passphrase, salt);
  }
  const { blob, publicInfo } = await wrapMaterial(material, wrappingKey, args.method, salt, credentialIdB64);
  await putLocalWalletBlob(RELAY_LOCAL_WALLET_STORE_KEY, blob);
  unlockedMaterial = material;
  return publicInfo;
}

export interface UnlockRelayLocalWalletArgs {
  method: "prf" | "passphrase";
  passphrase?: string;
}

/** Unlock the stored Relay local wallet into memory for this session. */
export async function unlockRelayLocalWallet(
  args: UnlockRelayLocalWalletArgs,
): Promise<RelayLocalWalletPublic> {
  const blob = await getLocalWalletBlob(RELAY_LOCAL_WALLET_STORE_KEY);
  if (!blob) throw new Error("No Relay local wallet is stored on this device.");
  const wrapped = JSON.parse(new TextDecoder().decode(blob)) as WrappedBlobV1;
  if (wrapped.method !== args.method) {
    throw new Error(`This wallet was wrapped with ${wrapped.method}, not ${args.method}.`);
  }
  const salt = unb64(wrapped.saltB64);
  let wrappingKey: CryptoKey;
  if (args.method === "prf") {
    if (!wrapped.credentialIdB64) throw new Error("No PRF credential is recorded for this wallet.");
    const output = await getPrfOutput(salt, wrapped.credentialIdB64);
    wrappingKey = await importWrappingKey(output);
  } else {
    if (!args.passphrase) throw new Error("Enter the passphrase to unlock the Relay local wallet.");
    wrappingKey = await derivePassphraseKey(args.passphrase, salt);
  }
  try {
    unlockedMaterial = await unwrapMaterial(blob, wrappingKey);
  } catch {
    throw new Error("Unlock failed: wrong passphrase, or the wrong passkey was used.");
  }
  return wrapped.publicInfo;
}

/** Delete the stored wrapped wallet (irreversible without a backup). */
export async function deleteRelayLocalWallet(): Promise<void> {
  lockRelayLocalWallet();
  await deleteLocalWalletBlob(RELAY_LOCAL_WALLET_STORE_KEY);
}
