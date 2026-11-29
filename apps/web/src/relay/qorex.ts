/**
 * QoreX wallet integration — verified against @qorechain/qorex-types@0.1.0
 * (the package's own dist/index.d.ts, read 2026-11-29).
 *
 * Verified facts that shape this module:
 * - QoreX injects `window.qorex` = `{ evm, native, svm }`. It NEVER writes
 *   `window.ethereum`. EIP-6963 rdns is `network.qore.qorex`.
 * - EVM provider (extension 0.3.x) answers ONLY `eth_chainId`,
 *   `eth_accounts`, `eth_requestAccounts` and `wallet_switchEthereumChain`
 *   (which resolves null for the active chain and rejects 4902 otherwise).
 *   EVERY other method — including `eth_sendTransaction`, `personal_sign`
 *   and `eth_signTypedData_v4` — rejects with
 *   "QoreX: EVM method <name> not yet supported" (code 4200 planned).
 *   => A QoreX EVM transaction CANNOT be submitted from a website today.
 *   This module reports that honestly instead of pretending otherwise.
 * - Native provider offers `enable`, `getKey`, `signDirect` (page must
 *   already carry the hybrid ML-DSA-87 layer — a page cannot build it) and
 *   `signAndBroadcast` (the QoreChain path: QoreX adds the hybrid signature).
 *   `signArbitrary` is present but refused ("not yet supported").
 * - Wallet-managed operations are refused from any website: PQC/KEM key
 *   management, encryption (KEM) key, EVM window open/close, authz grants
 *   ("managed by the wallet itself, not by a website").
 * - Only coin-60 accounts can send on the EVM lane; coin-118 gets 4100.
 *   Error codes: 4001 refused, 4100 not authorised / PQC key missing,
 *   4200 unsupported, 4902 unknown chain.
 * - The app cannot switch networks; the user switches in QoreX.
 */
import {
  QORECHAIN_TESTNET_EVM_CHAIN_ID,
  QOREX_DOWNLOAD_URLS,
  QOREX_RDNS,
  discoverQorexEip1193,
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
  QORECHAIN_NATIVE_CHAIN_ID,
  QORECHAIN_REST_URL,
} from "./qorechain";

export { QOREX_DOWNLOAD_URLS, QOREX_RDNS };
export const QOREX_EVM_CHAIN_ID = QORECHAIN_TESTNET_EVM_CHAIN_ID;

export type QorexReadiness =
  | "not-installed"
  | "installed"
  | "evm-connected"
  | "native-connected"
  | "not-ready-evm-tx-unsupported";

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
  /** QoreX 0.3.x cannot submit EVM txs from a website — always false today. */
  evmTxSupported: false;
  /** Native signAndBroadcast capability declared. */
  nativeSignAndBroadcast: boolean;
  /** ML-DSA-87 key registered for the native account (null = not checked). */
  pqcRegistered: boolean | null;
  /** ML-KEM-1024 key registered for the account (null = not checked). */
  kemRegistered: boolean | null;
  /** EVM authorization window live (null = not checked / not applicable). */
  evmWindowLive: boolean | null;
  notes: string[];
}

export const QOREX_NOT_INSTALLED_NOTE =
  "QoreX is not installed in this browser. Install the QoreX extension, then reload this page.";
export const QOREX_EVM_TX_UNSUPPORTED_NOTE =
  "QoreX 0.3.x does not answer eth_sendTransaction from a website (\"QoreX: EVM method eth_sendTransaction not yet supported\"). On-chain RelayRegistry registration from this page is blocked until QoreX ships EVM transaction support. Commitments are recorded in the Relay metadata record instead; see docs/RELAY_PHASE0.md.";
export const QOREX_EVM_WINDOW_NOTE =
  "The EVM authorization window is opened inside QoreX itself, not from a website. Open it in QoreX before any EVM transaction, once QoreX supports submitting one.";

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
  return undefined;
}

export function getQorexNativeProvider(): QorexNativeProvider | undefined {
  try {
    return getQorexNative();
  } catch {
    return undefined;
  }
}

/** EIP-6963 discovery (500 ms default); never trusts a bare window.ethereum. */
export async function discoverQorex(): Promise<QorexEip1193Provider | undefined> {
  try {
    return await discoverQorexEip1193({ timeoutMs: 500 });
  } catch {
    return getQorexEvm();
  }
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
  if (code === 4001 || /user rejected|user denied|refused/i.test(message)) {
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
  capabilities: string[];
}> {
  const native = getQorexNativeProvider();
  if (!native) throw new Error(QOREX_NOT_INSTALLED_NOTE);
  try {
    await native.enable(QORECHAIN_NATIVE_CHAIN_ID);
    const key = await native.getKey(QORECHAIN_NATIVE_CHAIN_ID);
    return {
      address: key.bech32Address,
      pubKeyHex: key.pubKeyHex ?? "",
      capabilities: [...(native.capabilities ?? [])],
    };
  } catch (err) {
    throw new Error(mapQorexError(err).message);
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
      evmTxSupported: false,
      nativeSignAndBroadcast: false,
      pqcRegistered: null,
      kemRegistered: null,
      evmWindowLive: null,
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
  notes.push(QOREX_EVM_TX_UNSUPPORTED_NOTE);
  if (!nativeSignAndBroadcast) notes.push("This QoreX build does not declare native signAndBroadcast.");
  return {
    installed: true,
    readiness: evmAddress ? "evm-connected" : "installed",
    evmAddress,
    evmChainIdHex,
    evmOnDiana,
    nativeCapabilities: capabilities,
    evmTxSupported: false,
    nativeSignAndBroadcast,
    pqcRegistered: null,
    kemRegistered: null,
    evmWindowLive: null,
    notes,
  };
}

/** True when the EVM lane is connected AND on Diana (still not tx-ready: see evmTxSupported). */
export function isQorexEvmConnected(status: QorexStatus): boolean {
  return Boolean(status.evmAddress) && status.evmOnDiana;
}

export { QORECHAIN_EVM_CHAIN_ID };
