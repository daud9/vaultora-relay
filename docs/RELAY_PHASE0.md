# Vaultora Relay — Phase 0

Secure, recipient-specific encrypted document transmission on QoreChain
Diana testnet. Status: **implemented locally on branch `relay-phase-0`,
not deployed, not pushed**. Deadline context: QoreChain hackathon,
2026-12-02.

## What Phase 0 does

1. Alice creates a Relay wallet with a passkey (or connects QoreX).
2. Bob publishes a signed QoreSeal recipient card; Alice imports it and
   verifies it against the Diana KEM/PQC registry.
3. Alice selects a file; it is sealed locally with QoreSeal
   (ML-KEM-1024 + X25519, AES-256-GCM) for Bob only.
4. Only the ciphertext envelope is stored (IndexedDB on device in Phase 0;
   Supabase `vaultora-ciphertext` bucket adapter exists for later).
5. A metadata record stores the SHA-256 commitment of the envelope.
6. Bob retrieves the envelope, the app verifies the commitment against the
   stored bytes, then decrypts locally. Tampering, wrong keys, revocation
   and expiry all refuse delivery.

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser — VAULTORA Relay (#relay)"]
        UI["RelayApp.tsx<br/>landing / onboarding / dashboard<br/>send / received / verify / security"]
        WA["walletAdapter.ts<br/>passkey-relay-local · qorex<br/>stellar-passkey"]
        LW["localWallet.ts<br/>generateQoreWallet + seal keys<br/>AES-256-GCM wrap: PRF / PBKDF2"]
        QS["qoreseal.ts<br/>seal / open, AAD = docId + fingerprint"]
        RC["recipients.ts<br/>cards: import / verify vs registry"]
        ST["storage.ts<br/>IndexedDB ciphertext-only<br/>+ Supabase adapter"]
        QX["qorex.ts<br/>window.qorex + EIP-6963"]
    end
    UI --> WA
    UI --> QS
    UI --> RC
    UI --> ST
    WA --> LW
    WA --> QX
    QS --> RC
    subgraph Chain["QoreChain Diana (chain 9800)"]
        RPC["EVM RPC evm-testnet.qore.host"]
        REST["REST api-testnet.qore.host<br/>/qorechain/pqc/v1/kem/{addr}<br/>/qorechain/pqc/v1/account/{addr}"]
        REG["RelayRegistry.sol<br/>NOT DEPLOYED"]
    end
    QX --> RPC
    RC --> REST
    ST -.-> REG
    subgraph Server["Vercel serverless (existing)"]
        OTP["/api/email-otp<br/>Resend, 10-min codes"]
    end
    UI --> OTP
```

## Verified versions (read from the packages, 2026-11-29)

| Package | Version | Verified facts |
| --- | --- | --- |
| @qorechain/qoreseal | 0.1.0 | `generateSealKeys`, `deriveSealKeys`, `recipientOf`, `seal`, `open`, `parseEnvelope`, `envelopeSize`, `envelopeToText/FromText`, `assembleRecipientCard`, `signRecipientCard`, `verifyRecipientCard`, `buildRegisterKemKeyMessage`; `fetchKemKey` / `resolveRecipient` in `@qorechain/qoreseal/network`. ML-KEM-1024+X25519, SHA3-256 combiner, HKDF-SHA-256, AES-256-GCM. |
| @qorechain/qoresign | 0.2.0 | `signMessage`/`verifyMessage`, `classicalKeyFromPrivate` (types `secp256k1` / `eth_secp256k1`), `fetchPqKeyStatus`, `fetchEvmWindow` in `@qorechain/qoresign/network`. ML-DSA-87 hybrid. |
| @qorechain/wallet-adapter | 0.6.0 | `generateQoreWallet` (eth-native key → qor1 / 0x / svm + local ML-DSA-87 keypair), `signHybridEth`, `qoreEvmChainParams`. |
| @qorechain/qorex-types | 0.1.0 | `window.qorex` `{evm, native, svm}`, EIP-6963 rdns `network.qore.qorex`, `discoverQorexEip1193`, `getQorexNative`, `hasCapability`, error helpers. |
| QoreChain Diana | chain 9800 (0x2648) | EVM RPC `https://evm-testnet.qore.host` answered `eth_chainId 0x2648` live on 2026-11-29. REST `https://api-testnet.qore.host`, explorer `https://explore.qore.network`, faucet `https://dashboard.qorechain.io/faucet` (100 QOR/24h, sign-in required). |

## Honest limitations — read before demoing

1. **Passkey wallets cannot do QoreChain transactions.** WebAuthn does not
   produce ML-DSA-87 signatures and there is no passkey-native QoreChain
   signer anywhere. Path A creates a *Relay local wallet*: a locally
   generated QoreChain EVM key (via `@qorechain/wallet-adapter`) plus
   QoreSeal keys, wrapped with AES-256-GCM under a WebAuthn-PRF-derived
   key (when the authenticator returns a PRF output) or a
   passphrase-derived key (PBKDF2-SHA-256, 250,000 iterations). Plaintext
   keys are never stored. The UI labels it "Relay local wallet — not a
   QoreChain hybrid signer; QoreChain transactions require QoreX". It can
   encrypt/decrypt and store Relay documents; it cannot submit anything
   on chain.
2. **QoreX connection works; QoreX EVM signing is untested until a
   transaction succeeds.** Current QoreX builds (app 1.2.5 / extension
   0.4.5) answer `eth_sendTransaction`, `personal_sign` and
   `eth_signTypedData_v4` on the EVM lane — the Phase 0 claim that they
   all reject "not yet supported" is obsolete. But a transaction is
   admitted only with a registered ML-DSA-87 key and an authorization
   window QoreX opens itself, and only for coin-60 accounts. Relay
   records what the provider actually does (`evmTxSupported` is null
   until a transaction is attempted) and claims EVM readiness only
   after a submission succeeds. The native lane offers
   `signAndBroadcast` (the QoreChain path for Cosmos messages), but a
   RelayRegistry registration is an EVM contract call, which the native
   lane cannot make. **So no on-chain RelayRegistry transaction has
   been submitted from the web app yet, and Phase 1 does not fake one.**
   Commitments are recorded in the Relay metadata record with status
   `pending-wallet-support` (or `not-attempted` before deployment).
3. **PQC/KEM registration and the EVM window are wallet-managed.**
   QoreX refuses PQC/KEM key management, encryption (KEM) keys, EVM
   window open/close and authz grants from any website. Registration
   happens inside QoreX (first native transaction registers the PQC key;
   the EVM window is opened in QoreX, ~10 min per transaction approval).
   Relay only *reads* the registry (`fetchKemKey`, `fetchPqKeyStatus`,
   `fetchEvmWindow`) and verifies signed recipient cards against it.
   Unregistered recipients are labelled **Unverified**; sending to one is
   blocked until verification succeeds.
4. **The contract is not deployed.** `contracts/relay-registry/` is built
   and tested: `forge test` runs 7/7 after `forge install
   foundry-rs/forge-std --no-commit --no-git` (verified 2026-11-30;
   `lib/` is gitignored, so a fresh clone needs that one-liner).
   No deployer key, no funded coin-60 account and no EVM window exist
   in this VM. Deployment address: **none**.
5. **Email OTP expiry is 5 minutes (Phase 1).** The handler
   (`apps/web/api/email-otp-handler.ts`, `CODE_TTL_MS = 5 * 60 * 1000`)
   and the email copy, UI copy and tests all use 5 minutes. The
   endpoint also accepts a Relay wallet address (`0x…`/`qor1…`) as the
   OTP identity, not only a Stellar contract id, and verification is
   server-confirmed before sending is allowed. Resend itself is **not
   configured** in this environment (no `RESEND_API_KEY` present); the
   endpoint answers `email_not_configured` (503) until Daud sets it.
   Without Upstash credentials the store is in-memory (see §7 of the
   Phase 1 audit), so codes do not survive across serverless instances.
6. **Classical key type matters.** Wallet-adapter wallets are eth-native:
   the qor1 address is the last 20 bytes of KECCAK256 of the uncompressed
   key, so recipient cards must be signed with an `eth_secp256k1`
   classical key. A default `secp256k1` key does not control that address
   and verification fails with `ADDRESS_MISMATCH` (caught by tests).
7. **Storage is local in Phase 0.** Envelopes live in IndexedDB on the
   sender's device; the Supabase adapter reuses the existing private
   `vaultora-ciphertext` bucket but metadata stays local until the
   migration in `supabase/migrations/20261129_relay_phase0.sql` is
   reviewed and applied (it is a draft, not applied). There is no
   multi-device delivery yet — Alice and Bob must share the card + doc id
   out of band, or use the same device for the demo.
8. **Document cap 10 MiB.** Larger files are rejected rather than chunked.

## Files

- `apps/web/src/relay/qorechain.ts` — Diana constants, live chain check, SHA-256 commitments.
- `apps/web/src/relay/qorex.ts` — detection, connect, error mapping (4001/4100/4200/4902), registry reads.
- `apps/web/src/relay/walletAdapter.ts` — common wallet interface, honest capabilities.
- `apps/web/src/relay/qoreseal.ts` — seal/open wrapper, AAD binding, size/expiry guards.
- `apps/web/src/relay/recipients.ts` — recipient cards + chain verification.
- `apps/web/src/relay/localWallet.ts` — PRF/passphrase-wrapped local wallet.
- `apps/web/src/relay/storage.ts` — IndexedDB ciphertext-only + Supabase adapter.
- `apps/web/src/relay/flow.ts` — Alice-to-Bob send/receive/revoke.
- `apps/web/src/relay/RelayApp.tsx` — UI, hash-routed under `#relay`.
- `apps/web/src/relay/*.test.ts` — 50 tests (see below).
- `apps/web/api/email-provider.ts` — added Relay notification builders + `sendRelayNotification`.
- `contracts/relay-registry/` — `RelayRegistry.sol`, Foundry tests, `foundry.toml`.
- `supabase/migrations/20261129_relay_phase0.sql` — schema draft (not applied).
- `apps/web/.env.example` — `VITE_QORECHAIN_*`, `VITE_RELAY_REGISTRY_ADDRESS`, server-side Resend vars.

## Contract: manual deploy steps (Daud)

Prerequisites: QoreX installed, a coin-60 account on Diana with testnet
QOR (faucet: https://dashboard.qorechain.io/faucet), PQC key registered,
EVM window opened in QoreX. Current QoreX builds can submit an EVM
transaction from a website, but no transaction has been submitted from
this app yet — the first attempt is the test. Until one succeeds,
`forge create` with a key you control remains the certain path.

```bash
cd contracts/relay-registry
forge install foundry-rs/forge-std --no-commit   # once, recreates lib/
forge test                                        # must pass first
forge create src/RelayRegistry.sol:RelayRegistry \
  --rpc-url https://evm-testnet.qore.host \
  --chain-id 9800 \
  --private-key "$QORE_DEPLOYER_KEY" \
  --broadcast
```

Then set `VITE_RELAY_REGISTRY_ADDRESS=<deployed address>` in Vercel
(preview) and redeploy. Never commit a private key. After deployment,
register a document manually to prove the path:

```bash
cast send <REGISTRY> "registerDocument(bytes32,address,bytes32,string,uint256)" \
  <docId> <recipient0x> <commitment> "relay/<docId>.envelope" 0 \
  --rpc-url https://evm-testnet.qore.host --chain-id 9800 \
  --private-key "$QORE_DEPLOYER_KEY"
```

## Environment variables Daud must configure

| Variable | Where | Notes |
| --- | --- | --- |
| `RESEND_API_KEY` | Vercel (server) | Required for email OTP + Relay notifications. Currently unset → OTP answers `email_not_configured`. |
| `RESEND_FROM_EMAIL` | Vercel (server) | Verified sender, e.g. `VAULTORA <relay@yourdomain>`. |
| `APP_BASE_URL` | Vercel (server) | App URL used in Relay emails. |
| `VITE_RELAY_REGISTRY_ADDRESS` | Vercel (preview) | Only after a real deployment. Leave blank otherwise. |
| `VITE_QORECHAIN_EVM_RPC_URL` / `VITE_QORECHAIN_REST_URL` / `VITE_QORECHAIN_EXPLORER_URL` | Vercel (optional) | Defaults are the Diana endpoints above. |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Vercel (server, existing) | OTP store; without it the in-memory dev store is used. |

## Manual steps Daud must perform

1. Install QoreX (Chrome Web Store / Firefox / App Store — see
   `QOREX_DOWNLOAD_URLS` in `@qorechain/qorex-types`), create a
   **coin-60** account, switch it to the **Diana testnet** inside QoreX.
2. Fund it: https://dashboard.qorechain.io/faucet (100 QOR / 24h,
   sign-in required).
3. In QoreX, complete the first native transaction so the ML-DSA-87 PQC
   key registers, and open the EVM authorization window before any EVM
   transaction.
4. Set `RESEND_API_KEY` + `RESEND_FROM_EMAIL` in Vercel (preview) for
   email OTP.
5. Deploy RelayRegistry with the `forge create` command above (or wait
   for QoreX EVM tx support), then set `VITE_RELAY_REGISTRY_ADDRESS`.
6. Demo the Alice-to-Bob flow (below) on two devices / two browsers.

## End-to-end demo (Alice → Bob)

1. Bob: open `#relay/onboarding`, create a Relay wallet (passphrase),
   copy his recipient card (from Security → export, or generate via the
   app) and send the card JSON to Alice out of band.
2. Alice: `#relay/send` → paste Bob's card → Import → "Verify against
   chain registry". Status must be `on-chain-registered` or
   `signature-verified` (if Bob's KEM key is registered; otherwise the
   card stays Unverified and sending is blocked).
3. Alice: choose a file → "Encrypt locally & store ciphertext".
4. Bob: `#relay/received` → "Verify & decrypt" (his Relay local wallet
   must be unlocked — it holds his seal keys). The commitment is checked
   before decryption.
5. Tamper check: edit the stored envelope bytes (or the commitment) and
   re-run step 4 — delivery is refused with "Commitment mismatch".
6. Revocation: Alice revokes from Received; Bob's next decrypt attempt
   is refused.

## Tests

- Vitest (Relay): 50 tests, 5 files — QoreSeal round-trip, wrong-recipient,
  tamper, malformed, oversized, expired, wrong-AAD, recipient-card
  sign/verify, chain verification against a mocked registry, storage
  ciphertext-only, Alice-to-Bob flow, revocation, local-wallet
  wrap/unwrap + passphrase create/lock/unlock + phrase backup/restore,
  QoreX error mapping, wallet-adapter honesty, Diana chain check (mocked
  RPC), QoreX mock (planned/current profiles) EVM connect/sign/submit,
  receipt polling, account/chain events.
  Run: `pnpm --dir apps/web test` (or `./node_modules/.bin/vitest run src/relay`).
- Foundry: 7 tests in `contracts/relay-registry/test/RelayRegistry.t.sol`
  (register/read, duplicates, invalid inputs, expiry, sender-only revoke,
  unknown document, events). Run: `cd contracts/relay-registry && forge test`
  (needs `forge install foundry-rs/forge-std --no-commit --no-git` once;
  `lib/` is gitignored).
- Full check: `pnpm run web:check` (typecheck + vitest + vite build).
  Note: in this VM `pnpm` aborts at its final `chown` step
  (`EPERM: operation not permitted, chown '.../node_modules/.pnpm/lock.yaml.*'`)
  — a sandbox restriction, not a code failure. The same commands run
  directly via `apps/web/node_modules/.bin/{tsc,vitest,vite}` pass.
  The lockfile was regenerated by pnpm itself and `package.json` was
  updated by hand to match it (same four exact versions).
