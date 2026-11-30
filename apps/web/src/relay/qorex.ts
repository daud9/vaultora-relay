/**
 * QoreX wallet integration — verified against @qorechain/qorex-types@0.1.0
 * and the current QoreX docs (docs.qorechain.io/qorex/dapp-integration/,
 * read 2026-11-30).
 *
 * Verified facts that shape this module:
 * - QoreX injects `window.qorex` = `{ evm, native, svm }`. It NEVER writes
 *   `window.ethereum`. EIP-6963 rdns is `network.qore.qorex`.
 * - Current builds (app 1.2.5 / extension 0.4.5) ANSWER `eth_sendTransaction`,
 *   `personal_sign` and `eth_signTypedData_v4` on the EVM lane — the Phase 0
 *   premise that every other method rejects "not yet supported" is obsolete.
 *   Whether a given installed build answers them is OBSERVED, never assumed
 *   from a version string: `evmTxSupported` is `boolean | null`, null until
 *   an EVM transaction has actually been attempted and the provider's
 *   answer recorded. A user rejection leaves it null — refusing says
 *   nothing about support.
 * - EVM transactions are admitted only with a registered ML-DSA-87 key and
 *   an authorization window. QoreX opens the per-transaction window itself
 *   (value + max fee limit, ~10 min); a dApp cannot open a window
 *   programmatically. Only coin-60 accounts can send on the EVM lane;
 *   coin-118 gets 4100. The native `getKey` algorithm
 *   ("ethsecp256k1" = coin-60, "secp256k1" = coin-118) is how coin type
 *   is detected.
 * - `eth_getTransactionReceipt` is NOT answered by the QoreX EVM provider
 *   (nor by the official mock) — receipt polling goes direct JSON-RPC to
 *   the Diana EVM RPC, never through the provider.
 * - The official mock (@qorechain/qorex-wallet-mock 0.1.0) announces
 *   rdns `network.qore.qorex.mock`, NOT the real rdns, so discovery only
 *   accepts it when `allowMock` is set (tests). Mock success is NOT proof
 *   of real-wallet compatibility: the mock signs with a test key and
 *   broadcasts to a stubbed RPC. The mock's `current` profile refuses EVM
 *   signing ("not yet supported"); its `planned` profile is the closer
 *   match to current QoreX builds.
 * - Native provider offers `enable`, `getKey`, `signDirect` (page must
 *   already carry the hybrid ML-DSA-87 layer — a page cannot build it)
 *   and `signAndBroadcast` (the QoreChain path: QoreX adds the hybrid
 *   signature). `signArbitrary` is present but refused.
 * - Wallet-managed operations are refused from any website: PQC/KEM key
 *   management, encryption (KEM) key, EVM window open/close, authz grants.
 * - Error codes: 4001 refused, 4100 not authorised / PQC key missing,
 *   4200 unsupported, 4902 unknown chain. The mock's rejection throws
 *   "QoreX: signature rejected" with NO code, so error mapping matches
 *   message text as well as codes.
 * - The app cannot switch networks; the user switches in QoreX.
 *   `wallet_switchEthereumChain` to anything but a signed chain answers
 *   4902; switching to the other QoreChain network answers 4100.
 *
 * SDK note (checked 2026-11-30, @qorechain/sdk@0.14.0 / @qorechain/evm
 * @0.14.0, npm latest verified): the SDK's EVM path is viem-based and
 * `getEvmWalletClient({ provider })` CAN wrap the injected QoreX
 * provider, but `writeContract` still submits via the same
 * `eth_sendTransaction` provider call — it adds viem typing, gas
 * estimation and error decoding, not a new capability. Adopting it
 * would pull the cosmjs + viem tree into the app for no gain in this
 * pass, so Relay stays on raw provider calls + capability detection.
 * Candidates for a later pass: `decodeEvmError` (custom-error decoding
 * for RelayRegistry reverts) and `deployContract` (registry deployment).
 */
