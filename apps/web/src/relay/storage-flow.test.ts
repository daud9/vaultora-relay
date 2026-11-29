// @vitest-environment node
const webcrypto = (globalThis as unknown as {
  process: { getBuiltinModule: (name: string) => { webcrypto: Crypto } };
}).process.getBuiltinModule("node:crypto").webcrypto;
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDB, resetFakeIdb } from "./__tests__/fakeIdb";
import { IndexedDbRelayStorage, readStoredEnvelopeBytes } from "./storage";
import type { RelayDocumentMetadata } from "./storage";
import { newSealKeys, publicRecipientOf, recipientFingerprint } from "./qoreseal";
import { receiveRelayDocument, revokeRelayDocument, sendRelayDocument } from "./flow";

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("indexedDB", fakeIndexedDB);
  resetFakeIdb();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function makeDoc(overrides: Partial<RelayDocumentMetadata> = {}): RelayDocumentMetadata {
  return {
    docId: "doc-storage-1",
    fileName: "secret.txt",
    fileType: "text/plain",
    fileSize: 11,
    senderAddress: "0xalice",
    recipientAddress: "qor1bob",
    recipientFingerprint: "ab".repeat(32),
    commitment: "sha256:00",
    storageRef: "doc-storage-1",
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

describe("Relay storage (ciphertext only)", () => {
  it("stores only the sealed envelope and retrieves it byte-identical", async () => {
    const storage = new IndexedDbRelayStorage();
    const bob = newSealKeys();
    const { sealDocumentForRecipient } = await import("./qoreseal");
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    const plaintext = new TextEncoder().encode("TOP SECRET PLAINTEXT");
    const envelope = sealDocumentForRecipient({
      docId: "doc-storage-1",
      recipient,
      recipientFingerprint: fingerprint,
      plaintext,
    });
    const { envelopeCommitment } = await import("./qorechain");
    const doc = makeDoc({ commitment: await envelopeCommitment(envelope) });
    await storage.putEnvelope(doc, envelope);
    const raw = await readStoredEnvelopeBytes("doc-storage-1");
    expect(raw).not.toBeNull();
    expect(raw!.length).toBe(envelope.length);
    // No plaintext anywhere in the stored bytes.
    const storedText = new TextDecoder().decode(raw!);
    expect(storedText).not.toContain("TOP SECRET PLAINTEXT");
    expect(storedText).not.toContain("secret.txt");
    const back = await storage.getEnvelope("doc-storage-1");
    expect(back).toEqual(envelope);
    const listed = await storage.listDocuments();
    expect(listed).toHaveLength(1);
    expect(listed[0].fileName).toBe("secret.txt");
    await storage.deleteEnvelope("doc-storage-1");
    expect(await storage.getEnvelope("doc-storage-1")).toBeNull();
  });
});

describe("Alice-to-Bob flow", () => {
  it("seals, stores ciphertext only, and Bob decrypts + verifies", async () => {
    const storage = new IndexedDbRelayStorage();
    const bob = newSealKeys();
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    const relayRecipient = {
      id: "r1",
      displayName: "Bob",
      address: "qor1bob",
      card: null,
      recipient,
      fingerprint,
      status: "on-chain-registered" as const,
      statusDetail: "test",
      addedAt: new Date().toISOString(),
      kemRegisteredOnChain: true,
    };
    const plaintext = new TextEncoder().encode("Hello Bob, this is Alice.");
    const { doc } = await sendRelayDocument({
      file: { name: "hello.txt", type: "text/plain", bytes: plaintext },
      senderAddress: "0xalice",
      recipient: relayRecipient,
      storage,
    });
    expect(doc.onChain.txHash).toBeNull();
    expect(doc.onChain.status).toBe("not-attempted");
    const received = await receiveRelayDocument({ doc, storage, keys: bob });
    expect(new TextDecoder().decode(received.bytes)).toBe("Hello Bob, this is Alice.");
    expect(received.fileName).toBe("hello.txt");
  });

  it("refuses delivery when the stored ciphertext no longer matches the commitment", async () => {
    const storage = new IndexedDbRelayStorage();
    const bob = newSealKeys();
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    const relayRecipient = {
      id: "r1",
      displayName: "Bob",
      address: "qor1bob",
      card: null,
      recipient,
      fingerprint,
      status: "on-chain-registered" as const,
      statusDetail: "test",
      addedAt: new Date().toISOString(),
      kemRegisteredOnChain: true,
    };
    const { doc } = await sendRelayDocument({
      file: { name: "hello.txt", type: "text/plain", bytes: new TextEncoder().encode("original") },
      senderAddress: "0xalice",
      recipient: relayRecipient,
      storage,
    });
    // Tamper with the stored envelope bytes directly.
    const stored = await storage.getEnvelope(doc.docId);
    const tampered = new Uint8Array(stored!);
    tampered[tampered.length - 1] ^= 0x01;
    await storage.putEnvelope(doc, tampered);
    await expect(receiveRelayDocument({ doc, storage, keys: bob })).rejects.toThrow(/Commitment mismatch/);
  });

  it("refuses delivery after the sender revokes, and only the sender can revoke", async () => {
    const storage = new IndexedDbRelayStorage();
    const bob = newSealKeys();
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    const relayRecipient = {
      id: "r1",
      displayName: "Bob",
      address: "qor1bob",
      card: null,
      recipient,
      fingerprint,
      status: "on-chain-registered" as const,
      statusDetail: "test",
      addedAt: new Date().toISOString(),
      kemRegisteredOnChain: true,
    };
    const { doc } = await sendRelayDocument({
      file: { name: "hello.txt", type: "text/plain", bytes: new TextEncoder().encode("original") },
      senderAddress: "0xalice",
      recipient: relayRecipient,
      storage,
    });
    await expect(
      revokeRelayDocument({ doc, storage, senderAddress: "0xmallory" }),
    ).rejects.toThrow(/Only the sender/);
    const revoked = await revokeRelayDocument({ doc, storage, senderAddress: "0xalice" });
    expect(revoked.revoked).toBe(true);
    await expect(receiveRelayDocument({ doc: revoked, storage, keys: bob })).rejects.toThrow(/revoked/);
  });

  it("refuses delivery to the wrong keys", async () => {
    const storage = new IndexedDbRelayStorage();
    const bob = newSealKeys();
    const mallory = newSealKeys();
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    const relayRecipient = {
      id: "r1",
      displayName: "Bob",
      address: "qor1bob",
      card: null,
      recipient,
      fingerprint,
      status: "on-chain-registered" as const,
      statusDetail: "test",
      addedAt: new Date().toISOString(),
      kemRegisteredOnChain: true,
    };
    const { doc } = await sendRelayDocument({
      file: { name: "hello.txt", type: "text/plain", bytes: new TextEncoder().encode("for bob only") },
      senderAddress: "0xalice",
      recipient: relayRecipient,
      storage,
    });
    await expect(receiveRelayDocument({ doc, storage, keys: mallory })).rejects.toThrow();
  });
});
