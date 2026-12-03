# Vaultora Relay

**Private, verifiable document transmission using encryption and QoreChain.**

Vaultora Relay is a sealed-document relay on the QoreChain Diana testnet. A document is sealed on the sender's device and travels as ciphertext — only the named recipient can open it. The sender's device never uploads a readable document, a private key, or a recovery phrase.

Live application: **https://vaultora-relay.vercel.app/**

> Hackathon submission, QoreChain track. Diana testnet only. No mainnet, no real funds, no fake transactions: every status the app shows is read from real local state, a live chain probe, or a real QoreX probe. Where a step is not yet possible, the app says so instead of showing a fabricated success.

## Problem and solution

Sending a sensitive document today means trusting a courier, an inbox, or a shared drive with the readable file. Relay removes the readable file from the journey:

- The document is encrypted **on the sender's device** before it is sent or stored anywhere.
- What travels and what is stored is **ciphertext only**, plus a SHA-256 commitment — a fingerprint anyone can check without seeing the document.
- The recipient verifies the commitment **before** decrypting, so a tampered or mis-addressed document is rejected, not opened.
- A RelayRegistry contract (tested, not yet deployed — see below) is designed to record commitments on QoreChain so registration, expiry, and revocation become verifiable on-chain state instead of one device's word.

## Alice-to-Bob workflow

1. **Alice creates or connects a wallet.** A local Relay wallet (passkey or recovery phrase) or an existing QoreX wallet.
2. **Alice identifies Bob.** She imports Bob's recipient card. The app verifies the card — the card's ML-KEM-1024 key hash must match a key Bob has registered on Diana, and the card signature is checked against his registered ML-DSA-87 key — and shows `on-chain-registered`, `signature-verified`, or `unverified`. Only verified recipients can receive. **This is the current gate:** a local wallet never registers its keys (registration happens inside QoreX), so a local-wallet Bob verifies as `unverified` and the send is refused with a clear message. The sendable recipient today is a QoreX account with registered keys.
3. **Alice encrypts the document locally.** QoreSeal seals it on her device; the plaintext never leaves it.
4. **The sealed envelope is stored.** When Supabase is configured and Alice is signed in to the cloud account, the ciphertext uploads to the private `vaultora-ciphertext` bucket at `<her cloud id>/<document id>.envelope`. Without cloud configuration Relay stores the envelope in the browser's IndexedDB.
5. **The commitment is recorded.** The SHA-256 commitment, sender, recipient, expiry, and lifecycle live in the document metadata. On-chain registration is pending RelayRegistry deployment (see Smart contract).
6. **Bob retrieves the envelope — the current limit.** In Phase 1, document metadata and recipient rows live in each device's IndexedDB and are never synced, so Bob has no in-app way to discover a document Alice sealed: the recipient-read policies exist in the database, but nothing ever writes the rows they would match. Envelope bytes do reach the cloud bucket, but the app cannot fetch them for Bob without the reference. Cross-device receive is therefore **not working in this build**. The seal → store → verify → decrypt round trip is verified at the code level (unit tests, including wrong-recipient and tampered-ciphertext rejection) and the wallet, card-import, and verification flows are verified in the browser; the UI send itself waits on a QoreX-registered recipient.
7. **Bob verifies integrity.** The app checks the SHA-256 commitment against the envelope before decrypting. A mismatch is refused.
8. **Bob decrypts locally.** Decryption happens on Bob's device with his own keys. The plaintext is never uploaded.

## Encryption design

- **Seal:** QoreSeal (`@qorechain/qoreseal@0.1.0`) — ML-KEM-1024 + X25519 key encapsulation, AES-256-GCM for the document. Authenticated data binds `vaultora-relay-v1 | <document id> | <commitment fingerprint>`, so an envelope sealed for one document or recipient cannot be replayed as another.
- **Commitment:** SHA-256 of the sealed envelope, recorded at send time and re-checked before every open.
- **Limits:** documents up to 10 MiB. Expired or revoked documents are refused before decryption.
- **Keys:** the local wallet holds a secp256k1 EVM key, a locally generated ML-DSA-87 keypair, and QoreSeal keys. The material is wrapped with AES-256-GCM and stored only as a wrapped blob in IndexedDB. Wrapping comes from a device passkey (WebAuthn PRF output, SHA-256-hashed) or a passphrase (PBKDF2-SHA-256, 250,000 iterations, random 32-byte salt, minimum 12 characters).
- **Recovery phrase:** a 24-word phrase is generated at wallet creation and shown **once**, from in-memory material only, with a confirm step. It is never stored in plaintext, never logged, never emailed, and never put in a URL.
- **What never leaves the device:** plaintext documents, private keys, the recovery phrase, and unwrapped key material. Remote services receive ciphertext, commitments, and public addresses only.

## QoreChain integration

Diana testnet — verified live 2026-12-02:

