/**
 * OTP record storage for the VAULTORA email verification backend
 * (`POST /api/email-otp`, see `email-otp-handler.ts`).
 *
 * One record per wallet contract id. Only the salted SHA-256 hash of
 * the code is ever stored — never the plaintext code, and no code or
 * hash is ever returned in a response or written to a log.
 *
 * Two implementations:
 *  - `InMemoryOtpStore`: dev / local only. Serverless function instances
 *    do NOT share memory, so on Vercel a code stored by one instance is
 *    invisible to the next request if it lands on another instance, and
 *    every cold start wipes the store. It is the fallback when no
 *    Upstash credentials are configured, and it logs a warning when used
 *    with `NODE_ENV=production` so a misconfigured deployment is loud.
 *  - `UpstashRedisOtpStore`: the production store. Plain `fetch` calls
 *    to the Upstash Redis REST API — no SDK, no new dependency. Keys
 *    expire server-side (code TTL, longer for verified records so the
 *    verified state survives for `status` checks).
 *
 * `createOtpStore()` picks Upstash when `UPSTASH_REDIS_REST_URL` and
 * `UPSTASH_REDIS_REST_TOKEN` are both set, otherwise in-memory. The
 * Vercel Marketplace Upstash integration provisions the same Redis
 * under the legacy KV names (`KV_REST_API_URL` / `KV_REST_API_TOKEN`),
 * so those are accepted as a fallback pair — the UPSTASH_* pair wins
 * when both are set. A half-configured pair (only one of the two
 * variables) warns and falls back to in-memory, like no config at all.
 */
import type { OtpRecord } from "./email-otp-handler.js";

// `process` is declared locally so this file typechecks under the app's
// tsconfig, which does not include `@types/node` (same as relayer-handler).
declare const process: { env: Record<string, string | undefined> };

/** Key prefix for OTP records in Upstash Redis. */
export const OTP_STORE_KEY_PREFIX = "vaultora:email-otp:";

/** A verified record is kept this long so `status` can report it. */
export const OTP_VERIFIED_RECORD_TTL_SECONDS = 24 * 60 * 60;

export interface OtpStore {
  /** True when records survive across function instances / restarts. */
  readonly persistent: boolean;
  get(contractId: string): Promise<OtpRecord | null>;
  set(contractId: string, record: OtpRecord): Promise<void>;
  delete(contractId: string): Promise<void>;
}

export class InMemoryOtpStore implements OtpStore {
  readonly persistent = false;
  private readonly records = new Map<string, OtpRecord>();

  constructor() {
    // Dev/local only: say so loudly if this ever runs in production.
    if (typeof process !== "undefined" && process.env.NODE_ENV === "production") {
      console.warn(
        "[email-otp] Using InMemoryOtpStore in production: verification codes " +
          "do not survive across serverless instances or cold starts. Set " +
          "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to use the " +
          "persistent store.",
      );
    }
  }

  async get(contractId: string): Promise<OtpRecord | null> {
    return this.records.get(contractId) ?? null;
  }

  async set(contractId: string, record: OtpRecord): Promise<void> {
    this.records.set(contractId, { ...record });
  }

  async delete(contractId: string): Promise<void> {
    this.records.delete(contractId);
  }
}

function otpKey(contractId: string): string {
  return `${OTP_STORE_KEY_PREFIX}${contractId}`;
}

/**
 * Upstash Redis store over the plain REST API (no SDK).
 *  - GET  {url}/get/{key}              -> { result: string | null }
 *  - GET  {url}/del/{key}              -> { result: number }
 *  - POST {url} with JSON body ["SET", key, value, "EX", n] -> { result: "OK" }
 * Writes go in the POST body (the documented "POST command in body"
 * form), never in a GET URL: the record contains the recipient's email
 * and the code hash, and URLs are loggable by intermediaries. Auth is a
 * Bearer token. TTL is the code's remaining lifetime (plus a small
 * grace), or 24h for a verified record.
 */
export class UpstashRedisOtpStore implements OtpStore {
  readonly persistent = true;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly now: () => number;

  constructor(restUrl: string, restToken: string, now: () => number = Date.now) {
    this.baseUrl = restUrl.replace(/\/+$/, "");
    this.token = restToken;
    this.now = now;
  }

  private async call(path: string): Promise<unknown> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) {
      throw new Error(`Upstash request failed with status ${res.status}`);
    }
    return (await res.json()) as unknown;
  }

  /** POST a whole Redis command as a JSON array in the request body
   * (Upstash REST "POST command in body" form). Used for writes so the
   * value never appears in a URL. */
  private async callCommand(command: unknown[]): Promise<unknown> {
    const res = await fetch(this.baseUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
    });
    if (!res.ok) {
      throw new Error(`Upstash request failed with status ${res.status}`);
    }
    return (await res.json()) as unknown;
  }

  async get(contractId: string): Promise<OtpRecord | null> {
    const data = (await this.call(`/get/${encodeURIComponent(otpKey(contractId))}`)) as {
      result?: string | null;
    };
    if (!data.result) return null;
    try {
      return JSON.parse(data.result) as OtpRecord;
    } catch {
      return null;
    }
  }

  async set(contractId: string, record: OtpRecord): Promise<void> {
    const ttlSeconds = record.verified
      ? OTP_VERIFIED_RECORD_TTL_SECONDS
      : Math.max(
          60,
          Math.ceil((record.expiresAt - this.now()) / 1000) + 60,
        );
    await this.callCommand([
      "SET",
      otpKey(contractId),
      JSON.stringify(record),
      "EX",
      String(ttlSeconds),
    ]);
  }

  async delete(contractId: string): Promise<void> {
    await this.call(`/del/${encodeURIComponent(otpKey(contractId))}`);
  }
}

/**
 * Pick the store from the environment: Upstash when both REST variables
 * are set, otherwise the dev/local in-memory store (with its production
 * warning). The Vercel Marketplace Upstash integration provisions the
 * legacy KV names, so `KV_REST_API_URL` / `KV_REST_API_TOKEN` are
 * accepted as a fallback pair; the UPSTASH_* pair wins when both are
 * set. `env` is injectable for tests.
 */
export function createOtpStore(
  env: Record<string, string | undefined> = process.env,
  now: () => number = Date.now,
): OtpStore {
  const url = env.UPSTASH_REDIS_REST_URL?.trim() || env.KV_REST_API_URL?.trim();
  const token = env.UPSTASH_REDIS_REST_TOKEN?.trim() || env.KV_REST_API_TOKEN?.trim();
  if (url && token) {
    return new UpstashRedisOtpStore(url, token, now);
  }
  if (url || token) {
    console.warn(
      "[email-otp] Only one of the Upstash Redis REST variables is set; " +
        "falling back to the in-memory store. Set both " +
        "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or both " +
        "KV_REST_API_URL and KV_REST_API_TOKEN) to use the persistent store.",
    );
  }
  return new InMemoryOtpStore();
}