import {
  QORECHAIN_TESTNET_EVM_CHAIN_ID,
  QOREX_DOWNLOAD_URLS,
  QOREX_MOCK_RDNS,
  QOREX_RDNS,
  findQorexEip1193,
  getQorexNative,
  hasCapability,
  isQorexInstalled,
  isQorexUnsupportedMethodError,
  isQorexUnrecognizedChainError,
} from "@qorechain/qorex-types";
import type {
  QorexEip1193Provider,
  QorexNativeProvider,
} from "@qorechain/qorex-types";
import { fetchEvmWindow, fetchPqKeyStatus } from "@qorechain/qoresign/network";
import { fetchKemKey } from "@qorechain/qoreseal/network";
import {
  QORECHAIN_EVM_CHAIN_ID,
  QORECHAIN_EVM_CHAIN_ID_HEX,
  QORECHAIN_EVM_RPC_URL,
  QORECHAIN_NATIVE_CHAIN_ID,
  QORECHAIN_REST_URL,
} from "./qorechain";

export { QOREX_DOWNLOAD_URLS, QOREX_MOCK_RDNS, QOREX_RDNS };
export const QOREX_EVM_CHAIN_ID = QORECHAIN_TESTNET_EVM_CHAIN_ID;

export type QorexReadiness =
  | "not-installed"
  | "installed"
  | "evm-connected"
  | "native-connected";

export interface QorexStatus {
  installed: boolean;
  /** window.qorex present (either lane). */
  readiness: QorexReadiness;
  evmAddress?: string;
  nativeAddress?: string;
  evmChainIdHex?: string;
  /** True when the EVM lane reports Diana (9800). */
  evmOnDiana: boolean;
  nativeCapabilities: string[];
  /**
   * Whether the EVM lane answered `eth_sendTransaction`. null = no EVM
   * transaction has been attempted yet, so nothing has been observed.
   * true = a transaction was submitted; false = the provider refused
   * the method (4200 / "not yet supported"). A user rejection leaves
   * this null: refusing says nothing about support. Never derived from
   * a version string.
   */
  evmTxSupported: boolean | null;
  /** Native signAndBroadcast capability declared. */
  nativeSignAndBroadcast: boolean;
  /** ML-DSA-87 key registered for the native account (null = not checked). */
  pqcRegistered: boolean | null;
  /** ML-KEM-1024 key registered for the account (null = not checked). */
  kemRegistered: boolean | null;
  /** EVM authorization window live (null = not checked / not applicable). */
  evmWindowLive: boolean | null;
  /** Native key algorithm ("ethsecp256k1" = coin-60, "secp256k1" = coin-118); null = not checked. */
  nativeKeyAlgo: string | null;
  /** Coin type of the native account, from the key algorithm; null = unknown. */
  coinType: 60 | 118 | null;
  notes: string[];
}

export const QOREX_NOT_INSTALLED_NOTE =
  "QoreX is not installed in this browser. Install the QoreX extension, then reload this page.";
export const QOREX_EVM_TX_UNTESTED_NOTE =
  "No EVM transaction has been submitted from this page yet, so whether this QoreX build answers eth_sendTransaction is untested. The first transaction attempt records what the provider actually does.";
export const QOREX_EVM_WINDOW_NOTE =
  "The EVM authorization window is opened inside QoreX itself, not from a website. QoreX opens a per-transaction window when a transaction is submitted; open it in QoreX first if it asks.";

export function qorexInstalled(): boolean {
  try {
    return isQorexInstalled();
  } catch {
    return typeof window !== "undefined" && Boolean(window.qorex);
  }
}

export function getQorexEvm(): QorexEip1193Provider | undefined {
  if (typeof window === "undefined") return undefined;
  const q = window.qorex;
  if (q?.evm && typeof q.evm.request === "function") return q.evm;
  try {
    return findQorexEip1193();
  } catch {
    return undefined;
  }
}

export function getQorexNativeProvider(): QorexNativeProvider | undefined {
  try {
    return getQorexNative();
  } catch {
    return undefined;
  }
}

export interface DiscoverQorexOptions {
  /** How long to wait for a late announcement, in milliseconds. Default 500. */
  timeoutMs?: number;
  /** Also accept the official mock's rdns (`network.qore.qorex.mock`). Tests only. */
  allowMock?: boolean;
}

/**
 * EIP-6963 discovery: listen for `eip6963:announceProvider`, dispatch
 * `eip6963:requestProvider`, and resolve the provider whose `info.rdns`
 * is `network.qore.qorex` (or the mock rdns when `allowMock` is set).
 * Falls back to `window.qorex.evm`. Never trusts a bare
 * `window.ethereum`: QoreX never writes it, and another wallet's
 * provider is not QoreX.
 *
 * EIP-6963 announcements are not authenticated: any extension can claim
 * an rdns. Treat the result as "a provider that says it is QoreX".
 */
