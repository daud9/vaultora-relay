# VAULTORA Relay — Architecture

> This file describes **Vaultora Relay** (QoreChain Diana testnet) first.
> The Stellar Vaultora vault product is a separate product; its
> architecture is preserved unchanged under "Stellar Vaultora" below.

## Relay component map

```mermaid
flowchart LR
  U[User] --> W[Browser application]
  W -->|Seal locally| S[QoreSeal: ML-KEM-1024 + X25519, AES-256-GCM]
  W -->|Wrapped wallet material| I[IndexedDB: ciphertext + wrapped blob only]
  W -->|EIP-6963 / window.qorex| Q[QoreX wallet: EVM + native lanes]
  Q -->|eth_sendTransaction, personal_sign| D[QoreChain Diana testnet, EVM 9800]
  D -->|Commitments, revocation| R[RelayRegistry contract — not deployed yet]
  W -->|POST /api/email-otp| A[Serverless email-OTP API]
  A -->|Send code| E[Resend]
  A -->|Salted-hash records| P[Upstash Redis, or in-memory fallback]
  W -. future: ciphertext only .-> B[Supabase private bucket — draft, not live]
  W -->|Read-only probes| N[Diana RPC / REST]
```

Solid flows are implemented; dashed flows are planned and are not represented as deployed services.

## Relay system responsibilities

| Component | Responsibility | Trust boundary |
| --- | --- | --- |
| Browser app | Relay UI, local QoreSeal sealing/opening, commitment checks, recipient-card verification, wallet onboarding | Untrusted device/browser; never assume browser code is secret from its operator |
| Local wallet | Generates the EVM key + PQC key + seal keys; wraps material with AES-256-GCM (passkey PRF or PBKDF2 passphrase); shows the recovery phrase once | Encryption/decryption only — it cannot sign on QoreChain |
| QoreX wallet | EVM/native lanes via EIP-6963 (`network.qore.qorex`) and `window.qorex`; the only path that can submit on-chain transactions | Wallet controls signing and the authorization window; the app detects capabilities by observation |
| RelayRegistry (Solidity 0.8.24) | Stores document commitments, sender/recipient references, opaque storage refs, expiry, revocation; emits events | Public, commitments only; undeployed today |
| Email-OTP API | Issues 6-digit codes, stores salted hashes, enforces attempts/cooldown/caps; `POST /api/email-otp` | Server-side only; no auth on the endpoint — per-wallet caps are the control |
| IndexedDB storage | Ciphertext envelopes + metadata on this device only | Ciphertext only; metadata (file names, addresses) is plaintext on device |
| Supabase (planned) | Private bucket + metadata tables with RLS, for cross-device delivery | Not live: migration is a draft, no project configured |

## Relay on-chain versus off-chain data

### On chain (once deployed)

- Document id, sender and recipient addresses, SHA-256 commitment, opaque storage reference, expiry, revocation flag, registration events.
- These values are public and can be copied, indexed, and correlated.

### Keep off chain

- The original file; the ciphertext envelope bytes (until Supabase lands, on-device only); plaintext names beyond metadata; user email; encryption keys; recovery phrases; OTP codes and their salts; detailed audit records.

## Relay data model (as implemented)

- `RelayDocumentMetadata`: doc id, file name/type/size, sender + recipient addresses, recipient fingerprint, commitment, storage ref + provider, created/expiry timestamps, revoked flag + timestamp, on-chain status (`not-attempted` / `pending-wallet-support`, registry address, tx hash, note), append-only event list.
- `RelayRecipient`: display name, address, card JSON, seal recipient (ML-KEM public key), fingerprint, status (`imported` / `signature-verified` / `on-chain-registered` / `unverified`), status detail.
- `OtpRecord`: email, salted code hash + per-code salt, created/expiry timestamps, attempts, hourly send window, resend availability, verified flag.
- Draft Supabase tables (migration not applied): `relay_recipients`, `relay_documents`, `relay_document_events`, `relay_wallets`, `relay_security_events`.

## Relay evolution path

