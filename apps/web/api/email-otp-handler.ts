/**
 * Email OTP verification backend (`POST /api/email-otp`).
 *
 * Loaded dynamically by `api/email-otp.ts` (thin entry point) so a failure
 * to load surfaces as a JSON error instead of a bare platform 500 — the
 * same pattern as the relayer (`api/relayer.ts` / `api/relayer-handler.ts`).
 * Same-origin Vercel serverless function (Node runtime), no new
 * dependencies: global `fetch` and WebCrypto (`globalThis.crypto`) only.
 * WebCrypto is used deliberately instead of `node:crypto`: the project
 * has no `@types/node`, so a `node:crypto` import fails typechecking,
 * while `crypto.subtle` / `crypto.getRandomValues` are typed by the
 * DOM lib and exist in the Vercel Node runtime and in vitest/jsdom.
 *
 * Flow (the frontend implements against exactly this contract):
 *  - `send` / `resend` `{ action, identity, email }` — validates the
 *    wallet identity and email, generates a fresh 6-digit code, emails
 *    it via the configured provider, and stores ONLY its salted SHA-256
 *    hash plus metadata. `resend` always issues a NEW code; the old one dies.
 *    A new send for a different email replaces the record.
 *    `identity` is a Stellar contract id (`C…`) or a Relay wallet
 *    address (`0x…` EVM or `qor1…` QoreChain); the legacy `contractId`
 *    field is accepted as an alias. EVM addresses are lowercased before
 *    they are used as the store key, so the same wallet always maps to
 *    one record regardless of checksum casing.
 *  - `verify` `{ action, identity, email, code }` — compares the salted
 *    SHA-256(code) with a constant-time comparison against the stored
 *    hash. Success deletes the code (single-use) and marks the wallet
 *    verified. Wrong codes count down 5 attempts, then the code is
 *    invalidated. Expired codes are deleted.
 *  - `status` `{ action, identity }` — reports the verification state.
 *    Never includes a code or a hash.
 *
 * Security controls (all enforced server-side):
 *  - Only the salted SHA-256 hex hash of the code is stored (per-code
 *    random 16-byte salt, stored with the record); the plaintext code
 *    is never stored, logged, or returned in any response.
 *  - Code TTL 5 minutes; 5 wrong attempts then lockout; resend
 *    cooldown 60 seconds; max 5 sends per wallet+email per hour.
 *  - Best-effort per-IP rate limiting (20 requests / 10 minutes), the
 *    same approach as the relayer: the limit is per function instance,
 *    so it is approximate under concurrency. The per-wallet send caps
 *    are the real control and live in the (persistent) store.
 *  - 64 KB body cap. Identities must be a Stellar contract id
 *    (`^C[A-Z0-9]{55}$`), a Relay EVM address (`^0x[0-9a-fA-F]{40}$`)
 *    or a Relay QoreChain address (`^qor1[a-z0-9]{38}$`).
 *  - Email proves ownership only: it is never the sole recovery, and
 *    the email contains no keys or secrets.
 *
 * Without `RESEND_API_KEY`, `send`/`resend` answer 503
 * `email_not_configured` and store nothing. Without Upstash credentials
 * the store is in-memory (dev/local only — see `email-otp-store.ts`).
 */
// NOTE (2026-11-29): the ".js" extensions are load-bearing. Vercel
// compiles each api/*.ts file to a sibling *.js and serves it with plain
// Node ESM, which does NOT resolve extensionless relative imports. The
// bare "./relayer-validation" import failed at runtime with "Cannot find
// module" on the live preview — do not "simplify" these back to
// extensionless imports.
import { createEmailProvider } from "./email-provider.js";
import type { EmailProvider } from "./email-provider.js";
import { createOtpStore } from "./email-otp-store.js";
import type { OtpStore } from "./email-otp-store.js";

// `process` is declared locally so this file typechecks under the app's
// tsconfig, which does not include `@types/node`.
declare const process: { env: Record<string, string | undefined> };

/** A code is valid for 5 minutes (Phase 1 brief). */
export const CODE_TTL_MS = 5 * 60 * 1000;
/** Wrong-code attempts before the code is invalidated. */
export const MAX_ATTEMPTS = 5;
/** Minimum wait between sends for the same wallet + email. */
export const RESEND_COOLDOWN_MS = 60 * 1000;
/** Max codes sent per wallet + email per hour. */
export const MAX_SENDS_PER_HOUR = 5;
/** Window for the per-wallet send cap. */
export const SEND_WINDOW_MS = 60 * 60 * 1000;
/** Hard cap on the JSON request body, in bytes. */
export const MAX_BODY_BYTES = 65536;

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 20;

