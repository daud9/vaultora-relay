const webcrypto = (globalThis as unknown as {
  process: { getBuiltinModule: (name: string) => { webcrypto: Crypto } };
}).process.getBuiltinModule("node:crypto").webcrypto;
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDB, resetFakeIdb } from "./__tests__/fakeIdb";
import {
  createRelayLocalWallet,
  deleteRelayLocalWallet,
  getStoredRelayLocalWalletInfo,
  getUnlockedRelayLocalWallet,
  lockRelayLocalWallet,
  readWrappedBlobInfo,
  restoreRelayLocalWalletFromMnemonic,
  unlockRelayLocalWallet,
  unwrapMaterial,
  wrapMaterial,
  type RelayLocalWalletMaterial,
} from "./localWallet";
import { sealKeysFromMnemonic, sealKeysFromSeedBytes } from "./qoreseal";
import { getLocalWalletBlob } from "./storage";

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("indexedDB", fakeIndexedDB);
  resetFakeIdb();
  lockRelayLocalWallet();
});
afterEach(() => {
  lockRelayLocalWallet();
  vi.unstubAllGlobals();
});

function testMaterial(): RelayLocalWalletMaterial {
  return {
    evmAddress: "0x1111111111111111111111111111111111111111",
    qorAddress: "qor1test",
    svmAddress: "TestSvmAddress",
    mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    privateKeyHex: "0x" + "11".repeat(32),
    pqcSecretKeyBase64: Buffer.from("pqc-secret").toString("base64"),
    sealSeedBase64: Buffer.from("seal-seed-32-bytes-long!!").toString("base64"),
  };
}