| Item | Value |
| --- | --- |
| Chain ID | 9800 (`0x2648`) |
| RPC | `https://evm-testnet.qore.host` |
| REST | `https://api-testnet.qore.host` |
| Explorer | `https://explore.qore.network` |
| Chain head at check | block 11,171,317 |

The app probes the Diana RPC live and shows the result (chain id and block) in the interface; when the probe cannot reach the network it says the status is unknown instead of inventing a block number.

## Wallet integration

- **Local Relay wallet (passkey):** created on the device, protected by the device passkey. It can seal and open documents. It **cannot** submit QoreChain transactions — WebAuthn never produces an ML-DSA-87 signature, and the app never claims otherwise.
- **Local Relay wallet (recovery phrase):** the same wallet protected by a passphrase, backed up by the 24-word phrase shown once at creation. Restoring from the phrase recreates the wallet on a new device.
- **QoreX:** discovered via EIP-6963 (`network.qore.qorex`), never via `window.ethereum`. The app connects the EVM lane and the native lane, watches account and chain changes, and detects capability by observation: `eth_sendTransaction`, `personal_sign`, and `eth_signTypedData_v4` are reported as untested until one is observed to succeed on Diana. Only coin-60 QoreX accounts can use the EVM lane; the app says so when it sees a coin-118 account. A QoreX wallet is transaction-ready only after a real transaction is observed — no mock result is treated as proof.
- **Common wallet adapter:** one adapter (`walletAdapter`) presents local and QoreX wallets to the send/receive flows with the same shape, including what each wallet can and cannot do (`canDecryptRelayDocuments`, `canSubmitEvmTx`, `transactionReady`).

No real QoreX transaction has been observed from this app yet. The real-wallet test (QoreX on a device, coin-60 account, faucet-funded, first native transaction, then a real `eth_sendTransaction` on Diana) is the remaining proof step — see Known limitations.

## Smart contract

`contracts/relay-registry/src/RelayRegistry.sol` (Solidity 0.8.24) records document commitments on-chain: register a commitment with recipient, expiry, and storage reference; duplicate ids rejected; sender-only permanent revocation; `verifyCommitment` / `isActive` / `isExpired` views; events for registration and revocation. No owner or admin, no external calls, no tokens.

- **Tests:** 7 Foundry tests pass (`forge test` in `contracts/relay-registry`): register/read, duplicates, invalid inputs, expiry, sender-only revoke, unknown document, events. (`lib/forge-std` is vendored and gitignored; a fresh clone needs `forge install foundry-rs/forge-std --no-commit --no-git`.)
- **Deployment: NOT DEPLOYED.** No registry address exists anywhere in the repo, and `VITE_RELAY_REGISTRY_ADDRESS` is blank. The app records every document as `onChain.status: "not-attempted"` and never fakes a transaction hash. Deployment is pending the real QoreX transaction test above; the contract is deployable with a standard `forge create` once that test passes.

## Storage and email

- **Cloud storage:** Supabase. Envelopes go to the private `vaultora-ciphertext` bucket (50 MB per object); metadata tables (`relay_documents`, `relay_document_events`, `relay_recipients`, `relay_wallets`, `relay_security_events`) are applied with row-level security that denies anonymous reads, including recipient-read policies. Storage paths are owner-prefixed; the recipient path is resolved from the document's recorded reference so a recipient downloads the sender's envelope. Cloud upload requires a signed-in Supabase Auth session — the app fails clearly when nobody is signed in.
- **Email verification:** the server-side OTP endpoint (`/api/email-otp`) accepts a Relay wallet address (`0x…` or `qor1…`) or a Stellar contract id as identity. Codes are 6 digits from a CSPRNG, only a salted SHA-256 hash is stored (16-byte random salt per code), single-use, 5 attempts then lockout, 5-minute TTL, 60-second resend cooldown, 5 sends per wallet+email per hour. The send flow re-checks the server status before sealing — local UI state alone never gates anything. The OTP store is persistent via Upstash (Vercel KV names). The sender is `Vaultora Relay <relay@priceshield.web.id>` via Resend.
- **Notifications:** document-received and security email templates exist but are not wired to any caller yet — no email is sent on send/receive today.

## Installation

Requires Node.js 24 and pnpm 11. The web app is `apps/web` (Vite + React + TypeScript).

```sh
pnpm install --frozen-lockfile
pnpm run web:dev        # local dev server
pnpm run web:check      # typecheck + tests + production build
```

Contract tests (Foundry 1.10.1):

```sh
cd contracts/relay-registry
forge install foundry-rs/forge-std --no-commit --no-git   # first clone only
forge test
```

## Environment variables

Browser-side only; never put secrets here. Copy `apps/web/.env.example` to `apps/web/.env.local` for local runs.

