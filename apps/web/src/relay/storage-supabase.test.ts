// @vitest-environment node
const webcrypto = (globalThis as unknown as {
  process: { getBuiltinModule: (name: string) => { webcrypto: Crypto } };
}).process.getBuiltinModule("node:crypto").webcrypto;
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const { mockSupabase } = vi.hoisted(() => ({
  mockSupabase: {
    auth: { getUser: vi.fn() },
    from: vi.fn(),
    storage: { from: vi.fn() },
  },
}));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => mockSupabase }));
import { fakeIndexedDB, resetFakeIdb } from "./__tests__/fakeIdb";
import { createRelayStorage, IndexedDbRelayStorage, SupabaseRelayStorage } from "./storage";
import type { RelayDocumentMetadata } from "./storage";
import { createRelayEnvelopeClient, getRelayCloudUserId } from "../lib/supabaseVault";

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("indexedDB", fakeIndexedDB);
  resetFakeIdb();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const ownerId = "123e4567-e89b-42d3-a456-426614174000";
const senderId = "123e4567-e89b-42d3-a456-426614174001";

function configureSupabase() {
  vi.stubEnv("VITE_SUPABASE_URL", "https://vaultora.supabase.co");
  vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "browser-publishable-test-key");
}

function makeDoc(overrides: Partial<RelayDocumentMetadata> = {}): RelayDocumentMetadata {
  return {
    docId: "doc-supabase-1",
    fileName: "secret.txt",
    fileType: "text/plain",
    fileSize: 11,
    senderAddress: "0xalice",
    recipientAddress: "qor1bob",
    recipientFingerprint: "ab".repeat(32),
    commitment: "sha256:00",
    storageRef: "doc-supabase-1",
    storageProvider: "indexeddb",
    createdAt: new Date().toISOString(),
    expiresAt: null,
    revoked: false,
    revokedAt: null,
    onChain: { status: "not-attempted", registryAddress: null, txHash: null, note: "test" },
    events: [],
    ...overrides,
  };
}

function makeFakeClient() {
  const objects = new Map<string, Uint8Array>();
  const calls = { upload: [] as string[], download: [] as string[], remove: [] as string[] };
  return {
    objects,
    calls,
    client: {
      upload: async (path: string, bytes: Uint8Array) => {
        calls.upload.push(path);
        objects.set(path, bytes);
      },
      download: async (path: string) => {
        calls.download.push(path);
        return objects.get(path) ?? null;
      },
      remove: async (path: string) => {
        calls.remove.push(path);
        objects.delete(path);
      },
    },
  };
}

describe("createRelayStorage wiring", () => {
  it("stays on IndexedDB when Supabase is not configured", () => {
    const storage = createRelayStorage();
    expect(storage).toBeInstanceOf(IndexedDbRelayStorage);
    expect(storage.provider).toBe("indexeddb");
  });

  it("uses the Supabase adapter when the VITE_SUPABASE_* vars are set", () => {
    configureSupabase();
    const storage = createRelayStorage();
    expect(storage).toBeInstanceOf(SupabaseRelayStorage);
    expect(storage.provider).toBe("supabase");
  });
});

describe("SupabaseRelayStorage (owner-prefixed paths)", () => {
  it("uploads under <auth.uid()>/<docId>.envelope and records the cloud ref locally", async () => {
    const fake = makeFakeClient();
    const storage = new SupabaseRelayStorage(fake.client, async () => ownerId);
    const envelope = new Uint8Array([1, 2, 3, 4, 5]);
    const doc = makeDoc();
    await storage.putEnvelope(doc, envelope);
    expect(fake.calls.upload).toEqual([`${ownerId}/doc-supabase-1.envelope`]);
    expect(fake.objects.get(`${ownerId}/doc-supabase-1.envelope`)).toEqual(envelope);
    const stored = await storage.getDocument("doc-supabase-1");
    expect(stored?.storageProvider).toBe("supabase");
    expect(stored?.storageRef).toBe(`${ownerId}/doc-supabase-1.envelope`);
    expect(await storage.getEnvelope("doc-supabase-1")).toEqual(envelope);
  });

  it("downloads from the recorded storage ref, so a recipient reads the sender's path", async () => {
    const fake = makeFakeClient();
    // Alice's envelope lives under Alice's uid.
    const aliceEnvelope = new Uint8Array([9, 8, 7]);
    fake.objects.set(`${senderId}/doc-supabase-1.envelope`, aliceEnvelope);
    // Bob's local metadata (received out of band) carries Alice's ref.
    const bob = new SupabaseRelayStorage(fake.client, async () => ownerId);
    await bob.updateDocument(makeDoc({ storageProvider: "supabase", storageRef: `${senderId}/doc-supabase-1.envelope` }));
    expect(await bob.getEnvelope("doc-supabase-1")).toEqual(aliceEnvelope);
    // The sender's path was used — not Bob's own uid-prefixed path.
    expect(fake.calls.download).toEqual([`${senderId}/doc-supabase-1.envelope`]);
  });

  it("falls back to the caller's own owner-prefixed path when no ref is recorded", async () => {
    const fake = makeFakeClient();
    const storage = new SupabaseRelayStorage(fake.client, async () => ownerId);
    expect(await storage.getEnvelope("doc-supabase-1")).toBeNull();
    expect(fake.calls.download).toEqual([`${ownerId}/doc-supabase-1.envelope`]);
  });

  it("removes the recorded ref and the local records on delete", async () => {
    const fake = makeFakeClient();
    const storage = new SupabaseRelayStorage(fake.client, async () => ownerId);
    await storage.putEnvelope(makeDoc(), new Uint8Array([1, 2, 3]));
    await storage.deleteEnvelope("doc-supabase-1");
    expect(fake.calls.remove).toEqual([`${ownerId}/doc-supabase-1.envelope`]);
    expect(await storage.getEnvelope("doc-supabase-1")).toBeNull();
    expect(await storage.getDocument("doc-supabase-1")).toBeNull();
    expect(await storage.listDocuments()).toHaveLength(0);
  });

  it("fails closed without a signed-in cloud account: no upload, no local record", async () => {
    const fake = makeFakeClient();
    const storage = new SupabaseRelayStorage(fake.client, async () => {
      throw new Error("Sign in to the cloud account before using Relay cloud storage.");
    });
    await expect(storage.putEnvelope(makeDoc(), new Uint8Array([1, 2, 3]))).rejects.toThrow(/Sign in to the cloud account/);
    expect(fake.calls.upload).toEqual([]);
    expect(await storage.listDocuments()).toHaveLength(0);
  });

  it("resolves the owner id once and reuses it across operations", async () => {
    const fake = makeFakeClient();
    let resolutions = 0;
    const storage = new SupabaseRelayStorage(fake.client, async () => {
      resolutions += 1;
      return ownerId;
    });
    await storage.putEnvelope(makeDoc(), new Uint8Array([1]));
    await storage.getEnvelope("doc-supabase-1");
    await storage.deleteEnvelope("doc-supabase-1");
    expect(resolutions).toBe(1);
  });
});