export async function discoverQorex(
  options: DiscoverQorexOptions = {},
): Promise<QorexEip1193Provider | undefined> {
  if (typeof window === "undefined") return undefined;
  const timeoutMs = options.timeoutMs ?? 500;
  const accepted = new Set<string>([QOREX_RDNS]);
  if (options.allowMock) accepted.add(QOREX_MOCK_RDNS);
  return new Promise((resolve) => {
    let done = false;
    const onAnnounce = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        | { info?: { rdns?: string }; provider?: QorexEip1193Provider }
        | undefined;
      if (detail?.info?.rdns && accepted.has(detail.info.rdns) && detail.provider) {
        finish(detail.provider);
      }
    };
    const finish = (provider: QorexEip1193Provider | undefined) => {
      if (done) return;
      done = true;
      window.removeEventListener("eip6963:announceProvider", onAnnounce);
      resolve(provider);
    };
    window.addEventListener("eip6963:announceProvider", onAnnounce);
    window.dispatchEvent(new CustomEvent("eip6963:requestProvider"));
    // QoreX announces synchronously; the timeout only covers late announcers.
    window.setTimeout(() => finish(getQorexEvm()), timeoutMs);
  });
}

export interface QorexErrorInfo {
  code?: number;
  kind:
    | "user-refused"
    | "not-authorised"
    | "unsupported-method"
    | "unknown-chain"
    | "not-installed"
    | "other";
  message: string;
}

/** Map a QoreX / EIP-1193 failure to a stable kind + human message. */
export function mapQorexError(error: unknown): QorexErrorInfo {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? Number((error as { code: unknown }).code)
      : undefined;
  // The mock (and some builds) reject with "QoreX: signature rejected"
  // and NO code — match the message text, not only 4001.
  if (code === 4001 || /user rejected|user denied|signature rejected|refused/i.test(message)) {
    return { code: 4001, kind: "user-refused", message: "You refused the request in QoreX." };
  }
  if (code === 4100 || /not authorised|pqc key missing|4100/i.test(message)) {
    return {
      code: 4100,
      kind: "not-authorised",
      message:
        "QoreX reports the account is not authorised for this lane (missing PQC key registration or a coin-118 account on the EVM lane). Register the PQC key in QoreX and use a coin-60 account.",
    };
  }
  if (isQorexUnsupportedMethodError(error) || code === 4200) {
    return {
      code: 4200,
      kind: "unsupported-method",
      message:
        "QoreX does not support this method from a website yet. No transaction was sent.",
    };
  }
  if (isQorexUnrecognizedChainError(error) || code === 4902) {
    return {
      code: 4902,
      kind: "unknown-chain",
      message:
        "QoreX does not recognise this chain. Switch to the QoreChain Diana testnet inside QoreX; the app cannot switch networks for you.",
    };
  }
  return { code, kind: "other", message: message || "QoreX returned an unknown error." };
}

/** True when an error means "the provider does not answer this method" (observed, not assumed). */
export function isQorexMethodUnsupported(error: unknown): boolean {
  return mapQorexError(error).kind === "unsupported-method";
}

/** Connect the EVM lane: eth_requestAccounts, then verify chain id is Diana. */
export async function connectQorexEvm(): Promise<{
  address: string;
  chainIdHex: string;
  onDiana: boolean;
}> {
  const evm = getQorexEvm() ?? (await discoverQorex());
  if (!evm) throw new Error(QOREX_NOT_INSTALLED_NOTE);
  let accounts: unknown;
  try {
    accounts = await evm.request({ method: "eth_requestAccounts" });
  } catch (err) {
    throw new Error(mapQorexError(err).message);
  }
  if (!Array.isArray(accounts) || typeof accounts[0] !== "string" || !accounts[0]) {
    throw new Error("QoreX did not return an account.");
  }
  let chainIdHex = "";
  try {
    chainIdHex = String(await evm.request({ method: "eth_chainId" }));
  } catch {
    chainIdHex = "";
  }
  return {
    address: accounts[0],
    chainIdHex,
    onDiana: chainIdHex.toLowerCase() === QORECHAIN_EVM_CHAIN_ID_HEX,
  };
}

