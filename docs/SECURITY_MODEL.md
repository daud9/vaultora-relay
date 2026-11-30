# VAULTORA Relay — Security Model

> This file describes **Vaultora Relay** (QoreChain Diana testnet) first.
> The Stellar Vaultora vault product is a separate product; its security
> model is preserved unchanged under "Stellar Vaultora" below.

## Relay security goals

- Only the intended recipient can open a document: hybrid ML-KEM-1024 + X25519 sealing (QoreSeal), AES-256-GCM, with associated data binding the doc id and the recipient fingerprint.
- Ciphertext only leaves the device. No plaintext file, key, seed phrase, or OTP code is ever uploaded, emailed, or put on chain.
- Commitments are verified before decryption; revoked and expired documents are refused before decryption.
- A recipient is never shown as verified from a typed address alone.
- No fake chain state: on-chain status is reported only from a real transaction receipt plus a contract read.

## Relay data classification

| Data | Handling today |
| --- | --- |
| Original file bytes | Sealed locally with QoreSeal; only the ciphertext envelope is stored or uploaded. Never leaves the device unencrypted. |
| Envelope commitment (SHA-256) | Recorded in the document metadata; recomputed and compared before any decryption. |
| File name, sender/recipient addresses, expiry | Plaintext metadata, stored on device (IndexedDB). File names are treated as untrusted input in email HTML (escaped). |
| Local wallet material (EVM key, PQC key, seal seed, mnemonic) | Stored only as an AES-256-GCM wrapped blob in IndexedDB. Wrapping key from a passkey (WebAuthn PRF) or a PBKDF2-SHA-256 passphrase (250,000 iterations, random 32-byte salt, min 12 chars). |
| Recovery phrase | Generated at wallet creation, shown once, never stored in plaintext, never logged, never emailed, never in a URL. |
| OTP codes | Only the salted SHA-256 hash is stored (per-code random 16-byte salt); plaintext codes are never stored, logged, or returned. |
| On-chain data | Commitments only, once the registry is deployed. No plaintext, keys, or personal data on chain. |

## Relay threats and controls

- **Wrong recipient:** the envelope's associated data binds the doc id and the recipient fingerprint; opening with the wrong keys throws. Sending is gated on a verified recipient (`signature-verified` or `on-chain-registered`); an `imported` card that was never verified, or `unverified`, cannot receive.
- **Tampered ciphertext:** the receiver recomputes the SHA-256 commitment of the stored bytes and compares it with the recorded commitment before decrypting; any mismatch refuses to show the file.
- **Revoked or expired document:** revocation and expiry are checked before decryption. Revocation is sender-only (address comparison in `revokeRelayDocument`).
- **Unauthorized retrieval:** storage holds ciphertext only; decryption needs the recipient's seal keys from an unlocked local wallet. A QoreX-connected wallet alone cannot decrypt Relay documents.
- **Forged recipient identity:** a recipient card is trusted only after chain verification (ML-KEM key hash match plus signature verification against the registered ML-DSA-87 key). A typed address is never enough.
- **OTP guessing / replay:** 6-digit code from a cryptographic RNG, salted hash only, 5-minute expiry, single-use, 5 wrong attempts then lockout, 60 s resend cooldown, 5 sends per wallet+email per hour, per-IP limiting. Verification is checked against the server before sending (local wallet only).
- **Email HTML injection:** all values interpolated into Relay email HTML are escaped; the plain-text body keeps the raw values.
- **Upstash write exposure:** OTP-store writes go in a POST body, never in a GET URL (email + code hash must not land in logs).
- **Passkey limits (stated, not hidden):** the local wallet is encryption/decryption-only. It cannot sign on QoreChain — WebAuthn produces no ML-DSA-87 signature. On-chain work needs QoreX, whose capabilities are detected by observation, not version strings.
- **No secrets in the client bundle:** server secrets live in Vercel env vars only. The API key never appears in browser code or in GitHub.

## Relay limits — what is not yet live

