/**
 * QoreChain Diana testnet constants — verified live 2026-11-29.
 *
 * - EVM RPC `eth_chainId` returned `0x2648` (9800) from
 *   https://evm-testnet.qore.host on 2026-11-29.
 * - Native chain id `qorechain-diana`; explorer https://explore.qore.network.
 * - Faucet https://dashboard.qorechain.io/faucet (100 QOR / 24h, sign-in
 *   required).
 *
 * Env overrides are names only (no secrets): VITE_QORECHAIN_EVM_RPC_URL,
 * VITE_QORECHAIN_REST_URL, VITE_QORECHAIN_EXPLORER_URL.
 */
export const QORECHAIN_DIAGNOSTICS = {
  network: "qorechain-diana",
  evmChainId: 9800,
  evmChainIdHex: "0x2648",
  nativeChainId: "qorechain-diana",
  evmRpcUrl: "https://evm-testnet.qore.host",
  restUrl: "https://api-testnet.qore.host",
  consensusRpcUrl: "https://rpc-testnet.qore.host",
  explorerUrl: "https://explore.qore.network",
  faucetUrl: "https://dashboard.qorechain.io/faucet",
} as const;

export const QORECHAIN_EVM_CHAIN_ID = 9800;
export const QORECHAIN_EVM_CHAIN_ID_HEX = "0x2648";
export const QORECHAIN_NATIVE_CHAIN_ID = "qorechain-diana";
export const QORECHAIN_EVM_RPC_URL =
  import.meta.env.VITE_QORECHAIN_EVM_RPC_URL?.trim() ||
  QORECHAIN_DIAGNOSTICS.evmRpcUrl;
export const QORECHAIN_REST_URL =
  import.meta.env.VITE_QORECHAIN_REST_URL?.trim() ||
  QORECHAIN_DIAGNOSTICS.restUrl;
export const QORECHAIN_EXPLORER_URL =
  import.meta.env.VITE_QORECHAIN_EXPLORER_URL?.trim() ||
  QORECHAIN_DIAGNOSTICS.explorerUrl;
export const QORECHAIN_FAUCET_URL = QORECHAIN_DIAGNOSTICS.faucetUrl;

/** RelayRegistry contract address on Diana. Empty until Daud deploys it. */
export const RELAY_REGISTRY_ADDRESS =
  import.meta.env.VITE_RELAY_REGISTRY_ADDRESS?.trim() || "";

export function explorerTxUrl(hash: string): string {
  return `${QORECHAIN_EXPLORER_URL}/tx/${hash}`;
}
export function explorerAddressUrl(address: string): string {
  return `${QORECHAIN_EXPLORER_URL}/address/${address}`;
}

export interface LiveChainCheck {
  ok: boolean;
  chainIdHex?: string;
  chainId?: number;
  blockNumber?: number;
  error?: string;
}

/** Live check: `eth_chainId` + `eth_blockNumber` against the Diana EVM RPC. */
export async function checkDianaChain(
  rpcUrl: string = QORECHAIN_EVM_RPC_URL,
  fetchFn: typeof fetch = fetch,
): Promise<LiveChainCheck> {
  try {
    const res = await fetchFn(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] },
        { jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] },
      ]),
    });
    if (!res.ok) return { ok: false, error: `RPC HTTP ${res.status}` };
    const body = (await res.json()) as Array<{
      id: number;
      result?: string;
      error?: { message?: string };
    }>;
    const chain = body.find((r) => r.id === 1);
    const block = body.find((r) => r.id === 2);
    if (chain?.error) return { ok: false, error: chain.error.message };
    const chainIdHex = chain?.result ?? "";
    const chainId = chainIdHex ? parseInt(chainIdHex, 16) : NaN;
    if (chainId !== QORECHAIN_EVM_CHAIN_ID) {
      return {
        ok: false,
        chainIdHex,
        chainId,
        error: `Unexpected chain id ${chainIdHex} (expected ${QORECHAIN_EVM_CHAIN_ID_HEX})`,
      };
    }
    return {
      ok: true,
      chainIdHex,
      chainId,
      blockNumber: block?.result ? parseInt(block.result, 16) : undefined,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** SHA-256 hex of bytes via WebCrypto (commitments; no extra dependency). */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data as BufferSource);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Commitment stored for a sealed envelope: SHA-256 of the envelope bytes. */
export async function envelopeCommitment(envelope: Uint8Array): Promise<string> {
  return `sha256:${await sha256Hex(envelope)}`;
}
