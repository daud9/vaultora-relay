/**
 * Common Relay wallet interface — the rest of Relay depends on this, never
 * directly on one wallet implementation.
 *
 * Kinds:
 * - `passkey-relay-local`: Relay local wallet (Path A fallback). Created by
 *   passkey onboarding + email OTP, key wrapped by PRF/passphrase. NOT a
 *   QoreChain hybrid signer; CANNOT submit QoreChain transactions.
 * - `qorex`: QoreX connected (Path B). Native lane can signAndBroadcast
 *   Cosmos messages. The EVM lane CAN submit transactions from a website
 *   in current QoreX builds (extension 0.4.5 / app 1.2.5) — but only
 *   `evmTxSupported === true` (an EVM transaction was actually observed
 *   to succeed) makes `canSubmitEvmTx` true. `null` means untested, and
 *   the UI must say so instead of claiming support.
 * - `stellar-passkey`: the existing VAULTORA Stellar passkey smart account
 *   (preserved, unchanged). It is a Stellar wallet, not a QoreChain wallet;
 *   `canSubmitQoreChainTx` is false.
 */
import type { QorexStatus } from "./qorex";
import { QORECHAIN_EVM_CHAIN_ID, QORECHAIN_NATIVE_CHAIN_ID } from "./qorechain";
import type { RelayLocalWalletPublic } from "./localWallet";

export type RelayWalletKind = "passkey-relay-local" | "qorex" | "stellar-passkey";

export interface RelayWalletCapabilities {
  /** Can sign a QoreSeal recipient card with local keys (local wallet only). */
  canSignRecipientCard: boolean;
  /** Can submit a native-lane QoreChain tx via QoreX signAndBroadcast. */
  canSubmitNativeTx: boolean;
  /** Can submit an EVM-lane tx from this page. True only when an EVM tx was observed to succeed. */
  canSubmitEvmTx: boolean;
  /** Can open/decrypt documents addressed to this identity (has seal keys). */
  canDecryptRelayDocuments: boolean;
  /** PQC key registered on chain for this account (null = unknown). */
  pqcRegistered: boolean | null;
  /** KEM key registered on chain for this account (null = unknown). */
  kemRegistered: boolean | null;
  /** EVM authorization window live (null = unknown / not applicable). */
  evmWindowLive: boolean | null;
}

export interface RelayWallet {
  kind: RelayWalletKind;
  /** Display label, e.g. "Relay local wallet" / "QoreX". */
  label: string;
  /** Primary address: 0x… for the local wallet, qor1…/0x… for QoreX. */
  address: string;
  evmAddress: string | null;
  qorAddress: string | null;
  network: string;
  capabilities: RelayWalletCapabilities;
  /** Human-readable readiness; never claims transaction-ready when it is not. */
  readiness: string;
  /** True only when a QoreChain transaction can actually be submitted now. */
  transactionReady: boolean;
}

export const RELAY_LOCAL_WALLET_LABEL = "Relay local wallet";
export const RELAY_LOCAL_WALLET_LIMIT_NOTE =
  "Relay local wallet — not a QoreChain hybrid signer; QoreChain transactions require QoreX. It can encrypt, decrypt and store Relay documents, but it cannot register commitments on chain.";
export const STELLAR_PASSKEY_LIMIT_NOTE =
  "Stellar passkey smart account — a Stellar wallet, not a QoreChain wallet. It can receive Relay documents addressed to its QoreSeal identity, but it cannot submit QoreChain transactions.";

export function relayWalletFromLocal(
  info: RelayLocalWalletPublic,
): RelayWallet {
  return {
    kind: "passkey-relay-local",
    label: RELAY_LOCAL_WALLET_LABEL,
    address: info.evmAddress,
    evmAddress: info.evmAddress,
    qorAddress: info.qorAddress,
    network: QORECHAIN_NATIVE_CHAIN_ID,
    capabilities: {
      canSignRecipientCard: true,
      canSubmitNativeTx: false,
      canSubmitEvmTx: false,
      canDecryptRelayDocuments: true,
      pqcRegistered: false,
      kemRegistered: false,
      evmWindowLive: false,
    },
    readiness:
      "Relay local wallet created. It can encrypt and decrypt documents, but it cannot submit QoreChain transactions.",
    transactionReady: false,
  };
}