describe("Relay envelope client (Supabase)", () => {
  function configureStorageMocks() {
    configureSupabase();
    mockSupabase.auth.getUser.mockResolvedValue({
      data: { user: { id: ownerId, email: "owner@example.test" } },
      error: null,
    });
    const upload = vi.fn().mockResolvedValue({ data: null, error: null });
    const download = vi.fn();
    const remove = vi.fn().mockResolvedValue({ data: null, error: null });
    mockSupabase.storage.from.mockReturnValue({ upload, download, remove });
    return { upload, download, remove };
  }

  it("uploads to the vaultora-ciphertext bucket with upsert", async () => {
    const { upload } = configureStorageMocks();
    const client = createRelayEnvelopeClient();
    const bytes = new Uint8Array([10, 20, 30]);
    await client.upload(`${ownerId}/doc-supabase-1.envelope`, bytes);
    expect(mockSupabase.storage.from).toHaveBeenCalledWith("vaultora-ciphertext");
    expect(upload).toHaveBeenCalledTimes(1);
    const [path, blob, options] = upload.mock.calls[0] as [string, Blob, { upsert: boolean }];
    expect(path).toBe(`${ownerId}/doc-supabase-1.envelope`);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    expect(options.upsert).toBe(true);
  });

  it("downloads bytes, returns null for a missing object, and throws on other failures", async () => {
    const { download } = configureStorageMocks();
    const client = createRelayEnvelopeClient();
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
    download.mockResolvedValueOnce({ data: new Blob([bytes]), error: null });
    expect(await client.download(`${ownerId}/doc-supabase-1.envelope`)).toEqual(bytes);
    download.mockResolvedValueOnce({ data: null, error: { statusCode: 404, message: "Object not found" } });
    expect(await client.download(`${ownerId}/missing.envelope`)).toBeNull();
    download.mockResolvedValueOnce({ data: null, error: { statusCode: 500, message: "boom" } });
    await expect(client.download(`${ownerId}/doc-supabase-1.envelope`)).rejects.toThrow(/could not be downloaded/);
  });

  it("rejects an undersized envelope instead of returning it as valid ciphertext", async () => {
    const { download } = configureStorageMocks();
    const client = createRelayEnvelopeClient();
    download.mockResolvedValueOnce({ data: new Blob([new Uint8Array([1, 2, 3])]), error: null });
    await expect(client.download(`${ownerId}/doc-supabase-1.envelope`)).rejects.toThrow(/invalid size/);
  });

  it("reports a remove failure instead of pretending the envelope is gone", async () => {
    const { remove } = configureStorageMocks();
    const client = createRelayEnvelopeClient();
    remove.mockResolvedValueOnce({ data: null, error: new Error("denied") });
    await expect(client.remove(`${ownerId}/doc-supabase-1.envelope`)).rejects.toThrow(/could not be removed/);
  });
});

describe("getRelayCloudUserId", () => {
  it("returns the authenticated user's id", async () => {
    configureSupabase();
    mockSupabase.auth.getUser.mockResolvedValue({
      data: { user: { id: ownerId, email: "owner@example.test" } },
      error: null,
    });
    await expect(getRelayCloudUserId()).resolves.toBe(ownerId);
  });

  it("fails with a clear sign-in error when nobody is signed in", async () => {
    configureSupabase();
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: null });
    await expect(getRelayCloudUserId()).rejects.toThrow(/Sign in to the cloud account before using Relay cloud storage/);
  });
});