async function testWrappingKey(): Promise<CryptoKey> {
  const raw = new Uint8Array(32);
  webcrypto.getRandomValues(raw);
  const hashed = await webcrypto.subtle.digest("SHA-256", raw as BufferSource);
  return webcrypto.subtle.importKey("raw", hashed, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

describe("Relay local wallet wrapping", () => {
  it("wraps and unwraps material, and the wrapped blob contains no plaintext secret", async () => {
    const material = testMaterial();
    const key = await testWrappingKey();
    const salt = new Uint8Array(32);
    webcrypto.getRandomValues(salt);
    const { blob, publicInfo } = await wrapMaterial(material, key, "passphrase", salt);
    const blobText = new TextDecoder().decode(blob);
    expect(blobText).not.toContain(material.privateKeyHex);
    expect(blobText).not.toContain("abandon abandon");
    expect(blobText).not.toContain("pqc-secret");
    expect(readWrappedBlobInfo(blob)).toEqual(publicInfo);
    expect(publicInfo.evmAddress).toBe(material.evmAddress);
    const back = await unwrapMaterial(blob, key);
    expect(back.privateKeyHex).toBe(material.privateKeyHex);
    expect(back.mnemonic).toBe(material.mnemonic);
    expect(back.sealSeedBase64).toBe(material.sealSeedBase64);
  });

  it("refuses to unwrap with the wrong wrapping key", async () => {
    const material = testMaterial();
    const key = await testWrappingKey();
    const otherKey = await testWrappingKey();
    const salt = new Uint8Array(32);
    webcrypto.getRandomValues(salt);
    const { blob } = await wrapMaterial(material, key, "passphrase", salt);
    await expect(unwrapMaterial(blob, otherKey)).rejects.toThrow();
  });

  it("creates, locks and unlocks a passphrase-wrapped local wallet end to end", async () => {
    const passphrase = "correct horse battery staple relay";
    const info = await createRelayLocalWallet({ method: "passphrase", passphrase });
    expect(info.wrapping).toBe("passphrase");
    expect(info.evmAddress.startsWith("0x")).toBe(true);
    expect(info.qorAddress.startsWith("qor1")).toBe(true);
    // The stored blob holds no plaintext private key or mnemonic.
    const unlockedBeforeLock = getUnlockedRelayLocalWallet();
    const stored = await getLocalWalletBlob("relay-local-wallet-v1");
    expect(stored).not.toBeNull();
    const storedText = new TextDecoder().decode(stored!);
    expect(storedText).not.toContain(unlockedBeforeLock!.privateKeyHex);
    if (unlockedBeforeLock!.mnemonic) {
      expect(storedText).not.toContain(unlockedBeforeLock!.mnemonic.split(" ")[0]);
      expect(storedText).not.toContain(unlockedBeforeLock!.mnemonic);
    }
    const unlocked = getUnlockedRelayLocalWallet();
    expect(unlocked?.evmAddress).toBe(info.evmAddress);
    lockRelayLocalWallet();
    expect(getUnlockedRelayLocalWallet()).toBeNull();
    await expect(
      unlockRelayLocalWallet({ method: "passphrase", passphrase: "wrong passphrase here" }),
    ).rejects.toThrow(/Unlock failed/);
    const again = await unlockRelayLocalWallet({ method: "passphrase", passphrase });
    expect(again.evmAddress).toBe(info.evmAddress);
    expect(getStoredRelayLocalWalletInfo()).not.toBeNull();
    lockRelayLocalWallet();
  });

  it("refuses a short passphrase", async () => {
    await expect(createRelayLocalWallet({ method: "passphrase", passphrase: "short" })).rejects.toThrow(
      /at least 12/,
    );
  });

  it("derives the seal keys from the mnemonic at creation", async () => {
    const passphrase = "correct horse battery staple relay";
    await createRelayLocalWallet({ method: "passphrase", passphrase });
    const unlocked = getUnlockedRelayLocalWallet();
    expect(unlocked?.mnemonic).toBeTruthy();
    const words = unlocked!.mnemonic!.split(" ");
    expect(words.length).toBe(24);
    // The stored seal seed is the mnemonic-derived seed, not a random one.
    const storedSeed = Uint8Array.from(atob(unlocked!.sealSeedBase64), (c) => c.charCodeAt(0));
    const fromSeed = sealKeysFromSeedBytes(storedSeed);
    const fromMnemonic = sealKeysFromMnemonic(unlocked!.mnemonic!);
    expect(Buffer.from(fromSeed.mlkemPublicKey).toString("base64")).toBe(
      Buffer.from(fromMnemonic.mlkemPublicKey).toString("base64"),
    );
    expect(Buffer.from(fromSeed.x25519PublicKey).toString("base64")).toBe(
      Buffer.from(fromMnemonic.x25519PublicKey).toString("base64"),
    );
    lockRelayLocalWallet();
  });

  it("restores the same wallet from its phrase, with the same seal keys", async () => {
    const passphrase = "correct horse battery staple relay";
    const created = await createRelayLocalWallet({ method: "passphrase", passphrase });
    const original = getUnlockedRelayLocalWallet()!;
    const mnemonic = original.mnemonic!;
    const originalPrivateKey = original.privateKeyHex;
    const originalPqc = original.pqcSecretKeyBase64;
    const originalSealSeed = original.sealSeedBase64;
    // A different device / a deleted blob: remove the stored wallet first.
    await deleteRelayLocalWallet();
    expect(await getLocalWalletBlob("relay-local-wallet-v1")).toBeNull();
    const restored = await restoreRelayLocalWalletFromMnemonic({
      mnemonic,
      method: "passphrase",
      passphrase: "a different wrapping passphrase",
    });
    expect(restored.evmAddress).toBe(created.evmAddress);
    expect(restored.qorAddress).toBe(created.qorAddress);
    expect(restored.svmAddress).toBe(created.svmAddress);
    const material = getUnlockedRelayLocalWallet()!;
    expect(material.privateKeyHex).toBe(originalPrivateKey);
    expect(material.pqcSecretKeyBase64).toBe(originalPqc);
    expect(material.sealSeedBase64).toBe(originalSealSeed);
    // The restored wallet can still open documents sealed for the original.
    const fromMnemonic = sealKeysFromMnemonic(mnemonic);
    const restoredKeys = sealKeysFromSeedBytes(
      Uint8Array.from(atob(material.sealSeedBase64), (c) => c.charCodeAt(0)),
    );
    expect(Buffer.from(restoredKeys.mlkemPublicKey).toString("base64")).toBe(
      Buffer.from(fromMnemonic.mlkemPublicKey).toString("base64"),
    );
    lockRelayLocalWallet();
  });

  it("rejects an invalid phrase and restores a different wallet from a different valid phrase", async () => {
    const passphrase = "correct horse battery staple relay";
    const created = await createRelayLocalWallet({ method: "passphrase", passphrase });
    await deleteRelayLocalWallet();
    await expect(
      restoreRelayLocalWalletFromMnemonic({
        mnemonic: "not a real recovery phrase at all",
        method: "passphrase",
        passphrase,
      }),
    ).rejects.toThrow(/not valid/);
    await expect(
      restoreRelayLocalWalletFromMnemonic({
        mnemonic: "abandon ".repeat(12).trim(),
        method: "passphrase",
        passphrase,
      }),
    ).rejects.toThrow(/not valid/);
    // A different VALID phrase restores a different wallet — never the original.
    const other = await restoreRelayLocalWalletFromMnemonic({
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      method: "passphrase",
      passphrase,
    });
    expect(other.evmAddress).not.toBe(created.evmAddress);
    expect(other.qorAddress).not.toBe(created.qorAddress);
    lockRelayLocalWallet();
  });

  it("refuses to restore when a wallet already exists on this device", async () => {
    const passphrase = "correct horse battery staple relay";
    await createRelayLocalWallet({ method: "passphrase", passphrase });
    const mnemonic = getUnlockedRelayLocalWallet()!.mnemonic!;
    await expect(
      restoreRelayLocalWalletFromMnemonic({ mnemonic, method: "passphrase", passphrase }),
    ).rejects.toThrow(/already exists/);
    lockRelayLocalWallet();
  });

  it("never stores the phrase in plaintext in the restored blob", async () => {
    const passphrase = "correct horse battery staple relay";
    const created = await createRelayLocalWallet({ method: "passphrase", passphrase });
    const mnemonic = getUnlockedRelayLocalWallet()!.mnemonic!;
    await deleteRelayLocalWallet();
    await restoreRelayLocalWalletFromMnemonic({
      mnemonic: `  ${mnemonic.toUpperCase().replace(/ /g, "  ")}  `,
      method: "passphrase",
      passphrase,
    });
    // Messy pasted input (extra spaces, upper case) still restores the same wallet.
    expect(getUnlockedRelayLocalWallet()!.evmAddress).toBe(created.evmAddress);
    const stored = await getLocalWalletBlob("relay-local-wallet-v1");
    const storedText = new TextDecoder().decode(stored!);
    expect(storedText).not.toContain(mnemonic);
    expect(storedText).not.toContain(mnemonic.split(" ")[0]);
    lockRelayLocalWallet();
  });
});
