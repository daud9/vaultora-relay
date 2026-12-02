/**
 * Encrypted storage for Relay — ciphertext only, always.
 *
 * Phase 0 default adapter: IndexedDB on the user's own device
 * (`vaultora-relay` DB, `envelopes` + `documents` + `recipients` stores).
 * Nothing but sealed envelopes is ever written: the stored bytes are the
 * QoreSeal envelope, and the metadata record holds only the doc id,
 * sender/recipient addresses, the SHA-256 commitment, the storage ref,
 * expiry and lifecycle state — never plaintext, never a private key.
 *
 * Supabase adapter: reuses the app's existing `vaultora-ciphertext` bucket
 * (see src/lib/supabaseVault.ts) for envelope bytes, under
 * `<owner auth.uid()>/<docId>.envelope`, with the same ciphertext-only
 * rule. The path is owner-prefixed because the vault migration's
 * storage.objects policies require the first path segment to equal the
 * caller's auth.uid(); a `relay/` prefix would be denied on upload.
 * `createRelayStorage()` returns this adapter when Supabase is
 * configured (VITE_SUPABASE_URL + VITE_SUPABASE_PUBLISHABLE_KEY) and the
 * IndexedDB adapter otherwise. The caller must be signed in to the
 * cloud account for cloud operations (the app shell's cloud sign-in
 * shares the session with Relay); a cloud call without a session fails
 * with a clear error instead of writing anywhere. Metadata still lives
 * in local IndexedDB in Phase 1 — the relay_documents table migration
 * (supabase/migrations/20261129_relay_phase0.sql, still draft) is what
 * a later cross-device metadata sync will read; envelope bytes are the
 * only thing in the cloud today.
 */
import { createRelayEnvelopeClient, getRelayCloudUserId, isSupabaseConfigured } from "../lib/supabaseVault";
import type { RelayEnvelopeClient } from "../lib/supabaseVault";

/** Backwards-compatible name for the envelope client the adapter takes. */
export type { RelayEnvelopeClient as SupabaseEnvelopeClient } from "../lib/supabaseVault";

export interface RelayDocumentMetadata {
  docId: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  senderAddress: string;
  recipientAddress: string;
  recipientFingerprint: string;
  /** `sha256:<hex>` of the envelope bytes. */
  commitment: string;
  storageRef: string;
  storageProvider: "indexeddb" | "supabase";
  createdAt: string;
  expiresAt: string | null;
  revoked: boolean;
  revokedAt: string | null;
  /** On-chain registration state — honest: see docs/RELAY_PHASE0.md. */
  onChain: {
    status: "not-attempted" | "pending-wallet-support" | "registered" | "failed";
    registryAddress: string | null;
    txHash: string | null;
    note: string;
  };
  /** Lifecycle/audit events, newest last. No PII beyond addresses. */
  events: Array<{ at: string; type: string; detail: string }>;
}

export interface RelayStorage {
  readonly provider: "indexeddb" | "supabase";
  putEnvelope(doc: RelayDocumentMetadata, envelope: Uint8Array): Promise<void>;
  getEnvelope(docId: string): Promise<Uint8Array | null>;
  deleteEnvelope(docId: string): Promise<void>;
  listDocuments(): Promise<RelayDocumentMetadata[]>;
  getDocument(docId: string): Promise<RelayDocumentMetadata | null>;
  updateDocument(doc: RelayDocumentMetadata): Promise<void>;
}

const DB_NAME = "vaultora-relay";
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("envelopes")) db.createObjectStore("envelopes");
      if (!db.objectStoreNames.contains("documents")) db.createObjectStore("documents");
      if (!db.objectStoreNames.contains("recipients")) db.createObjectStore("recipients");
      if (!db.objectStoreNames.contains("local-wallet")) db.createObjectStore("local-wallet");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB could not be opened."));
  });
}

function idbPut(store: string, key: string, value: unknown): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed."));
      }),
  );
}

function idbGet<T>(store: string, key: string): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve, reject) => {
        const req = db.transaction(store, "readonly").objectStore(store).get(key);
        req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
        req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed."));
      }),
  );
}

function idbDelete(store: string, key: string): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed."));
      }),
  );
}

function idbAll<T>(store: string): Promise<T[]> {
  return openDb().then(
    (db) =>
      new Promise<T[]>((resolve, reject) => {
        const req = db.transaction(store, "readonly").objectStore(store).getAll();
        req.onsuccess = () => resolve((req.result as T[]) ?? []);
        req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed."));
      }),
  );
}

/** Test helper: raw read of a stored envelope (used by the ciphertext-only test). */
export async function readStoredEnvelopeBytes(docId: string): Promise<Uint8Array | null> {
  const raw = await idbGet<ArrayBuffer | Uint8Array>("envelopes", docId);
  if (!raw) return null;
  return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
}

export class IndexedDbRelayStorage implements RelayStorage {
  readonly provider = "indexeddb" as const;