1. Fix the OTP identity + store reliability, and rework QoreX on current capabilities (done, Phase 1 part 1).
2. Fix the send gate, sender revocation, expiry validation, salted OTP hash, Upstash POST writes, and email HTML escaping (this pass).
3. Deploy RelayRegistry to Diana via a real QoreX transaction (needs a real-wallet test on Daud's device), then wire contract reads/writes and on-chain revocation.
4. Provision Supabase, fix the migration (recipient-read policy, storage-path/RLS mismatch), and wire `SupabaseRelayStorage` for cross-device delivery.
5. Wire Relay email notifications once the sender domain is decided.
6. Investigate key rotation and add the remaining negative tests (wrong recipient, tampered ciphertext, expired, revoked, unauthorized retrieval/revocation, duplicate registration, storage permission failures, wallet tx rejection, OTP expiry/replay).

---

## Stellar Vaultora (separate product)

The content below describes the Stellar Vaultora vault product, not Relay. It is preserved unchanged (only heading levels adjusted to sit under this section).

## VAULTORA Architecture

### Phase 0 component map

```mermaid
flowchart LR
  U[User] --> W[Browser application]
  W -->|Select file; hash locally| H[Web Crypto SHA-256]
  W -->|Address and transaction signature| K[Stellar wallet]
  W -->|Public fingerprint and encrypted-metadata fingerprint| C[Soroban Document Registry]
  C -->|Public owner, hashes, timestamp| W
  W -. future: ciphertext only .-> O[Private object storage]
  W -. future: encrypted metadata and key envelopes .-> B[Application API and database]
  B -. future: recovery requests and policy coordination .-> R[Independent recovery authorities]
  R -. threshold approval; delayed and cancellable .-> B
```

Solid flows describe the intended Phase 0 foundation; dashed flows are future architecture and are not represented as deployed services. The browser must not transmit the selected plaintext file to an API or blockchain.

### System responsibilities

| Component | Responsibility | Trust boundary |
| --- | --- | --- |
| Browser app | User interface, local SHA-256 calculation, future client-side encryption, and public contract calls | Untrusted device/browser; never assume browser code is secret from its operator |
| Stellar wallet | Supplies an address and signs a transaction or authorization entry | Wallet controls signing; the app must not hold a user's private key |
| Soroban registry | Stores document integrity records and emits public events | Public, durable only subject to ledger/storage lifecycle and network rules |
| Future private object store | Stores encrypted file bytes only | Store is not trusted with plaintext or decryption keys |
| Future application API/database | Stores non-secret organization and encrypted object references | Must not be a key-derivation or decryption authority |
| Future recovery authorities | Independently approve a delayed threshold recovery protocol | Authorities may be unavailable, compromised, colluding, or mistaken |

### On-chain versus off-chain data

#### Soroban may contain

- Authenticated owner address.
- Original document SHA-256 fingerprint.
- Fingerprint of encrypted metadata.
- Registration ledger timestamp.
- Minimal registration event data.
- In a later, separately reviewed protocol: narrowly scoped access or recovery policy commitments.

These values are public and can be copied, indexed, and correlated. A raw SHA-256 document fingerprint can reveal equality across users or enable guessing of predictable documents.

#### Keep off-chain

The original file; plaintext names; user email/phone and identity profile; encryption keys; recovery secrets or shares; key envelopes; object-storage credentials; access tokens; detailed audit and session records; private sharing metadata; notes; and any private recovery approvals.

### Planned data model

The application database is not implemented in Phase 0. A future normalized model should include:

- `users`: internal immutable identifier, creation state, and account lifecycle.
- `authentication_identities`: provider, provider subject, verification time; never an encryption key.
- `registered_devices`: device public key, registration state, and revocation history.
- `smart_sessions`: limited scope, expiry, revocation, and originating owner authorization.
- `vaults`: owner, key-envelope references, state, and version.
- `encryption_key_envelopes`: encrypted key material, algorithm/version, recipient and wrapping context; no plaintext key.
- `recovery_authorities`: authority public identifiers, status, and proof-of-control metadata.
- `recovery_policies`: threshold, authority set, delay, protocol version, and policy hash.
- `recovery_requests` / `recovery_approvals`: state machine, challenge, approvals, deadlines, and cancellation record.
- `workspaces`: owner, title-encryption envelope/reference, and membership policy.
- `documents` / `document_versions`: opaque identifiers, encrypted display metadata, storage references, and Soroban record reference.
- `encrypted_object_references`: provider, opaque object key, ciphertext size, and encryption format; no decryption key.
- `bookmarks` / `notes`: encrypted payloads or client-encrypted references.
- `sharing_permissions`: recipient key, object scope, rights, expiry, and revocation status.
- `audit_events`: minimal, append-only operational events with retention and privacy controls.

Avoid unnecessary personal data and never place private document content or keys in a database row that an operator can read in plaintext.

### Evolution path

1. Keep the registry small and stable; test its authorization and public data surface.
2. Add a reviewed browser encryption module and offline/tamper tests before connecting object storage.
3. Define versioned key envelopes and device binding; treat login as identity only.
4. Add recovery only after a cryptographic protocol, failure model, and independent review are complete.
5. Add workspaces and sharing with explicit revocation semantics and minimal public metadata.
