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
 * `relay/<docId>.envelope`, with the same ciphertext-only rule. It is only
 * constructed when Supabase is configured; otherwise Relay stays local and
 * says so. No Supabase table is written by Phase 0 — the metadata record
 * lives in IndexedDB; the SQL draft for relay tables is
 * supabase/migrations/20261129_relay_phase0.sql (not applied).
 */
import { isSupabaseConfigured } from "../lib/supabaseVault";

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
 * operations (the app's configured client); this class only decides what
 * is stored — ciphertext bytes under `relay/<docId>.envelope` — and never
 * sees plaintext. Metadata stays in IndexedDB in Phase 0.
 */
export interface SupabaseEnvelopeClient {
  upload(path: string, bytes: Uint8Array): Promise<void>;
  download(path: string): Promise<Uint8Array | null>;
  remove(path: string): Promise<void>;
}

export class SupabaseRelayStorage implements RelayStorage {
  readonly provider = "supabase" as const;
  private readonly local = new IndexedDbRelayStorage();
  constructor(private readonly client: SupabaseEnvelopeClient) {}

  private path(docId: string): string {
    return `relay/${docId}.envelope`;
  }
  async putEnvelope(doc: RelayDocumentMetadata, envelope: Uint8Array): Promise<void> {
    await this.client.upload(this.path(doc.docId), envelope);
    await this.local.updateDocument({ ...doc, storageProvider: "supabase", storageRef: this.path(doc.docId) });
  }
  async getEnvelope(docId: string): Promise<Uint8Array | null> {
    return this.client.download(this.path(docId));
  }
  async deleteEnvelope(docId: string): Promise<void> {
    await this.client.remove(this.path(docId));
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

/** The Phase 0 default: local IndexedDB, ciphertext only. */
export function createRelayStorage(): RelayStorage {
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
