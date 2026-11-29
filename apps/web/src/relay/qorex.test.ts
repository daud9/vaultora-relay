import { describe, expect, it } from "vitest";
import { mapQorexError, probeQorexStatus, qorexInstalled } from "./qorex";
import { checkDianaChain, QORECHAIN_EVM_CHAIN_ID } from "./qorechain";
import {
  relayWalletFromLocal,
  relayWalletFromQorex,
  relayWalletFromStellarPasskey,
} from "./walletAdapter";

describe("QoreX error mapping", () => {
  it("maps 4001 to user-refused", () => {
    const err = Object.assign(new Error("user rejected"), { code: 4001 });
    expect(mapQorexError(err).kind).toBe("user-refused");
  });
  it("maps 4100 to not-authorised", () => {
    const err = Object.assign(new Error("4100 not authorised"), { code: 4100 });
    expect(mapQorexError(err).kind).toBe("not-authorised");
  });
  it("maps the QoreX unsupported-method message to unsupported-method", () => {
    expect(
      mapQorexError(new Error("QoreX: EVM method eth_sendTransaction not yet supported")).kind,
    ).toBe("unsupported-method");
  });
  it("maps 4902 to unknown-chain", () => {
    const err = Object.assign(new Error("QoreX: unrecognized chain 0x1"), { code: 4902 });
    expect(mapQorexError(err).kind).toBe("unknown-chain");
  });
});

describe("QoreX detection without the extension", () => {
  it("reports not installed in this environment", async () => {
    expect(qorexInstalled()).toBe(false);
    const status = await probeQorexStatus();
    expect(status.installed).toBe(false);
    expect(status.readiness).toBe("not-installed");
    expect(status.evmTxSupported).toBe(false);
  });
});

describe("Relay wallet adapter honesty", () => {
  it("never reports a passkey local wallet as transaction-ready", () => {
    const wallet = relayWalletFromLocal({
      evmAddress: "0x1111111111111111111111111111111111111111",
      qorAddress: "qor1test",
      svmAddress: "TestSvm",
      wrapping: "passphrase",
      createdAt: new Date().toISOString(),
    });
    expect(wallet.transactionReady).toBe(false);
    expect(wallet.capabilities.canSubmitEvmTx).toBe(false);
    expect(wallet.capabilities.canSubmitNativeTx).toBe(false);
    expect(wallet.readiness).toMatch(/cannot submit QoreChain transactions/);
  });
  it("never reports a Stellar passkey wallet as QoreChain transaction-ready", () => {
    const wallet = relayWalletFromStellarPasskey("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
    expect(wallet.transactionReady).toBe(false);
    expect(wallet.capabilities.canSubmitEvmTx).toBe(false);
  });
  it("never reports QoreX as EVM transaction-ready, even when connected on Diana", () => {
    const wallet = relayWalletFromQorex({
      installed: true,
      readiness: "evm-connected",
      evmAddress: "0x2222222222222222222222222222222222222222",
      nativeAddress: "qor1test",
      evmChainIdHex: "0x2648",
      evmOnDiana: true,
      nativeCapabilities: ["signAndBroadcast"],
      evmTxSupported: false,
      nativeSignAndBroadcast: true,
      pqcRegistered: true,
      kemRegistered: true,
      evmWindowLive: true,
      notes: [],
    });
    expect(wallet).not.toBeNull();
    expect(wallet!.transactionReady).toBe(false);
    expect(wallet!.capabilities.canSubmitEvmTx).toBe(false);
  });
});

describe("Diana chain check", () => {
  it("accepts chain 9800 and rejects other chains (mocked RPC)", async () => {
    const fetchOk = (async () => ({
      ok: true,
      json: async () => [
        { id: 1, result: "0x2648" },
        { id: 2, result: "0xa76d29" },
      ],
    })) as unknown as typeof fetch;
    const ok = await checkDianaChain("https://evm-testnet.qore.host", fetchOk);
    expect(ok.ok).toBe(true);
    expect(ok.chainId).toBe(QORECHAIN_EVM_CHAIN_ID);
    expect(ok.blockNumber).toBe(0xa76d29);
    const fetchWrong = (async () => ({
      ok: true,
      json: async () => [
        { id: 1, result: "0x1" },
        { id: 2, result: "0x1" },
      ],
    })) as unknown as typeof fetch;
    const bad = await checkDianaChain("https://evm-testnet.qore.host", fetchWrong);
    expect(bad.ok).toBe(false);
  });
});