const STELLAR_CONTRACT_ID_PATTERN = /^C[A-Z0-9]{55}$/;
const RELAY_EVM_ADDRESS_PATTERN = /^0x[a-fA-F0-9]{40}$/;
const RELAY_COSMOS_ADDRESS_PATTERN = /^qor1[a-z0-9]{38}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CODE_PATTERN = /^[0-9]{6}$/;
const MAX_EMAIL_LENGTH = 254;

/**
 * OTP identity kinds. `stellar` is the VAULTORA passkey smart-account
 * contract id; `relay` is a Relay wallet address (EVM `0x…` or QoreChain
 * `qor1…`). RelayApp sends its wallet address as the identity — the
 * server previously accepted only Stellar contract ids, so every Relay
 * code request 400d and verification could never succeed.
 */
export type OtpIdentityKind = "stellar" | "relay";

export interface ParsedOtpIdentity {
  kind: OtpIdentityKind;
  /** Store key: the identity as sent, except EVM addresses are lowercased. */
  value: string;
}

/**
 * Parse + normalize an OTP identity. Returns null for anything that is
 * not a Stellar contract id or a Relay wallet address. EVM addresses are
 * lowercased so a checksummed and a lowercase form of the same wallet
 * share one record.
 */
export function parseOtpIdentity(value: unknown): ParsedOtpIdentity | null {
  if (typeof value !== "string") return null;
  if (STELLAR_CONTRACT_ID_PATTERN.test(value)) return { kind: "stellar", value };
  if (RELAY_EVM_ADDRESS_PATTERN.test(value)) return { kind: "relay", value: value.toLowerCase() };
  if (RELAY_COSMOS_ADDRESS_PATTERN.test(value)) return { kind: "relay", value: value.toLowerCase() };
  return null;
}

/** One OTP record per OTP identity (Stellar contract id or Relay wallet address). */
export interface OtpRecord {
  email: string;
  /** Salted SHA-256 hex of the code (SHA-256 of salt bytes || code).
   * Empty once the code is used / invalidated. */
  codeHash: string;
  /** Per-code random salt (16 bytes, hex) for `codeHash`. Empty only on
   * records written before salting existed — those can never verify. */
  codeSalt: string;
  createdAt: number;
  expiresAt: number;
  /** Wrong-code attempts against the current code. */
  attempts: number;
  /** Codes sent in the current hourly window (per wallet + email). */
  sendsInWindow: number;
  /** Start (epoch ms) of the current hourly send window. */
  sendsWindowStart: number;
  resendAvailableAt: number;
  verified: boolean;
  verifiedAt: number | null;
}

export interface EmailOtpRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  socket?: { remoteAddress?: string };
}

export interface EmailOtpResponse {
  /** Raw Node response methods (preferred: work in any Node runtime). */
  writeHead(status: number, headers: Record<string, string>): void;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
  /** Express-style helpers (fallback when raw methods are unavailable). */
  status?(code: number): EmailOtpResponse;
  json?(body: unknown): void;
}

export interface EmailOtpHandlerDeps {
  /** Overrides `createOtpStore()` (tests). */
  store?: OtpStore;
  /**
   * Overrides `createEmailProvider()`. Pass `null` explicitly to simulate
   * a deployment with no email provider configured. When omitted, the
   * provider is built from the environment.
   */
  provider?: EmailProvider | null;
  /** Overrides the module-level rate-limit store (tests). */
  rateLimitStore?: Map<string, { count: number; resetAt: number }>;
  /** Overrides `Date.now()` (tests). */
  now?: () => number;
}

class OtpFailure extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

export function isValidContractId(value: unknown): value is string {
  return typeof value === "string" && STELLAR_CONTRACT_ID_PATTERN.test(value);
}

/** True for any accepted OTP identity (Stellar contract id or Relay wallet address). */
export function isValidOtpIdentity(value: unknown): value is string {
  return parseOtpIdentity(value) !== null;
}

export function isValidEmail(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length <= MAX_EMAIL_LENGTH &&
    EMAIL_PATTERN.test(value.trim())
  );
}

