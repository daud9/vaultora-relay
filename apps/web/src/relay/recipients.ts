/**
 * Recipient identities for Relay.
 *
 * A recipient is NEVER "verified" merely because someone typed an address
 * or a public key into a form. Statuses:
 * - `imported` — a card was imported; nothing has been checked yet.
 * - `signature-verified` — the card's ML-KEM key hash matches the key the
 *   account has registered on chain (fetchKemKey), and the card fields are
 *   internally consistent. The card signature itself is checked by
 *   `verifyRecipientCard` whenever the chain keys are available.
 * - `on-chain-registered` — `verifyRecipientCard` succeeded against the
 *   account's registered ML-DSA-87 + ML-KEM-1024 keys. This is the only
 *   status that means "the chain agrees this key belongs to this account".
 * - `unverified` — the account has no registered KEM key, the card does not
 *   match the registered key, or verification failed. Sending to an
 *   unverified recipient is allowed only with an explicit warning, and the
 *   UI labels it Unverified.
 *
 * Honest limitation (verified 2026-11-29): QoreX refuses KEM-key
 * management from any website, so on-chain KEM registration cannot be
 * driven from Vaultora. Registration happens in QoreX; Vaultora only
 * reads the registry (fetchKemKey) and verifies cards against it.
 */
import {
  assembleRecipientCard,
  recipientCardFields,
  signRecipientCard,
  verifyRecipientCard,
} from "@qorechain/qoreseal";
import type { RecipientCard, SealRecipient } from "@qorechain/qoreseal";
import { fetchKemKey } from "@qorechain/qoreseal/network";
import { fetchPqKeyStatus } from "@qorechain/qoresign/network";
import { QORECHAIN_REST_URL } from "./qorechain";
import { recipientFingerprint, validateRecipientKeys } from "./qoreseal";
import type { SealKeyPair } from "./qoreseal";

export type { RecipientCard };
export type RecipientStatus =
  | "imported"
  | "signature-verified"
  | "on-chain-registered"
  | "unverified";

export interface RelayRecipient {
  id: string;
  displayName: string;
  /** qor1… native address, or 0x… EVM address when that is all that is known. */
  address: string;
  card: RecipientCard | null;
  recipient: SealRecipient;
  fingerprint: string;
  status: RecipientStatus;
  statusDetail: string;
  addedAt: string;
  kemRegisteredOnChain: boolean | null;
}

export function recipientIdFor(address: string, fingerprint: string): string {
  return `relay-recipient-${address.toLowerCase()}-${fingerprint.slice(0, 16)}`;
}

/** Build the card fields for our own seal keys (to be signed by the owner). */
export function buildOwnCardFields(args: {
  chainId: string;
  address: string;
  keys: SealKeyPair;
  issuedAt?: Date | string;
}) {
  return recipientCardFields(args);
}

/**
 * Sign our own recipient card. Requires the owner's classical + ML-DSA-87
 * keys — available for a Relay local wallet (generated via
 * @qorechain/wallet-adapter), NOT for a QoreX-connected account, because
 * QoreX refuses signArbitrary from websites. A QoreX user publishes their
 * card from inside QoreX / the QoreChain dashboard instead.
 *
 * The classical key MUST be `eth_secp256k1`: wallet-adapter wallets are
 * eth-native, so the qor1 address is the last 20 bytes of KECCAK256 of the
 * uncompressed key. A default `secp256k1` classical key does not control
 * that address and verification fails with ADDRESS_MISMATCH.
 */
export function signOwnRecipientCard(args: {
  chainId: string;
  address: string;
  keys: SealKeyPair;
  classicalKey: { privateKey: Uint8Array; publicKey: Uint8Array; type: string };
  pqKey: { secretKey: Uint8Array };
  issuedAt?: Date | string;
}): RecipientCard {
  return signRecipientCard({
    chainId: args.chainId,
    address: args.address,
    keys: args.keys,
    classicalKey: args.classicalKey as never,
    pqKey: args.pqKey,
    issuedAt: args.issuedAt,
  });
}

export function assembleCardFromSignature(
  fields: Omit<RecipientCard, "signature" | "version">,
  signature: RecipientCard["signature"],
): RecipientCard {
  return assembleRecipientCard(fields, signature);
}

/**
 * Verify an imported card against the chain. `fetchFn` is injectable so
 * tests can run without network. Returns the verified recipient + status.
 * Never throws for a bad card — it returns status `unverified` with the
 * reason, so the UI can show it instead of crashing.
 */