| Variable | Purpose |
| --- | --- |
| `VITE_SUPABASE_URL` / `VITE_SUPABASE_PUBLISHABLE_KEY` | Supabase project (cloud envelopes + metadata). The Vercel integration syncs the `NEXT_PUBLIC_` names instead; the app accepts either pair. Without them Relay stores envelopes in IndexedDB only. |
| `VITE_RELAY_REGISTRY_ADDRESS` | Deployed RelayRegistry address. Blank until deployment. |
| `VITE_QORECHAIN_EVM_RPC_URL` | Diana EVM RPC (default `https://evm-testnet.qore.host`). |
| `VITE_QORECHAIN_REST_URL` | Diana REST API (default `https://api-testnet.qore.host`). |
| `VITE_QORECHAIN_EXPLORER_URL` | Diana explorer (default `https://explore.qore.network`). |
| `RESEND_API_KEY` | Server-only. Required for the email OTP endpoint; without it the endpoint answers 503 `email_not_configured`. |
| `RESEND_FROM_EMAIL` | Server-only. OTP sender address. |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Server-only. Upstash store for OTP codes (Vercel Marketplace names). |

No secret is committed in this repository. Server secrets live only in the Vercel project environment.

## Verification (2026-12-02)

- `npx tsc --noEmit` — clean.
- `npx vitest run` (apps/web) — 231 passed, 0 failed, 17 files.
- `forge test` (RelayRegistry) — 7 passed, 0 failed.
- `npx vite build` — clean.
- Diana RPC — live, chain 9800, block 11,171,317.
- Alice-to-Bob flow — wallet creation, card import, and chain verification verified end to end in the browser (two fresh wallets); the seal → store → commitment check → decrypt round trip is covered by unit tests. The UI send is blocked for local-wallet recipients (see Known limitations) and cross-device receive is not working.
- Live site — wallet onboarding redesign verified on the production URL at desktop and phone widths.

## Known limitations

Honest list — these are not hidden, and nothing in this README claims them as done:

1. **Sending needs a QoreX-registered recipient.** Both sendable states (`signature-verified`, `on-chain-registered`) require the recipient's ML-KEM-1024 key registered on Diana. Local wallets never register keys — registration happens inside QoreX — so two local wallets cannot send to each other: the send is refused with "This recipient is Unverified. Verify their card against the chain registry first." Nothing is sealed or stored. The fix is a real QoreX recipient (registered keys), not a weaker gate.
2. **Cross-device receive does not work yet.** Metadata and recipient rows never leave the sender's IndexedDB, so the recipient has no in-app way to discover a document. The envelope bytes reach the cloud bucket, but the app cannot fetch them for the recipient without the reference. Wiring the `relay_documents` table into the storage adapter is the next step.
3. **RelayRegistry is not deployed.** On-chain registration, on-chain revocation enforcement, and on-chain commitment verification do not happen yet. The contract is written and tested; deployment waits on a real QoreX transaction test on a device.
4. **No real QoreX transaction has been observed.** The EVM submit path is implemented with capability detection, but only a real device test proves it.
5. **Email verification is broken on the live site right now.** `RESEND_API_KEY` is absent from the Vercel project environment, so the OTP endpoint answers 503 and no verification code can be sent; the local-wallet send flow gates on verification, so live sends are blocked until the key is re-linked and the site redeployed. (Fix: set `RESEND_API_KEY` in the Vercel project environment and redeploy.)
6. **Email notifications are not wired.** No email is sent when a document arrives; the recipient must be told out of band.
7. **Cloud upload needs a Supabase Auth session.** The Relay view has no sign-in affordance yet; signing in happens through the shared app shell's cloud sign-in. Without a session, cloud upload fails clearly and nothing is stored remotely.
8. **Passkey wallets cannot transact.** By design — they seal and open documents only. QoreChain transactions need QoreX.
9. **OTP status endpoint (fixed in this release).** The status endpoint used to return the account email to any unauthenticated caller who knew a wallet identity. It now returns `email: null` — callers that need the address already have it (they typed it, or hold a local record). The `send`/`verify`/`resend` responses still echo the email the caller supplied, which is not a disclosure.
10. **No independent security audit.** The app has not been audited by a third party. Treat the testnet release as experimental.

## Repository layout

- `apps/web/src/relay/` — Relay UI, QoreSeal wrapper, wallet adapter, QoreX integration, storage adapters, send/receive flow.
- `apps/web/api/` — serverless email OTP endpoint and Resend provider.
- `apps/web/src/lib/supabaseVault.ts` — Supabase client, cloud auth, envelope client.
- `contracts/relay-registry/` — RelayRegistry contract + Foundry tests.
- `supabase/migrations/` — Relay tables, RLS policies, and storage policies.
- `docs/PHASE1_AUDIT.md` — the full Phase 1 audit, including everything still open.
- `docs/RELAY_PHASE0.md` — the original Phase 0 design and manual test steps.

The Stellar Vaultora vault lives in the same web app (`apps/web/src/`) and is untouched by Relay work; Relay changes are isolated to `src/relay/`, `api/email-otp*`, the Relay contract, and Relay docs.