/** Trim and lowercase: verification must match the address the code was sent to. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** 6-digit code from a cryptographic RNG (100000–999999). */
export function generateCode(): string {
  // Rejection sampling: avoids modulo bias from getRandomValues.
  const range = 900_000;
  const limit = Math.floor(0x100000000 / range) * range;
  const sample = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(sample);
    const value = sample[0] as number;
    if (value < limit) return String(100_000 + (value % range));
  }
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Per-code random salt (16 bytes, hex) for `hashCode`. */
export async function generateCodeSalt(): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  return bytesToHex(salt);
}

/**
 * Salted SHA-256 hex of a code: SHA-256(salt bytes || code bytes).
 * Only salted hashes are stored or compared, so a leaked record cannot
 * be brute-forced offline by hashing the 1M possible codes alone —
 * the attacker must also guess the 128-bit salt. Throws on a malformed
 * salt; callers that must fail closed should use `codeMatches`.
 */
export async function hashCode(code: string, saltHex: string): Promise<string> {
  const salt = hexToBytes(saltHex);
  if (!salt || salt.length !== 16) throw new Error("Invalid code salt.");
  const codeBytes = new TextEncoder().encode(code);
  const input = new Uint8Array(salt.length + codeBytes.length);
  input.set(salt, 0);
  input.set(codeBytes, salt.length);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return bytesToHex(new Uint8Array(digest));
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Constant-time comparison of a candidate code against a stored salted
 * hash: the SHA-256 digests are compared byte-by-byte with an
 * accumulated XOR so the result does not leak how many leading bytes
 * matched. Returns false (never throws) on a malformed hash or salt —
 * a record without a valid salt can never verify.
 */
export async function codeMatches(code: string, storedHash: string, saltHex: string): Promise<boolean> {
  const expected = hexToBytes(storedHash);
  if (!expected || expected.length !== 32) return false;
  let actual: Uint8Array | null;
  try {
    actual = hexToBytes(await hashCode(code, saltHex));
  } catch {
    return false;
  }
  if (!actual || actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= (expected[i] as number) ^ (actual[i] as number);
  }
  return diff === 0;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function clientIp(req: EmailOtpRequest): string {
  const forwarded = firstHeader(req.headers["x-forwarded-for"]);
  if (forwarded) return forwarded.split(",")[0]?.trim() || "unknown";
  return req.socket?.remoteAddress || "unknown";
}

function sendJson(res: EmailOtpResponse, status: number, body: unknown): void {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  // Prefer raw Node response methods (see relayer-handler.ts: the
  // Express-style helpers depend on the runtime augmenting the object,
  // and a bare platform 500 once hid a real failure behind them).
  try {
    res.writeHead(status, headers);
    res.end(JSON.stringify(body));
    return;
  } catch {
    // Fall through to the Express-style helpers.
  }
  try {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    res.status?.(status)?.json?.(body);
  } catch {
    try {
      res.end();
    } catch {
      // Nothing left to do: the runtime owns the socket now.
    }
  }
}

function failureBody(error: OtpFailure | string): Record<string, unknown> {
  if (typeof error === "string") return { success: false, error, message: error };
  return {
    success: false,
    error: error.code,
    message: error.message,
    ...(error.extra ?? {}),
  };
}

/**
 * Read the OTP identity from a request body. Accepts `identity` (the
 * current field) or the legacy `contractId` alias; returns the
 * normalized store key (EVM addresses lowercased).
 */
function requireOtpIdentity(body: Record<string, unknown>): string {
  const parsed = parseOtpIdentity(body.identity ?? body.contractId);
  if (!parsed) {
    throw new OtpFailure(
      400,
      "invalid_request",
      "A valid wallet identity is required: a Stellar contract id (C…), a Relay EVM address (0x…), or a Relay QoreChain address (qor1…).",
    );
  }
  return parsed.value;
}

function requireEmail(body: Record<string, unknown>): string {
  if (!isValidEmail(body.email)) {
    throw new OtpFailure(400, "invalid_request", "A valid email address is required.");
  }
  return normalizeEmail(body.email as string);
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

export function createEmailOtpHandler(deps: EmailOtpHandlerDeps = {}) {
  const store = deps.store ?? createOtpStore();
  // `provider: null` passed explicitly means "not configured" (tests);
  // omitted means "build from the environment".
  const provider = deps.provider !== undefined ? deps.provider : createEmailProvider();
  const ipStore = deps.rateLimitStore ?? rateLimitStore;
  const now = deps.now ?? Date.now;

  async function handleSend(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const identity = requireOtpIdentity(body);
    const email = requireEmail(body);

    if (!provider) {
      throw new OtpFailure(
        503,
        "email_not_configured",
        "Email verification is not configured on this deployment. " +
          "Set RESEND_API_KEY (and RESEND_FROM_EMAIL) in the Vercel environment.",
      );
    }

    const startedAt = now();
    const existing = await store.get(identity);

    // A code already waiting for this same wallet + email is gated by the
    // cooldown (both `send` and `resend` mint a fresh code). A different
    // email replaces the record outright, with no cooldown.
    if (
      existing &&
      existing.codeHash &&
      existing.email === email &&
      startedAt < existing.resendAvailableAt
    ) {
      const retryAfterSeconds = Math.ceil((existing.resendAvailableAt - startedAt) / 1000);
      throw new OtpFailure(
        429,
        "resend_cooldown",
        "Please wait before requesting another code.",
        { retryAfterSeconds },
      );
    }

    // Hourly send cap, per wallet + email. The window restarts an hour
    // after it started; a different email starts a fresh window.
    let sendsInWindow = 1;
    let sendsWindowStart = startedAt;
    if (existing && existing.email === email && startedAt - existing.sendsWindowStart < SEND_WINDOW_MS) {
      sendsInWindow = existing.sendsInWindow + 1;
      sendsWindowStart = existing.sendsWindowStart;
      if (existing.sendsInWindow >= MAX_SENDS_PER_HOUR) {
        const retryAfterSeconds = Math.ceil(
          (existing.sendsWindowStart + SEND_WINDOW_MS - startedAt) / 1000,
        );
        throw new OtpFailure(
          429,
          "send_limit_exceeded",
          "Too many codes sent for this wallet. Try again later.",
          { retryAfterSeconds },
        );
      }
    }

    const code = generateCode();
    // Send first, store second: a code the user never receives must not
    // consume their cooldown / hourly quota or leave them waiting on a
    // code that was never sent.
    try {
      await provider.sendVerificationCode(email, code, identity);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "The email service did not respond.";
      throw new OtpFailure(502, "email_send_failed", detail);
    }

    const codeSalt = await generateCodeSalt();
    const record: OtpRecord = {
      email,
      codeHash: await hashCode(code, codeSalt),
      codeSalt,
      createdAt: startedAt,
      expiresAt: startedAt + CODE_TTL_MS,
      attempts: 0,
      sendsInWindow,
      sendsWindowStart,
      resendAvailableAt: startedAt + RESEND_COOLDOWN_MS,
      verified: false,
      verifiedAt: null,
    };
    await store.set(identity, record);
    return {
      success: true,
      sent: true,
      email,
      sentAt: iso(record.createdAt),
      expiresAt: iso(record.expiresAt),
      resendAvailableAt: iso(record.resendAvailableAt),
    };
  }

  async function handleVerify(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const identity = requireOtpIdentity(body);
    const email = requireEmail(body);
    if (typeof body.code !== "string" || !CODE_PATTERN.test(body.code)) {
      throw new OtpFailure(400, "invalid_request", "The code must be 6 digits.");
    }
    const code = body.code;

    const record = await store.get(identity);
    // No record, a different email, or a record whose code is already
    // gone without a lockout (e.g. consumed by a successful verify):
    // nothing is waiting for this wallet + email.
    if (!record || record.email !== email || !record.codeHash) {
      if (
        record &&
        record.email === email &&
        !record.codeHash &&
        record.attempts >= MAX_ATTEMPTS &&
        now() <= record.expiresAt
      ) {
        // Locked-out record kept as a tombstone until its expiry: the
        // code was invalidated by too many wrong attempts.
        throw new OtpFailure(
          400,
          "code_invalidated",
          "Too many incorrect attempts. Request a new code.",
        );
      }
      if (record && !record.codeHash && record.attempts >= MAX_ATTEMPTS) {
        await store.delete(identity);
      }
      throw new OtpFailure(
        400,
        "no_code",
        "No verification code is waiting for this wallet. Request a new code.",
      );
    }

    if (now() > record.expiresAt) {
      await store.delete(identity);
      throw new OtpFailure(400, "code_expired", "That code has expired. Request a new code.");
    }

    if (await codeMatches(code, record.codeHash, record.codeSalt)) {
      const verifiedAt = now();
      // Single-use: the code hash is cleared and the wallet is marked
      // verified. The record is kept so `status` can report the
      // verification (Upstash expires it after 24h).
      await store.set(identity, {
        ...record,
        codeHash: "",
        expiresAt: record.expiresAt,
        verified: true,
        verifiedAt,
      });
      return { success: true, verified: true, email, verifiedAt: iso(verifiedAt) };
    }

    const attempts = record.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      // Lockout: keep the record as a tombstone (code hash cleared) so
      // further verifies answer `code_invalidated` until the old expiry
      // passes, instead of the misleading `no_code`.
      await store.set(identity, { ...record, codeHash: "", attempts });
      throw new OtpFailure(
        400,
        "code_invalidated",
        "Too many incorrect attempts. Request a new code.",
      );
    }
    await store.set(identity, { ...record, attempts });
    throw new OtpFailure(400, "invalid_code", "That code is incorrect.", {
      attemptsRemaining: MAX_ATTEMPTS - attempts,
    });
  }

  async function handleStatus(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const identity = requireOtpIdentity(body);
    const record = await store.get(identity);
    const codeSent = Boolean(record && record.codeHash && now() < record.expiresAt);
    // The account email is never returned here: anyone who knows a
    // wallet identity could otherwise enumerate the address on file
    // with no authentication. Callers that need the address already
    // have it (they typed it to request the code, or hold a local
    // record of the verification).
    return {
      success: true,
      email: null,
      codeSent,
      sentAt: codeSent && record ? iso(record.createdAt) : null,
      expiresAt: codeSent && record ? iso(record.expiresAt) : null,
      resendAvailableAt: codeSent && record ? iso(record.resendAvailableAt) : null,
      verified: record?.verified ?? false,
      verifiedAt: record?.verifiedAt != null ? iso(record.verifiedAt) : null,
      providerConfigured: provider !== null,
      persistentStore: store.persistent,
    };
  }

  return async function emailOtpHandler(
    req: EmailOtpRequest,
    res: EmailOtpResponse,
  ): Promise<void> {
    try {
      if (req.method !== "POST") {
        sendJson(
          res,
          405,
          failureBody(new OtpFailure(405, "method_not_allowed", "Method not allowed.")),
        );
        return;
      }

      const contentLength = Number(firstHeader(req.headers["content-length"]) ?? 0);
      if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
        sendJson(
          res,
          413,
          failureBody(new OtpFailure(413, "request_too_large", "Request is too large.")),
        );
        return;
      }

      // Best-effort per-IP rate limiting (mirrors the relayer): per
      // function instance, so approximate under concurrency.
      const ip = clientIp(req);
      const startedAt = now();
      const bucket = ipStore.get(ip);
      if (!bucket || startedAt >= bucket.resetAt) {
        ipStore.set(ip, { count: 1, resetAt: startedAt + RATE_LIMIT_WINDOW_MS });
      } else if (bucket.count >= RATE_LIMIT_MAX_REQUESTS) {
        sendJson(
          res,
          429,
          failureBody(
            new OtpFailure(429, "rate_limited", "Too many requests. Try again later.", {
              retryAfterSeconds: Math.ceil((bucket.resetAt - startedAt) / 1000),
            }),
          ),
        );
        return;
      } else {
        bucket.count += 1;
      }

      let body: unknown = req.body;
      if (typeof body === "string") {
        if (body.length > MAX_BODY_BYTES) {
          sendJson(
            res,
            413,
            failureBody(new OtpFailure(413, "request_too_large", "Request is too large.")),
          );
          return;
        }
        try {
          body = JSON.parse(body) as unknown;
        } catch {
          sendJson(
            res,
            400,
            failureBody(new OtpFailure(400, "invalid_request", "Invalid request body.")),
          );
          return;
        }
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        sendJson(
          res,
          400,
          failureBody(new OtpFailure(400, "invalid_request", "Invalid request body.")),
        );
        return;
      }
      const payload = body as Record<string, unknown>;

      let result: Record<string, unknown>;
      switch (payload.action) {
        case "send":
        case "resend":
          result = await handleSend(payload);
          break;
        case "verify":
          result = await handleVerify(payload);
          break;
        case "status":
          result = await handleStatus(payload);
          break;
        default:
          throw new OtpFailure(400, "invalid_request", "Unknown action.");
      }
      sendJson(res, 200, result);
    } catch (error) {
      if (error instanceof OtpFailure) {
        sendJson(res, error.status, failureBody(error));
        return;
      }
      sendJson(
        res,
        502,
        failureBody(new OtpFailure(502, "internal_error", "Something went wrong. Try again.")),
      );
    }
  };
}

// No default export: the entry point (`api/email-otp.ts`) loads this module
// dynamically so load failures surface as JSON instead of a bare 500.
