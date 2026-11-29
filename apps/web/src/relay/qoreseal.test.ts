// @vitest-environment node
const webcrypto = (globalThis as unknown as {
  process: { getBuiltinModule: (name: string) => { webcrypto: Crypto } };
}).process.getBuiltinModule("node:crypto").webcrypto;
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_RELAY_PLAINTEXT_BYTES,
  envelopeFromShareText,
  envelopeToShareText,
  expectedEnvelopeSize,
  inspectEnvelope,
  newSealKeys,
  openDocumentEnvelope,
  publicRecipientOf,
  recipientFingerprint,
  sealDocumentForRecipient,
} from "./qoreseal";

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("QoreSeal Relay envelopes", () => {
  it("round-trips a document to the intended recipient", async () => {
    const bob = newSealKeys();
    const alice = newSealKeys();
    const plaintext = new TextEncoder().encode("Relay test document — Alice to Bob.");
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    const envelope = sealDocumentForRecipient({
      docId: "doc-1",
      recipient,
      recipientFingerprint: fingerprint,
      plaintext,
    });
    expect(envelope.length).toBe(expectedEnvelopeSize(plaintext.length));
    expect(inspectEnvelope(envelope).entries).toBe(1);
    expect(inspectEnvelope(envelope).version).toBe(1);
    const opened = openDocumentEnvelope({
      docId: "doc-1",
      recipientFingerprint: fingerprint,
      envelope,
      keys: bob,
    });
    expect(new TextDecoder().decode(opened)).toBe("Relay test document — Alice to Bob.");
    // Alice's own keys cannot open a Bob-only envelope.
    expect(() =>
      openDocumentEnvelope({ docId: "doc-1", recipientFingerprint: fingerprint, envelope, keys: alice }),
    ).toThrow();
  });

  it("rejects tampered ciphertext", async () => {
    const bob = newSealKeys();
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    const plaintext = new TextEncoder().encode("do not tamper");
    const envelope = sealDocumentForRecipient({
      docId: "doc-2",
      recipient,
      recipientFingerprint: fingerprint,
      plaintext,
    });
    const tampered = new Uint8Array(envelope);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() =>
      openDocumentEnvelope({ docId: "doc-2", recipientFingerprint: fingerprint, envelope: tampered, keys: bob }),
    ).toThrow();
  });

  it("rejects malformed envelopes", async () => {
    const bob = newSealKeys();
    expect(() =>
      openDocumentEnvelope({
        docId: "doc-3",
        recipientFingerprint: "00",
        envelope: new Uint8Array([1, 2, 3]),
        keys: bob,
      }),
    ).toThrow();
    expect(() =>
      openDocumentEnvelope({
        docId: "doc-3",
        recipientFingerprint: "00",
        envelope: new Uint8Array(0),
        keys: bob,
      }),
    ).toThrow();
    expect(() => envelopeFromShareText("not-a-qoreseal-envelope")).toThrow();
  });

  it("rejects the wrong associated data (doc id / fingerprint)", async () => {
    const bob = newSealKeys();
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    const envelope = sealDocumentForRecipient({
      docId: "doc-4",
      recipient,
      recipientFingerprint: fingerprint,
      plaintext: new TextEncoder().encode("aad-bound"),
    });
    expect(() =>
      openDocumentEnvelope({ docId: "doc-OTHER", recipientFingerprint: fingerprint, envelope, keys: bob }),
    ).toThrow();
    expect(() =>
      openDocumentEnvelope({ docId: "doc-4", recipientFingerprint: "deadbeef", envelope, keys: bob }),
    ).toThrow();
  });

  it("rejects expired envelopes before decrypting", async () => {
    const bob = newSealKeys();
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    const envelope = sealDocumentForRecipient({
      docId: "doc-5",
      recipient,
      recipientFingerprint: fingerprint,
      plaintext: new TextEncoder().encode("expired"),
    });
    expect(() =>
      openDocumentEnvelope({
        docId: "doc-5",
        recipientFingerprint: fingerprint,
        envelope,
        keys: bob,
        expiresAtMs: Date.now() - 1000,
      }),
    ).toThrow(/expired/);
  });

  it("rejects oversized plaintext", async () => {
    const bob = newSealKeys();
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    expect(() =>
      sealDocumentForRecipient({
        docId: "doc-6",
        recipient,
        recipientFingerprint: fingerprint,
        plaintext: new Uint8Array(MAX_RELAY_PLAINTEXT_BYTES + 1),
      }),
    ).toThrow(/caps a document/);
  });

  it("serialises envelopes to text and back without loss", async () => {
    const bob = newSealKeys();
    const recipient = publicRecipientOf(bob);
    const fingerprint = await recipientFingerprint(recipient);
    const envelope = sealDocumentForRecipient({
      docId: "doc-7",
      recipient,
      recipientFingerprint: fingerprint,
      plaintext: new TextEncoder().encode("text form"),
    });
    const text = envelopeToShareText(envelope);
    expect(text.startsWith("qoreseal:")).toBe(true);
    const back = envelopeFromShareText(text);
    expect(back).toEqual(envelope);
    const opened = openDocumentEnvelope({ docId: "doc-7", recipientFingerprint: fingerprint, envelope: back, keys: bob });
    expect(new TextDecoder().decode(opened)).toBe("text form");
  });
});
