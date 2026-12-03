-- VAULTORA Relay (Phase 0) schema — APPLIED to the live Supabase project
-- (database supabase-crimson-drawer, ref svpilblolkmswfyghypd) by the owner
-- on 2026-12-02; all five tables verified present via the public REST
-- endpoint with RLS denying anonymous reads. The private
-- `vaultora-ciphertext` bucket was created the same day. Keep this file
-- as the record of what is live: do not edit the schema here without
-- applying the same change to the project.
--
-- Rules enforced by this schema:
--   * No private keys, no plaintext documents, no plaintext OTP codes,
--     no plaintext recovery secrets — ever. Only ciphertext commitments,
--     storage refs, public keys / key hashes, and hashed OTP records
--     (the OTP hash lives in the existing email-otp store, not here).
--   * Envelope bytes live in the existing private `vaultora-ciphertext`
--     bucket under `<owner auth.uid()>/<doc_id>.envelope`, never in a
--     table. The path is deliberately NOT `relay/<doc_id>.envelope`:
--     the older vault migration's `storage.objects` policies require the
--     first path segment to equal `auth.uid()`, so a `relay/` prefix
--     would be denied on upload. The vault migration is unchanged; the
--     Relay path satisfies its rule instead.
--   * RLS is on for every table. By default a user sees only rows they
--     own. A recipient whose card is verified (status
--     `signature-verified` or `on-chain-registered`) may SELECT rows
--     addressed to one of their addresses and download those envelopes
--     (unless revoked). An `imported`/`unverified` recipient row grants
--     nothing: anyone can import any address without proof, so the read
--     binding is the verified card, not the entered address.
--   * `relay_documents.commitment` is `sha256:<hex>` of the envelope bytes.
--   * `relay_documents.storage_ref` is the full bucket-relative object
--     path (`<owner auth.uid()>/<doc_id>.envelope`).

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

-- Only the authenticated role reaches these tables at all; RLS decides
-- which rows. (Same pattern as the vault migration.)
revoke all on table public.relay_recipients from anon, authenticated;
revoke all on table public.relay_documents from anon, authenticated;
revoke all on table public.relay_document_events from anon, authenticated;
revoke all on table public.relay_wallets from anon, authenticated;
revoke all on table public.relay_security_events from anon, authenticated;
grant select, insert, update, delete on table public.relay_recipients to authenticated;
grant select, insert, update, delete on table public.relay_documents to authenticated;
grant select, insert, update, delete on table public.relay_document_events to authenticated;
grant select, insert, update, delete on table public.relay_wallets to authenticated;
grant select, insert, update, delete on table public.relay_security_events to authenticated;

-- Owner-only access by default. Recipient read access is the deliberate
-- exception below: a recipient may read (never write) rows addressed to
-- an address they have proven ownership of with a verified card.
-- Until this migration is reviewed and applied, recipients receive
-- documents out of band (card + doc id) and the sender's device holds
-- the metadata record.
drop policy if exists "relay_recipients_owner" on public.relay_recipients;
create policy "relay_recipients_owner" on public.relay_recipients
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
drop policy if exists "relay_documents_owner" on public.relay_documents;
create policy "relay_documents_owner" on public.relay_documents
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
drop policy if exists "relay_document_events_owner" on public.relay_document_events;
create policy "relay_document_events_owner" on public.relay_document_events
  for all using (
    exists (select 1 from public.relay_documents d where d.doc_id = relay_document_events.doc_id and d.owner_id = auth.uid())
  );
drop policy if exists "relay_wallets_owner" on public.relay_wallets;
create policy "relay_wallets_owner" on public.relay_wallets
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
drop policy if exists "relay_security_events_owner" on public.relay_security_events;
create policy "relay_security_events_owner" on public.relay_security_events
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);

-- Recipient read access (SELECT only, never insert/update/delete).
-- The binding is a VERIFIED card: the reader owns a relay_recipients row
-- for the document's recipient address with status 'signature-verified'
-- or 'on-chain-registered'. An 'imported' or 'unverified' row grants
-- nothing — anyone can import any address, so an unverified row is not
-- proof of ownership. Address comparison is case-insensitive because
-- EVM addresses may be stored checksummed or lowercase.
drop policy if exists "relay_documents_recipient_read" on public.relay_documents;
create policy "relay_documents_recipient_read"
  on public.relay_documents for select to authenticated
  using (
    exists (
      select 1 from public.relay_recipients r
      where r.owner_id = (select auth.uid())
        and r.status in ('signature-verified', 'on-chain-registered')
        and lower(r.address) = lower(relay_documents.recipient_address)
    )
  );

drop policy if exists "relay_document_events_recipient_read" on public.relay_document_events;
create policy "relay_document_events_recipient_read"
  on public.relay_document_events for select to authenticated
  using (
    exists (
      select 1
      from public.relay_documents d
      join public.relay_recipients r
        on lower(r.address) = lower(d.recipient_address)
      where d.doc_id = relay_document_events.doc_id
        and r.owner_id = (select auth.uid())
        and r.status in ('signature-verified', 'on-chain-registered')
    )
  );

-- Recipient envelope download (SELECT only on storage.objects).
-- The vault migration's owner policies already let the sender read their
-- own objects (`<auth.uid()>/...`); this policy is the recipient side:
-- a verified recipient may download the envelope of a document addressed
-- to them, unless the sender revoked it. The envelope is still sealed
-- ciphertext — only the recipient's keys can open it — so this grants
-- availability, not plaintext. Expiry and revocation-before-decrypt are
-- enforced by the app flow; revocation is also enforced here so a
-- revoked envelope cannot be re-downloaded.
drop policy if exists "relay recipients read addressed envelopes" on storage.objects;
create policy "relay recipients read addressed envelopes"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'vaultora-ciphertext'
    and exists (
      select 1
      from public.relay_documents d
      join public.relay_recipients r
        on lower(r.address) = lower(d.recipient_address)
      where r.owner_id = (select auth.uid())
        and r.status in ('signature-verified', 'on-chain-registered')
        and d.storage_ref = storage.objects.name
        and not d.revoked
    )
  );
