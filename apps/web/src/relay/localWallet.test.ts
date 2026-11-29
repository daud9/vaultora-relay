const webcrypto = (globalThis as unknown as {
  process: { getBuiltinModule: (name: string) => { webcrypto: Crypto } };
}).process.getBuiltinModule("node:crypto").webcrypto;
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDB, resetFakeIdb } from "./__tests__/fakeIdb";
import {
  createRelayLocalWallet,
  getStoredRelayLocalWalletInfo,
  getUnlockedRelayLocalWallet,
  lockRelayLocalWallet,
  readWrappedBlobInfo,
  unlockRelayLocalWallet,
  unwrapMaterial,
  wrapMaterial,
  type RelayLocalWalletMaterial,
} from "./localWallet";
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
});