export function relayWalletFromQorex(status: QorexStatus): RelayWallet | null {
  const address = status.nativeAddress ?? status.evmAddress;
  if (!address) return null;
  const onDiana = status.evmOnDiana;
  // EVM submission is claimed ONLY on observation: a transaction was
  // submitted from this page and the provider answered it. A coin-118
  // account can never use the EVM lane, and an unregistered PQC key
  // means QoreX will refuse — both veto even an observed success.
  const evmObserved = status.evmTxSupported === true;
  const canSubmitEvmTx =
    onDiana && evmObserved && status.coinType !== 118 && status.pqcRegistered !== false;
  const canSubmitNativeTx = status.nativeSignAndBroadcast && onDiana;
  let readiness: string;
  if (!onDiana) {
    readiness = "QoreX connected, but not on the Diana testnet. Switch networks inside QoreX.";
  } else if (status.coinType === 118) {
    readiness =
      "QoreX connected on Diana, but this account is coin-118 and cannot use the EVM lane. Switch to a coin-60 account in QoreX.";
  } else if (status.pqcRegistered === false) {
    readiness =
      "QoreX connected on Diana, but the ML-DSA-87 (PQC) key is not registered for this account. QoreX will refuse EVM transactions until it is registered in QoreX.";
  } else if (status.evmTxSupported === true) {
    readiness =
      "QoreX connected on Diana. An EVM transaction was submitted from this page, so the EVM lane is confirmed working for this account.";
  } else if (status.evmTxSupported === false) {
    readiness =
      "QoreX connected on Diana, but this build refused eth_sendTransaction from a website. On-chain registration is blocked; commitments are recorded in the Relay metadata instead. Nothing is faked.";
  } else if (canSubmitNativeTx) {
    readiness =
      "QoreX connected on Diana. EVM transaction support is untested — no transaction has been submitted from this page yet. Native-lane transactions can be submitted via signAndBroadcast.";
  } else {
    readiness =
      "QoreX connected on Diana. EVM transaction support is untested — no transaction has been submitted from this page yet — and this QoreX build does not declare signAndBroadcast, so no QoreChain transaction can be submitted from here yet.";
  }
  return {
    kind: "qorex",
    label: "QoreX",
    address,
    evmAddress: status.evmAddress ?? null,
    qorAddress: status.nativeAddress ?? null,
    network: onDiana ? QORECHAIN_NATIVE_CHAIN_ID : "unknown (switch to Diana in QoreX)",
    capabilities: {
      canSignRecipientCard: false,
      canSubmitNativeTx,
      canSubmitEvmTx,
      canDecryptRelayDocuments: false,
      pqcRegistered: status.pqcRegistered,
      kemRegistered: status.kemRegistered,
      evmWindowLive: status.evmWindowLive,
    },
    readiness,
    // The RelayRegistry call is an EVM transaction; it is ready only
    // when the EVM lane was observed to submit one for this account.
    transactionReady: canSubmitEvmTx,
  };
}

export function relayWalletFromStellarPasskey(address: string): RelayWallet {
  return {
    kind: "stellar-passkey",
    label: "Stellar passkey smart account",
    address,
    evmAddress: null,
    qorAddress: null,
    network: "stellar-testnet",
    capabilities: {
      canSignRecipientCard: false,
      canSubmitNativeTx: false,
      canSubmitEvmTx: false,
      canDecryptRelayDocuments: true,
      pqcRegistered: null,
      kemRegistered: null,
      evmWindowLive: null,
    },
    readiness: STELLAR_PASSKEY_LIMIT_NOTE,
    transactionReady: false,
  };
}

/** EVM chain id Relay expects (9800). Used by the UI network badge. */
export const RELAY_EXPECTED_EVM_CHAIN_ID = QORECHAIN_EVM_CHAIN_ID;