/** Connect the native lane: enable + getKey for qorechain-diana. */
export async function connectQorexNative(): Promise<{
  address: string;
  pubKeyHex: string;
  algo: string;
  coinType: 60 | 118 | null;
  capabilities: string[];
}> {
  const native = getQorexNativeProvider();
  if (!native) throw new Error(QOREX_NOT_INSTALLED_NOTE);
  try {
    await native.enable(QORECHAIN_NATIVE_CHAIN_ID);
    const key = await native.getKey(QORECHAIN_NATIVE_CHAIN_ID);
    const algo = key.algo ?? "";
    // getKey reports the key algorithm: "ethsecp256k1" is a coin-60
    // account (EVM-lane capable), "secp256k1" is coin-118 (EVM lane
    // answers 4100). The mock hardcodes "secp256k1", so coin-type
    // detection cannot be tested against the mock.
    const coinType = algo === "ethsecp256k1" ? 60 : algo === "secp256k1" ? 118 : null;
    return {
      address: key.bech32Address,
      pubKeyHex: key.pubKeyHex ?? "",
      algo,
      coinType,
      capabilities: [...(native.capabilities ?? [])],
    };
  } catch (err) {
    throw new Error(mapQorexError(err).message);
  }
}

/**
 * Ask QoreX to switch the EVM lane to Diana. The app cannot switch
 * networks itself — this only asks, and QoreX may refuse (4902 for an
 * unknown chain, 4100 when switching to the other QoreChain network).
 */
export async function requestQorexChainSwitch(
  chainIdHex: string = QORECHAIN_EVM_CHAIN_ID_HEX,
): Promise<void> {
  const evm = getQorexEvm() ?? (await discoverQorex());
  if (!evm) throw new Error(QOREX_NOT_INSTALLED_NOTE);
  try {
    await evm.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainIdHex }] });
  } catch (err) {
    throw new Error(mapQorexError(err).message);
  }
}

/** Subscribe to EVM account / chain changes; returns an unsubscribe function. */
export function watchQorexEvm(
  provider: QorexEip1193Provider,
  handlers: {
    onAccountsChanged?: (accounts: string[]) => void;
    onChainChanged?: (chainIdHex: string) => void;
    onDisconnect?: (error: unknown) => void;
  },
): () => void {
  const listeners: Array<[string, (...args: unknown[]) => void]> = [];
  const on = provider.on;
  const remove = provider.removeListener;
  if (typeof on === "function") {
    if (handlers.onAccountsChanged) {
      const fn = (accounts: unknown) => {
        if (Array.isArray(accounts)) {
          handlers.onAccountsChanged?.(accounts.filter((a): a is string => typeof a === "string"));
        }
      };
      on("accountsChanged", fn);
      listeners.push(["accountsChanged", fn]);
    }
    if (handlers.onChainChanged) {
      const fn = (chainId: unknown) => handlers.onChainChanged?.(String(chainId));
      on("chainChanged", fn);
      listeners.push(["chainChanged", fn]);
    }
    if (handlers.onDisconnect) {
      const fn = (error: unknown) => handlers.onDisconnect?.(error);
      on("disconnect", fn);
      listeners.push(["disconnect", fn]);
    }
  }
  return () => {
    if (typeof remove === "function") {
      for (const [event, fn] of listeners) remove(event, fn);
    }
  };
}

/**
 * Disconnect the app from QoreX: drop the app's reference and listeners.
 * EIP-1193 has no provider disconnect — QoreX stays authorized until the
 * user revokes the site inside QoreX. The app must treat the next
 * `eth_accounts` read as the source of truth.
 */
export function disconnectQorex(unsubscribe?: () => void): void {
  unsubscribe?.();
}

/** EVM transaction parameters, passed through to the provider as given. */
export interface QorexEvmTransaction {
  from: string;
  to?: string;
  value?: string;
  data?: string;
  gas?: string;
  gasPrice?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  nonce?: string;
  chainId?: string;
}

export interface QorexTxResult {
  /** Transaction hash returned by the provider. */
  hash: string;
}

