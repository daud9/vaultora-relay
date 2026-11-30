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
import { isVerifiedRelayRecipient, parseExpiryDays, validateExpiresAtMs } from "./flow";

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

  it("refuses to seal for imported or unverified recipients", async () => {
    const storage = new IndexedDbRelayStorage();
    const bob = newSealKeys();
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    const base = {
      id: "r1",
      displayName: "Bob",
      address: "qor1bob",
      card: null,
      recipient,
      fingerprint,
      statusDetail: "test",
      addedAt: new Date().toISOString(),
      kemRegisteredOnChain: true,
    };
    const file = { name: "hello.txt", type: "text/plain", bytes: new TextEncoder().encode("hi") };
    for (const status of ["imported", "unverified"] as const) {
      await expect(
        sendRelayDocument({ file, senderAddress: "0xalice", recipient: { ...base, status }, storage }),
      ).rejects.toThrow(/verify/i);
    }
    // Both verified states are allowed through.
    expect(isVerifiedRelayRecipient("signature-verified")).toBe(true);
    expect(isVerifiedRelayRecipient("on-chain-registered")).toBe(true);
    expect(isVerifiedRelayRecipient("imported")).toBe(false);
    expect(isVerifiedRelayRecipient("unverified")).toBe(false);
    const { doc } = await sendRelayDocument({
      file,
      senderAddress: "0xalice",
      recipient: { ...base, status: "signature-verified" as const },
      storage,
    });
    expect(doc.docId).toBeTruthy();
  });

  it("rejects invalid expiry values instead of producing a NaN date", async () => {
    expect(parseExpiryDays("")).toBeUndefined();
    expect(parseExpiryDays("30")).toBe(30);
    expect(parseExpiryDays("365")).toBe(365);
    for (const bad of ["0", "-1", "366", "1.5", "abc", "30 days"]) {
      expect(() => parseExpiryDays(bad)).toThrow(/whole number of days between 1 and 365/);
    }
    const now = Date.now();
    expect(() => validateExpiresAtMs(now - 1000, now)).toThrow(/in the future/);
    expect(() => validateExpiresAtMs(now + 366 * 24 * 60 * 60 * 1000, now)).toThrow(/no more than 365 days/);
    expect(() => validateExpiresAtMs(Number.NaN, now)).toThrow(/in the future/);
    expect(() => validateExpiresAtMs(now + 60_000, now)).not.toThrow();
    expect(() => validateExpiresAtMs(undefined, now)).not.toThrow();

    // The flow itself enforces the same bounds on an absolute expiry.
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
    const file = { name: "hello.txt", type: "text/plain", bytes: new TextEncoder().encode("hi") };
    await expect(
      sendRelayDocument({ file, senderAddress: "0xalice", recipient: relayRecipient, storage, expiresAtMs: now - 1000, nowMs: now }),
    ).rejects.toThrow(/in the future/);
    await expect(
      sendRelayDocument({ file, senderAddress: "0xalice", recipient: relayRecipient, storage, expiresAtMs: now + 400 * 24 * 60 * 60 * 1000, nowMs: now }),
    ).rejects.toThrow(/no more than 365 days/);
  });
});