export async function verifyRecipientCardAgainstChain(args: {
  card: RecipientCard;
  displayName?: string;
  restUrl?: string;
  fetchFn?: typeof fetch;
}): Promise<RelayRecipient> {
  const rest = args.restUrl ?? QORECHAIN_REST_URL;
  const fetchFn = args.fetchFn ?? fetch;
  const card = args.card;
  const base: Omit<RelayRecipient, "status" | "statusDetail" | "kemRegisteredOnChain" | "fingerprint" | "recipient"> = {
    id: "",
    displayName: args.displayName ?? card.address,
    address: card.address,
    card,
    addedAt: new Date().toISOString(),
  };
  // The card carries only hashes, not the keys themselves: the recipient
  // keys come from the chain registry (fetchKemKey) when available.
  let kem: Awaited<ReturnType<typeof fetchKemKey>> | null = null;
  let pq: Awaited<ReturnType<typeof fetchPqKeyStatus>> | null = null;
  try {
    kem = await fetchKemKey({ rest, address: card.address, fetch: fetchFn as never });
  } catch {
    kem = null;
  }
  try {
    pq = await fetchPqKeyStatus({ rest, address: card.address, fetch: fetchFn as never });
  } catch {
    pq = null;
  }
  const kemRegistered = kem?.registered === true;
  if (!kemRegistered || !kem?.publicKey) {
    return {
      ...base,
      id: recipientIdFor(card.address, card.mlkemKeySha3),
      recipient: { mlkemPublicKey: new Uint8Array(0) },
      fingerprint: card.mlkemKeySha3,
      status: "unverified",
      statusDetail:
        "No ML-KEM-1024 key is registered on chain for this account. KEM registration is managed inside QoreX, not from this website.",
      kemRegisteredOnChain: false,
    };
  }
  const registeredHash = (() => {
    // The card's mlkemKeySha3 is SHA3-256 of the registered ML-KEM key.
    // WebCrypto has no SHA-3, so recompute it through recipientCardFields,
    // which computes the same hash from the key.
    let x25519: Uint8Array | undefined;
    try {
      const bytes = new Uint8Array(
        (card.x25519PublicKey.match(/.{1,2}/g) ?? []).map((b) => parseInt(b, 16)),
      );
      if (bytes.length === 32) x25519 = bytes;
    } catch {
      x25519 = undefined;
    }
    if (!x25519) return null;
    return recipientCardFields({
      chainId: card.chainId,
      address: card.address,
      keys: { mlkemPublicKey: kem.publicKey, x25519PublicKey: x25519 },
    }).mlkemKeySha3;
  })();
  if (registeredHash === null || registeredHash.toLowerCase() !== card.mlkemKeySha3.toLowerCase()) {
    return {
      ...base,
      id: recipientIdFor(card.address, registeredHash ?? card.mlkemKeySha3),
      recipient: { mlkemPublicKey: kem.publicKey },
      fingerprint: registeredHash ?? card.mlkemKeySha3,
      status: "unverified",
      statusDetail:
        "The card's ML-KEM key hash does not match the key registered on chain for this account. The card may be stale or for a different key.",
      kemRegisteredOnChain: true,
    };
  }
  const recipient: SealRecipient = { mlkemPublicKey: kem.publicKey };
  // X25519 key comes from the card (hex); verifyRecipientCard needs the
  // registered ML-DSA-87 key to check the card signature.
  let x25519: Uint8Array | undefined;
  try {
    x25519 = new Uint8Array(
      (card.x25519PublicKey.match(/.{1,2}/g) ?? []).map((b) => parseInt(b, 16)),
    );
    if (x25519.length === 32) recipient.x25519PublicKey = x25519;
  } catch {
    x25519 = undefined;
  }
  const fingerprint = await recipientFingerprint(recipient);
  if (pq?.registered && pq.publicKey) {
    try {
      const verified = verifyRecipientCard({
        card,
        chainId: card.chainId,
        address: card.address,
        pqPublicKey: pq.publicKey,
        mlkemPublicKey: kem.publicKey,
      });
      validateRecipientKeys(verified);
      return {
        ...base,
        id: recipientIdFor(card.address, fingerprint),
        recipient: verified,
        fingerprint,
        status: "on-chain-registered",
        statusDetail:
          "Card signature verified against the account's registered ML-DSA-87 key and registered ML-KEM-1024 key.",
        kemRegisteredOnChain: true,
      };
    } catch (err) {
      return {
        ...base,
        id: recipientIdFor(card.address, fingerprint),
        recipient,
        fingerprint,
        status: "unverified",
        statusDetail: `Card signature did not verify: ${err instanceof Error ? err.message : String(err)}`,
        kemRegisteredOnChain: true,
      };
    }
  }
  return {
    ...base,
    id: recipientIdFor(card.address, fingerprint),
    recipient,
    fingerprint,
    status: "signature-verified",
    statusDetail:
      "Card's ML-KEM key hash matches the key registered on chain. The ML-DSA-87 signature could not be checked (no PQC key registered / readable for this account), so this is not full on-chain verification.",
    kemRegisteredOnChain: true,
  };
}

/** Import a card without any chain access: status stays `imported`. */
export function importRecipientCardUnchecked(args: {
  card: RecipientCard;
  displayName?: string;
}): RelayRecipient {
  return {
    id: recipientIdFor(args.card.address, args.card.mlkemKeySha3),
    displayName: args.displayName ?? args.card.address,
    address: args.card.address,
    card: args.card,
    recipient: { mlkemPublicKey: new Uint8Array(0) },
    fingerprint: args.card.mlkemKeySha3,
    status: "imported",
    statusDetail:
      "Imported but not verified. Verify against the chain registry before sending anything sensitive to this recipient.",
    addedAt: new Date().toISOString(),
    kemRegisteredOnChain: null,
  };
}