- **On-chain registration and revocation:** the RelayRegistry contract is written and Foundry-tested but **not deployed**. Off-chain revocation in the metadata record is enforced today; on-chain revocation is not. Revocation cannot erase a plaintext copy a recipient already downloaded and decrypted.
- **Cross-device storage:** IndexedDB on this device only. The Supabase migration is a draft, not applied, and no Supabase project is configured.
- **Email notifications:** the builders exist but are not wired; only the OTP email sends.
- **OTP persistence:** the store is persistent only when Upstash is configured; otherwise it is in-memory, and a send and a verify can land on different serverless instances.
- **Local wallet:** no auto-lock — unlocked material lives in memory until manual lock. Wallets created before the phrase-wallet change derive seal keys randomly, so a phrase restore of one reproduces its addresses but not its seal keys.
- **Key rotation:** not yet investigated; how old documents behave after rotation is untested.
- **Testnet only:** all Relay operations target the QoreChain Diana testnet; never use a production identity.

## Vulnerability reporting

Please disclose potential vulnerabilities privately. Follow the instructions in the repository's [`SECURITY.md`](../SECURITY.md); do not include live private keys, recovery secrets, or another person's data in a report.

---

## Stellar Vaultora (separate product)

The content below describes the Stellar Vaultora vault product, not Relay. It is preserved unchanged (only heading levels adjusted to sit under this section).

## VAULTORA Security Model

### Security goals

- Keep original documents, plaintext names, keys, recovery secrets, and unnecessary personal information off-chain.
- Compute integrity fingerprints locally in the browser.
- Require wallet authorization for changes to a user's registry state.
- Make public-chain behavior and Testnet-only status explicit.
- Never equate successful login with authority to decrypt a vault.

### Data classification

| Data | Phase 0 handling | Intended future handling |
| --- | --- | --- |
| Original file bytes | Selected locally for hashing; not uploaded | Encrypt locally before transfer to private object storage |
| File SHA-256 | Publicly displayed; only registered after explicit wallet action | Public commitment; assess equality and guessing leakage before registration |
| Encrypted metadata fingerprint | Contract record only when caller provides a digest | Derived from client-encrypted metadata; never plaintext metadata |
| Wallet address and transaction | Public Testnet data | Public-chain identifiers remain correlatable |
| Keys, recovery shares, plaintext names | Not collected by the contract | Client-held or threshold-protected; separate from login credentials |

### Threats and controls

- **Unauthorized registration:** a contract call must require authorization for the owner address, and tests should prove calls without auth fail. A caller-supplied address is not proof by itself.
- **Fingerprint disclosure:** hashes are public; equal files yield equal hashes, and low-entropy/predictable documents may be guessed. Users should understand this before anchoring a fingerprint.
- **Plaintext upload:** Phase 0 must hash in the browser and must not send the selected file to a backend. The UI should not imply encrypted storage exists.
- **Forged transaction feedback:** `submitted` is not `confirmed`; show transaction IDs and explorer links only from real RPC results.
- **Compromised login:** Google/passkey login is an authentication factor, not a document decryption key or replacement for wallet ownership.
- **Recovery collusion or loss:** threshold authorities can collude or become unavailable; delays and cancellation reduce but do not eliminate this risk.
- **Testnet instability:** Testnet can reset, and test funds/records have no monetary value or durability guarantee.

### Recovery security rule

Google authentication alone must never decrypt the vault or replace the cryptographic owner. A later recovery protocol must use independent authorities, explicit threshold authorization, a delay, cancellation, and an auditable key-envelope transition. See [Recovery Design](RECOVERY_DESIGN.md).

### Phase 0 limitations

No end-to-end encrypted storage, passkey login, smart-session service, file backend, private sharing, or guardian recovery is claimed here. A public hash is not confidentiality, proof of authorship, or proof that a document is safe. Contract authorization is only as strong as the wallet, contract, network, and client verification flow. All on-chain operations in this phase target Testnet; never use a production identity.

### Vulnerability reporting

Please disclose potential vulnerabilities privately. Follow the instructions in the repository's [`SECURITY.md`](../SECURITY.md); do not include live private keys, recovery secrets, or another person's data in a report.