/**
 * Submit an EVM transaction through QoreX (`eth_sendTransaction`).
 * QoreX opens its per-transaction authorization window itself; the app
 * cannot open one programmatically. On success the provider has
 * answered the method — record `evmTxSupported: true`. On a
 * 4200 / "not yet supported" refusal record `false`. A user rejection
 * records nothing. The caller owns that recording; see
 * `recordQorexTxObservation`.
 *
 * No transaction is faked: a refusal or a missing provider throws.
 */
export async function sendQorexTransaction(
  tx: QorexEvmTransaction,
  provider?: QorexEip1193Provider,
): Promise<QorexTxResult> {
  const evm = provider ?? getQorexEvm() ?? (await discoverQorex());
  if (!evm) throw new Error(QOREX_NOT_INSTALLED_NOTE);
  try {
    const hash = await evm.request({ method: "eth_sendTransaction", params: [tx] });
    if (typeof hash !== "string" || !hash) {
      throw new Error("QoreX did not return a transaction hash.");
    }
    return { hash };
  } catch (err) {
    throw new Error(mapQorexError(err).message);
  }
}

/**
 * Record what an EVM transaction attempt observed: true when the
 * provider submitted it, false when it refused the method, null
 * (unchanged) for a user rejection or any other failure.
 */
export function recordQorexTxObservation(
  status: QorexStatus,
  outcome: "submitted" | "unsupported" | "other",
): QorexStatus {
  if (outcome === "submitted") return { ...status, evmTxSupported: true };
  if (outcome === "unsupported") return { ...status, evmTxSupported: false };
  return status;
}

/** Sign a message with the EVM lane (`personal_sign`). */
export async function signQorexMessage(
  message: string,
  address: string,
  provider?: QorexEip1193Provider,
): Promise<string> {
  const evm = provider ?? getQorexEvm() ?? (await discoverQorex());
  if (!evm) throw new Error(QOREX_NOT_INSTALLED_NOTE);
  try {
    const sig = await evm.request({
      method: "personal_sign",
      params: [message, address],
    });
    if (typeof sig !== "string" || !sig) throw new Error("QoreX did not return a signature.");
    return sig;
  } catch (err) {
    throw new Error(mapQorexError(err).message);
  }
}

/** Sign EIP-712 typed data with the EVM lane (`eth_signTypedData_v4`). */
export async function signQorexTypedData(
  typedData: unknown,
  address: string,
  provider?: QorexEip1193Provider,
): Promise<string> {
  const evm = provider ?? getQorexEvm() ?? (await discoverQorex());
  if (!evm) throw new Error(QOREX_NOT_INSTALLED_NOTE);
  try {
    const sig = await evm.request({
      method: "eth_signTypedData_v4",
      params: [address, typedData],
    });
    if (typeof sig !== "string" || !sig) throw new Error("QoreX did not return a signature.");
    return sig;
  } catch (err) {
    throw new Error(mapQorexError(err).message);
  }
}

export interface QorexReceipt {
  transactionHash: string;
  blockNumber: number;
  status: "0x1" | "0x0" | string;
  gasUsed?: string;
}

/**
 * Wait for a transaction receipt by polling `eth_getTransactionReceipt`
 * DIRECTLY against the Diana EVM RPC — never through the QoreX provider,
 * which does not answer it (neither does the official mock).
 */
