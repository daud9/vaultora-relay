-- VAULTORA Relay (Phase 0) schema — DRAFT, NOT APPLIED to any live project.
-- Staged in the repository only. Do not apply until Daud reviews it.
--
-- Rules enforced by this schema:
--   * No private keys, no plaintext documents, no plaintext OTP codes,
--     no plaintext recovery secrets — ever. Only ciphertext commitments,
--     storage refs, public keys / key hashes, and hashed OTP records
--     (the OTP hash lives in the existing email-otp store, not here).
--   * Envelope bytes live in the existing private `vaultora-ciphertext`
--     bucket under `relay/<doc_id>.envelope`, never in a table.
--   * RLS is on for every table; by default a user sees only rows they
--     own or rows addressed to one of their wallet addresses. Tighten the
--     recipient-visibility policy before enabling multi-device sync.
--   * `relay_documents.commitment` is `sha256:<hex>` of the envelope bytes.

-- Recipient identities: signed QoreSeal recipient cards + verification state.
create table if not exists public.relay_recipients (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  display_name text not null,
  address text not null,
  chain_id text not null default 'qorechain-diana',
  mlkem_key_sha3 text not null,
  x25519_public_key text not null,
  card jsonb not null,
  status text not null default 'imported'
    check (status in ('imported', 'signature-verified', 'on-chain-registered', 'unverified')),
  status_detail text not null default '',
  kem_registered_on_chain boolean,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, address, mlkem_key_sha3)
);

-- Encrypted document metadata (one row per sealed envelope).
create table if not exists public.relay_documents (
  doc_id text primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  file_name text not null,
  file_type text not null default 'application/octet-stream',
  file_size bigint not null check (file_size >= 0),
  sender_address text not null,
  recipient_address text not null,
  recipient_fingerprint text not null,
  commitment text not null,
  storage_ref text not null,
  storage_provider text not null default 'indexeddb'
    check (storage_provider in ('indexeddb', 'supabase')),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked boolean not null default false,
  revoked_at timestamptz,
  on_chain_status text not null default 'not-attempted'
    check (on_chain_status in ('not-attempted', 'pending-wallet-support', 'registered', 'failed')),
  registry_address text,
  tx_hash text,
  constraint relay_documents_no_tx_without_registry
    check (tx_hash is null or registry_address is not null)
);

-- Lifecycle + audit events for a document. No PII beyond addresses.
create table if not exists public.relay_document_events (
  id uuid primary key default gen_random_uuid(),
  doc_id text not null references public.relay_documents(doc_id) on delete cascade,
  actor_address text not null,
  event_type text not null,
  detail text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists relay_document_events_doc_id_idx
  on public.relay_document_events (doc_id, created_at);

-- Wallet associations for a Relay identity (public info only).
create table if not exists public.relay_wallets (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('passkey-relay-local', 'qorex', 'stellar-passkey')),
  evm_address text,
  qor_address text,
  wrapping text check (wrapping in ('prf', 'passphrase')),
  created_at timestamptz not null default now(),
  unique (owner_id, kind, evm_address)
);

-- Security / audit events (logins, unlocks, revocations, failed verifies).
create table if not exists public.relay_security_events (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references auth.users(id) on delete cascade,
  wallet_address text,
  event_type text not null,
  detail text not null default '',
  created_at timestamptz not null default now()
);

alter table public.relay_recipients enable row level security;
alter table public.relay_documents enable row level security;
alter table public.relay_document_events enable row level security;
alter table public.relay_wallets enable row level security;
alter table public.relay_security_events enable row level security;

-- Owner-only access by default. Recipient visibility (a recipient reading
-- rows addressed to them) must be added deliberately after review; until
-- then recipients receive documents out of band (card + doc id) and the
-- sender's device holds the metadata record.
create policy "relay_recipients_owner" on public.relay_recipients
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "relay_documents_owner" on public.relay_documents
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "relay_document_events_owner" on public.relay_document_events
  for all using (
    exists (select 1 from public.relay_documents d where d.doc_id = relay_document_events.doc_id and d.owner_id = auth.uid())
  );
create policy "relay_wallets_owner" on public.relay_wallets
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "relay_security_events_owner" on public.relay_security_events
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
