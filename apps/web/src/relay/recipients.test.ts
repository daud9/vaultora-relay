// @vitest-environment node
const webcrypto = (globalThis as unknown as {
  process: { getBuiltinModule: (name: string) => { webcrypto: Crypto } };
}).process.getBuiltinModule("node:crypto").webcrypto;
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateQoreWallet } from "@qorechain/wallet-adapter";
import { classicalKeyFromPrivate } from "@qorechain/qoresign";
import { verifyRecipientCard } from "@qorechain/qoreseal";
import { newSealKeys, publicRecipientOf } from "./qoreseal";
import {
  importRecipientCardUnchecked,
  signOwnRecipientCard,
  verifyRecipientCardAgainstChain,
} from "./recipients";
import { RELAY_CHAIN_ID } from "./qoreseal";

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}
function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

describe("recipient identity cards", () => {
  it("signs a card locally and verifies it against the owner's keys", async () => {
    const wallet = await generateQoreWallet();
    const sealKeys = newSealKeys();
    const classicalKey = classicalKeyFromPrivate(hexToBytes(wallet.privateKey), "eth_secp256k1");
    const card = signOwnRecipientCard({
      chainId: RELAY_CHAIN_ID,
      address: wallet.cosmos,
      keys: sealKeys,
      classicalKey: classicalKey as never,
      pqKey: { secretKey: wallet.pqc.secretKey },
    });
    expect(card.address).toBe(wallet.cosmos);
    expect(card.chainId).toBe(RELAY_CHAIN_ID);
    const verified = verifyRecipientCard({
      card,
      chainId: RELAY_CHAIN_ID,
      address: wallet.cosmos,
      pqPublicKey: wallet.pqc.publicKey,
      mlkemPublicKey: sealKeys.mlkemPublicKey,
    });
    expect(verified.mlkemPublicKey).toEqual(sealKeys.mlkemPublicKey);
    expect(verified.x25519PublicKey).toEqual(sealKeys.x25519PublicKey);
    void publicRecipientOf(sealKeys);
  });

  it("verifies a card as on-chain-registered against a mocked Diana registry", async () => {
    const wallet = await generateQoreWallet();
    const sealKeys = newSealKeys();
    const classicalKey = classicalKeyFromPrivate(hexToBytes(wallet.privateKey), "eth_secp256k1");
    const card = signOwnRecipientCard({
      chainId: RELAY_CHAIN_ID,
      address: wallet.cosmos,
      keys: sealKeys,
      classicalKey: classicalKey as never,
      pqKey: { secretKey: wallet.pqc.secretKey },
    });
    const fetchFn = (async (url: string) => {
      const body = url.includes("/qorechain/pqc/v1/kem/")
        ? {
            found: true,
            key: {
              public_key: b64url(sealKeys.mlkemPublicKey),
              algorithm_id: 2,
              address: wallet.cosmos,
              registered_height: "123",
            },
          }
        : {
            found: true,
            account: {
              public_key: b64(wallet.pqc.publicKey),
              algorithm_id: 3,
              key_type: "hybrid",
              possession_proven: true,
            },
          };
      return { ok: true, status: 200, json: async () => body };
    }) as unknown as typeof fetch;
    const recipient = await verifyRecipientCardAgainstChain({ card, fetchFn });
    expect(recipient.status).toBe("on-chain-registered");
    expect(recipient.kemRegisteredOnChain).toBe(true);
    expect(recipient.recipient.mlkemPublicKey).toEqual(sealKeys.mlkemPublicKey);
  });

  it("marks a card unverified when no KEM key is registered", async () => {
    const wallet = await generateQoreWallet();
    const sealKeys = newSealKeys();
    const classicalKey = classicalKeyFromPrivate(hexToBytes(wallet.privateKey), "eth_secp256k1");
    const card = signOwnRecipientCard({
      chainId: RELAY_CHAIN_ID,
      address: wallet.cosmos,
      keys: sealKeys,
      classicalKey: classicalKey as never,
      pqKey: { secretKey: wallet.pqc.secretKey },
    });
    const fetchFn = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ found: false }),
    })) as unknown as typeof fetch;
    const recipient = await verifyRecipientCardAgainstChain({ card, fetchFn });
    expect(recipient.status).toBe("unverified");
    expect(recipient.kemRegisteredOnChain).toBe(false);
  });

  it("marks a card unverified when the registered key does not match the card", async () => {
    const wallet = await generateQoreWallet();
    const sealKeys = newSealKeys();
    const otherKeys = newSealKeys();
    const classicalKey = classicalKeyFromPrivate(hexToBytes(wallet.privateKey), "eth_secp256k1");
    const card = signOwnRecipientCard({
      chainId: RELAY_CHAIN_ID,
      address: wallet.cosmos,
      keys: sealKeys,
      classicalKey: classicalKey as never,
      pqKey: { secretKey: wallet.pqc.secretKey },
    });
    const fetchFn = (async (url: string) => {
      const body = url.includes("/qorechain/pqc/v1/kem/")
        ? {
            found: true,
            key: {
              public_key: b64url(otherKeys.mlkemPublicKey),
              algorithm_id: 2,
              address: wallet.cosmos,
              registered_height: "123",
            },
          }
        : { found: false };
      return { ok: true, status: 200, json: async () => body };
    }) as unknown as typeof fetch;
    const recipient = await verifyRecipientCardAgainstChain({ card, fetchFn });
    expect(recipient.status).toBe("unverified");
    expect(recipient.statusDetail).toMatch(/does not match/);
  });

  it("imports a card unchecked as imported, never as verified", async () => {
    const wallet = await generateQoreWallet();
    const sealKeys = newSealKeys();
    const classicalKey = classicalKeyFromPrivate(hexToBytes(wallet.privateKey), "eth_secp256k1");
    const card = signOwnRecipientCard({
      chainId: RELAY_CHAIN_ID,
      address: wallet.cosmos,
      keys: sealKeys,
      classicalKey: classicalKey as never,
      pqKey: { secretKey: wallet.pqc.secretKey },
    });
    const recipient = importRecipientCardUnchecked({ card, displayName: "Bob" });
    expect(recipient.status).toBe("imported");
    expect(recipient.displayName).toBe("Bob");
  });
});