export async function waitForQorexReceipt(
  txHash: string,
  options: {
    rpcUrl?: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    pollIntervalMs?: number;
  } = {},
): Promise<QorexReceipt> {
  const rpcUrl = options.rpcUrl ?? QORECHAIN_EVM_RPC_URL;
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const started = Date.now();
  for (;;) {
    const res = await fetchFn(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getTransactionReceipt",
        params: [txHash],
      }),
    });
    if (!res.ok) throw new Error(`Diana RPC answered HTTP ${res.status}.`);
    const body = (await res.json()) as {
      result?: {
        transactionHash?: string;
        blockNumber?: string;
        status?: string;
        gasUsed?: string;
      } | null;
    };
    if (body.result?.transactionHash) {
      return {
        transactionHash: body.result.transactionHash,
        blockNumber: body.result.blockNumber ? parseInt(body.result.blockNumber, 16) : 0,
        status: body.result.status ?? "0x0",
        gasUsed: body.result.gasUsed,
      };
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`No receipt for ${txHash} after ${timeoutMs} ms. The transaction may still confirm; check the explorer.`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

export interface ChainKeyStatus {
  pqcRegistered: boolean;
  kemRegistered: boolean;
  evmWindowLive: boolean | null;
  evmWindow?: {
    found: boolean;
    live: boolean;
    remainingTxs: string;
    remainingBlocks: string;
  };
}

/**
 * Read PQC/KEM registration + EVM window from the Diana REST API.
 * Read-only: these endpoints report state; registration itself is
 * wallet-managed and cannot be driven from the website.
 */
export async function fetchChainKeyStatus(
  address: string,
  restUrl: string = QORECHAIN_REST_URL,
  fetchFn: typeof fetch = fetch,
): Promise<ChainKeyStatus> {
  const [pq, kem] = await Promise.all([
    fetchPqKeyStatus({ rest: restUrl, address, fetch: fetchFn as never }).catch(() => null),
    fetchKemKey({ rest: restUrl, address, fetch: fetchFn as never }).catch(() => null),
  ]);
  let evmWindow: ChainKeyStatus["evmWindow"];
  let evmWindowLive: boolean | null = null;
  try {
    const w = await fetchEvmWindow({ rest: restUrl, address, fetch: fetchFn as never });
    evmWindowLive = w.found && w.live;
    evmWindow = {
      found: w.found,
      live: w.live,
      remainingTxs: w.remainingTxs.toString(),
      remainingBlocks: w.remainingBlocks.toString(),
    };
  } catch {
    evmWindowLive = null;
  }
  return {
    pqcRegistered: Boolean(pq?.registered),
    kemRegistered: Boolean(kem?.registered),
    evmWindowLive,
    evmWindow,
  };
}

/** Probe the installed QoreX and build an honest status (no tx attempted). */
export async function probeQorexStatus(): Promise<QorexStatus> {
  const notes: string[] = [];
  if (!qorexInstalled()) {
    return {
      installed: false,
      readiness: "not-installed",
      evmOnDiana: false,
      nativeCapabilities: [],
      evmTxSupported: null,
      nativeSignAndBroadcast: false,
      pqcRegistered: null,
      kemRegistered: null,
      evmWindowLive: null,
      nativeKeyAlgo: null,
      coinType: null,
      notes: [QOREX_NOT_INSTALLED_NOTE],
    };
  }
  const native = getQorexNativeProvider();
  const capabilities = native ? [...(native.capabilities ?? [])] : [];
  const nativeSignAndBroadcast = hasCapability(native, "signAndBroadcast");
  const evm = getQorexEvm();
  let evmAddress: string | undefined;
  let evmChainIdHex: string | undefined;
  let evmOnDiana = false;
  if (evm) {
    try {
      const accounts = (await evm.request({ method: "eth_accounts" })) as unknown;
      if (Array.isArray(accounts) && typeof accounts[0] === "string") evmAddress = accounts[0];
      evmChainIdHex = String(await evm.request({ method: "eth_chainId" }));
      evmOnDiana = evmChainIdHex.toLowerCase() === QORECHAIN_EVM_CHAIN_ID_HEX;
    } catch {
      // Locked / not connected: eth_accounts answers [] and eth_chainId still answers.
    }
  }
  if (!evmOnDiana) notes.push("QoreX is not on the Diana testnet EVM (chain 9800). Switch networks inside QoreX.");
  notes.push(QOREX_EVM_TX_UNTESTED_NOTE);
  if (!nativeSignAndBroadcast) notes.push("This QoreX build does not declare native signAndBroadcast.");
  return {
    installed: true,
    readiness: evmAddress ? "evm-connected" : "installed",
    evmAddress,
    evmChainIdHex,
    evmOnDiana,
    nativeCapabilities: capabilities,
    evmTxSupported: null,
    nativeSignAndBroadcast,
    pqcRegistered: null,
    kemRegistered: null,
    evmWindowLive: null,
    nativeKeyAlgo: null,
    coinType: null,
    notes,
  };
}

/** True when the EVM lane is connected AND on Diana (tx support is observed separately). */
export function isQorexEvmConnected(status: QorexStatus): boolean {
  return Boolean(status.evmAddress) && status.evmOnDiana;
}

export { QORECHAIN_EVM_CHAIN_ID };