  async putEnvelope(doc: RelayDocumentMetadata, envelope: Uint8Array): Promise<void> {
    await idbPut("envelopes", doc.docId, envelope);
    await idbPut("documents", doc.docId, doc);
  }
  async getEnvelope(docId: string): Promise<Uint8Array | null> {
    return readStoredEnvelopeBytes(docId);
  }
  async deleteEnvelope(docId: string): Promise<void> {
    await idbDelete("envelopes", docId);
    await idbDelete("documents", docId);
  }
  async listDocuments(): Promise<RelayDocumentMetadata[]> {
    const docs = await idbAll<RelayDocumentMetadata>("documents");
    return docs.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }
  async getDocument(docId: string): Promise<RelayDocumentMetadata | null> {
    return idbGet<RelayDocumentMetadata>("documents", docId);
  }
  async updateDocument(doc: RelayDocumentMetadata): Promise<void> {
    await idbPut("documents", doc.docId, doc);
  }
}

/**
 * Supabase-backed envelope storage. The caller supplies the storage
 * operations (the app's configured client) and the authenticated cloud
 * user id; this class only decides what is stored — ciphertext bytes
 * under `<owner auth.uid()>/<docId>.envelope` — and never sees
 * plaintext. The owner id is resolved lazily (once, then cached) so the
 * adapter can be constructed synchronously by `createRelayStorage()`
 * and still fail closed with a clear error when nobody is signed in.
 * Metadata stays in IndexedDB in Phase 1.
 */
export class SupabaseRelayStorage implements RelayStorage {
  readonly provider = "supabase" as const;
  private readonly local = new IndexedDbRelayStorage();
  private ownerUid: string | null = null;
  constructor(
    private readonly client: RelayEnvelopeClient,
    private readonly resolveOwnerUid: () => Promise<string> = getRelayCloudUserId,
  ) {}

  private async uid(): Promise<string> {
    if (this.ownerUid === null) this.ownerUid = await this.resolveOwnerUid();
    return this.ownerUid;
  }
  private async path(docId: string): Promise<string> {
    return `${await this.uid()}/${docId}.envelope`;
  }
  /**
   * The object path to read or delete. Prefers the ref recorded in the
   * local metadata: that is the sender's path, so a recipient (whose own
   * uid differs) still downloads the sender's envelope instead of
   * looking under their own uid. Falls back to the caller's own
   * owner-prefixed path when no metadata ref is recorded.
   */
  private async resolveRef(docId: string): Promise<string> {
    const doc = await this.local.getDocument(docId);
    if (doc?.storageRef && doc.storageRef.includes("/")) return doc.storageRef;
    return this.path(docId);
  }
  async putEnvelope(doc: RelayDocumentMetadata, envelope: Uint8Array): Promise<void> {
    // Resolve the owner id first: without a signed-in cloud account
    // nothing is uploaded and no metadata is written.
    const ref = await this.path(doc.docId);
    await this.client.upload(ref, envelope);
    await this.local.updateDocument({ ...doc, storageProvider: "supabase", storageRef: ref });
  }
  async getEnvelope(docId: string): Promise<Uint8Array | null> {
    return this.client.download(await this.resolveRef(docId));
  }
  async deleteEnvelope(docId: string): Promise<void> {
    await this.client.remove(await this.resolveRef(docId));
    await this.local.deleteEnvelope(docId);
  }
  listDocuments(): Promise<RelayDocumentMetadata[]> {
    return this.local.listDocuments();
  }
  getDocument(docId: string): Promise<RelayDocumentMetadata | null> {
    return this.local.getDocument(docId);
  }
  updateDocument(doc: RelayDocumentMetadata): Promise<void> {
    return this.local.updateDocument(doc);
  }
}

export function isCloudRelayStorageAvailable(): boolean {
  return isSupabaseConfigured();
}

/**
 * The Relay store for this deployment. When Supabase is configured
 * (VITE_SUPABASE_URL + VITE_SUPABASE_PUBLISHABLE_KEY), envelopes go to
 * the private cloud bucket under the signed-in user's id and the
 * IndexedDB adapter keeps only metadata; otherwise Relay stays fully
 * local on IndexedDB. Cloud operations still fail clearly when nobody
 * is signed in — configuration alone is not a session.
 */
export function createRelayStorage(): RelayStorage {
  if (isSupabaseConfigured()) {
    return new SupabaseRelayStorage(createRelayEnvelopeClient());
  }
  return new IndexedDbRelayStorage();
}

/** Generic key/value helpers for the local-wallet store (wrapped keys only). */
export async function putLocalWalletBlob(key: string, value: Uint8Array): Promise<void> {
  await idbPut("local-wallet", key, value);
}
export async function getLocalWalletBlob(key: string): Promise<Uint8Array | null> {
  return readStoredEnvelopeBytesFrom("local-wallet", key);
}
async function readStoredEnvelopeBytesFrom(store: string, key: string): Promise<Uint8Array | null> {
  const raw = await idbGet<ArrayBuffer | Uint8Array>(store, key);
  if (!raw) return null;
  return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
}
export async function deleteLocalWalletBlob(key: string): Promise<void> {
  await idbDelete("local-wallet", key);
}
