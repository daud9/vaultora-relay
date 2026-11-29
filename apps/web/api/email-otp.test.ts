/**
 * Unit tests for the email OTP verification backend
 * (`apps/web/api/email-otp-handler.ts`, `email-otp-store.ts`,
 * `email-provider.ts`).
 *
 * The handler is tested through `createEmailOtpHandler` with a fake
 * provider, an in-memory store, and a controllable clock — no real
 * email is sent and no network is touched. Real delivery (a code
 * actually arriving in a mailbox) is NOT covered here: there is no
 * Resend key in this environment, so it can only be verified live
 * once `RESEND_API_KEY` is set on a deployment.
 */
import { describe, expect, it } from "vitest";
import {
  CODE_TTL_MS,
  RESEND_COOLDOWN_MS,
  createEmailOtpHandler,
  hashCode,
} from "./email-otp-handler";
import type { EmailOtpRequest, EmailOtpResponse } from "./email-otp-handler";
import { InMemoryOtpStore } from "./email-otp-store";
import type { OtpStore } from "./email-otp-store";
import { buildVerificationEmail } from "./email-provider";
import type { EmailProvider } from "./email-provider";

const CONTRACT_ID = `C${"A".repeat(55)}`;
const OTHER_CONTRACT_ID = `C${"B".repeat(55)}`;
const EMAIL = "user@example.com";
const BASE_NOW = 1_780_000_000_000;

class FakeProvider implements EmailProvider {
  readonly sent: { email: string; code: string; contractId: string }[] = [];

  async sendVerificationCode(email: string, code: string, contractId: string): Promise<void> {
    this.sent.push({ email, code, contractId });
  }

  get lastCode(): string {
    const last = this.sent[this.sent.length - 1];
    if (!last) throw new Error("no code was sent");
    return last.code;
  }
}

class FailingProvider implements EmailProvider {
  async sendVerificationCode(): Promise<void> {
    throw new Error("The email service did not respond. Try again.");
  }
}

function mockResponse(): {
  res: EmailOtpResponse;
  captured: { status?: number; body?: unknown };
} {
  const captured: { status?: number; body?: unknown } = {};
  const res = {
    writeHead(code: number) {
      captured.status = code;
    },
    setHeader() {},
    end(payload?: string) {
      if (payload) captured.body = JSON.parse(payload);
    },
    status(code: number) {
      captured.status = code;
      return this;
    },
    json(body: unknown) {
      captured.body = body;
    },
  } as unknown as EmailOtpResponse;
  return { res, captured };
}

function mockRequest(
  method: string | undefined,
  body?: unknown,
  headers: Record<string, string> = {},
): EmailOtpRequest {
  return { method, headers, body, socket: { remoteAddress: "127.0.0.1" } };
}

interface Harness {
  handler: ReturnType<typeof createEmailOtpHandler>;
  store: OtpStore;
  provider: FakeProvider;
  clock: { now: number };
  call: (
    body?: unknown,
    method?: string,
  ) => Promise<{ status?: number; body: Record<string, unknown> }>;
}

function makeHarness(provider: EmailProvider = new FakeProvider()): Harness {
  const store = new InMemoryOtpStore();
  const clock = { now: BASE_NOW };
  const handler = createEmailOtpHandler({
    store,
    provider,
    now: () => clock.now,
    rateLimitStore: new Map(),
  });
  const call = async (body?: unknown, method = "POST") => {
    const { res, captured } = mockResponse();
    await handler(mockRequest(method, body), res);
    return {
      status: captured.status,
      body: (captured.body ?? {}) as Record<string, unknown>,
    };
  };
  return {
    handler,
    store,
    provider: provider as FakeProvider,
    clock,
    call,
  };
}

describe("email OTP: send", () => {
  it("sends a code, stores only its hash, and never returns the code", async () => {
    const h = makeHarness();
    const { status, body } = await h.call({
      action: "send",
      contractId: CONTRACT_ID,
      email: EMAIL,
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, sent: true, email: EMAIL });
    expect(typeof body.sentAt).toBe("string");
    expect(typeof body.expiresAt).toBe("string");
    expect(typeof body.resendAvailableAt).toBe("string");
    expect(Date.parse(body.expiresAt as string) - Date.parse(body.sentAt as string)).toBe(
      CODE_TTL_MS,
    );
    expect(
      Date.parse(body.resendAvailableAt as string) - Date.parse(body.sentAt as string),
    ).toBe(RESEND_COOLDOWN_MS);
    // The plaintext code is nowhere in the response.
    expect(JSON.stringify(body)).not.toContain(h.provider.lastCode);
    // Provider got a 6-digit code; the store holds only its SHA-256 hash.
    expect(h.provider.sent).toHaveLength(1);
    expect(h.provider.lastCode).toMatch(/^[0-9]{6}$/);
    const record = await h.store.get(CONTRACT_ID);
    expect(record).not.toBeNull();
    expect(record?.email).toBe(EMAIL);
    expect(record?.codeHash).toBe(await hashCode(h.provider.lastCode));
    expect(record?.codeHash).not.toBe(h.provider.lastCode);
    expect(record?.attempts).toBe(0);
    expect(record?.verified).toBe(false);
  });

  it("rejects an invalid email and sends nothing", async () => {
    const h = makeHarness();
    for (const bad of ["not-an-email", "a@b", "a@b.c", "", "  ", "x".repeat(250) + "@example.com"]) {
      const { status, body } = await h.call({
        action: "send",
        contractId: CONTRACT_ID,
        email: bad,
      });
      expect(status).toBe(400);
      expect(body).toMatchObject({ success: false });
    }
    expect(h.provider.sent).toHaveLength(0);
    expect(await h.store.get(CONTRACT_ID)).toBeNull();
  });

  it("rejects an invalid contract id", async () => {
    const h = makeHarness();
    for (const bad of ["G" + "A".repeat(55), "C" + "A".repeat(54), "C" + "a".repeat(55), "", 123]) {
      const { status } = await h.call({ action: "send", contractId: bad, email: EMAIL });
      expect(status).toBe(400);
    }
    expect(h.provider.sent).toHaveLength(0);
  });

  it("returns 503 and stores nothing when no email provider is configured", async () => {
    const store = new InMemoryOtpStore();
    const handler = createEmailOtpHandler({
      store,
      provider: null,
      now: () => BASE_NOW,
      rateLimitStore: new Map(),
    });
    const { res, captured } = mockResponse();
    await handler(
      mockRequest("POST", { action: "send", contractId: CONTRACT_ID, email: EMAIL }),
      res,
    );
    expect(captured.status).toBe(503);
    expect(captured.body).toMatchObject({
      success: false,
      error: "email_not_configured",
    });
    expect(await store.get(CONTRACT_ID)).toBeNull();
  });

  it("returns 502 and stores nothing when the provider fails", async () => {
    const store = new InMemoryOtpStore();
    const handler = createEmailOtpHandler({
      store,
      provider: new FailingProvider(),
      now: () => BASE_NOW,
      rateLimitStore: new Map(),
    });
    const { res, captured } = mockResponse();
    await handler(
      mockRequest("POST", { action: "send", contractId: CONTRACT_ID, email: EMAIL }),
      res,
    );
    expect(captured.status).toBe(502);
    expect(captured.body).toMatchObject({ success: false, error: "email_send_failed" });
    expect(await store.get(CONTRACT_ID)).toBeNull();
  });

  it("a send for a different email replaces the record", async () => {
    const h = makeHarness();
    await h.call({ action: "send", contractId: CONTRACT_ID, email: EMAIL });
    const firstCode = h.provider.lastCode;
    const { status } = await h.call({
      action: "send",
      contractId: CONTRACT_ID,
      email: "other@example.com",
    });
    expect(status).toBe(200);
    const record = await h.store.get(CONTRACT_ID);
    expect(record?.email).toBe("other@example.com");
    expect(record?.codeHash).toBe(await hashCode(h.provider.lastCode));
    expect(h.provider.lastCode).not.toBe(firstCode);
  });
});

describe("email OTP: verify", () => {
  it("verifies a correct code and the code is single-use", async () => {
    const h = makeHarness();
    await h.call({ action: "send", contractId: CONTRACT_ID, email: EMAIL });
    const code = h.provider.lastCode;
    const { status, body } = await h.call({
      action: "verify",
      contractId: CONTRACT_ID,
      email: EMAIL,
      code,
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, verified: true, email: EMAIL });
    expect(typeof body.verifiedAt).toBe("string");
    // Reusing the same code fails: nothing is waiting any more.
    const reused = await h.call({
      action: "verify",
      contractId: CONTRACT_ID,
      email: EMAIL,
      code,
    });
    expect(reused.status).toBe(400);
    expect(reused.body).toMatchObject({ success: false, error: "no_code" });
  });

  it("counts wrong codes down and locks out at 5 attempts", async () => {
    const h = makeHarness();
    await h.call({ action: "send", contractId: CONTRACT_ID, email: EMAIL });
    const correct = h.provider.lastCode;
    const wrong = correct === "000000" ? "000001" : "000000";
    for (let remaining = 4; remaining >= 1; remaining -= 1) {
      const { status, body } = await h.call({
        action: "verify",
        contractId: CONTRACT_ID,
        email: EMAIL,
        code: wrong,
      });
      expect(status).toBe(400);
      expect(body).toMatchObject({
        success: false,
        error: "invalid_code",
        attemptsRemaining: remaining,
      });
    }
    // 5th wrong attempt invalidates the code.
    const locked = await h.call({
      action: "verify",
      contractId: CONTRACT_ID,
      email: EMAIL,
      code: wrong,
    });
    expect(locked.status).toBe(400);
    expect(locked.body).toMatchObject({ success: false, error: "code_invalidated" });
    // Further verifies still report the lockout (not "no code")...
    const again = await h.call({
      action: "verify",
      contractId: CONTRACT_ID,
      email: EMAIL,
      code: correct,
    });
    expect(again.status).toBe(400);
    expect(again.body).toMatchObject({ success: false, error: "code_invalidated" });
    // ...until the old expiry passes, after which there is no code.
    h.clock.now += CODE_TTL_MS + 1000;
    const afterExpiry = await h.call({
      action: "verify",
      contractId: CONTRACT_ID,
      email: EMAIL,
      code: correct,
    });
    expect(afterExpiry.status).toBe(400);
    expect(afterExpiry.body).toMatchObject({ success: false, error: "no_code" });
  });

  it("rejects an expired code and deletes the record", async () => {
    const h = makeHarness();
    await h.call({ action: "send", contractId: CONTRACT_ID, email: EMAIL });
    const code = h.provider.lastCode;
    h.clock.now += CODE_TTL_MS + 1000;
    const { status, body } = await h.call({
      action: "verify",
      contractId: CONTRACT_ID,
      email: EMAIL,
      code,
    });
    expect(status).toBe(400);
    expect(body).toMatchObject({ success: false, error: "code_expired" });
    expect(await h.store.get(CONTRACT_ID)).toBeNull();
  });

  it("returns no_code when nothing was ever sent", async () => {
    const h = makeHarness();
    const { status, body } = await h.call({
      action: "verify",
      contractId: CONTRACT_ID,
      email: EMAIL,
      code: "123456",
    });
    expect(status).toBe(400);
    expect(body).toMatchObject({ success: false, error: "no_code" });
  });

  it("returns no_code when the email does not match the record", async () => {
    const h = makeHarness();
    await h.call({ action: "send", contractId: CONTRACT_ID, email: EMAIL });
    const { status, body } = await h.call({
      action: "verify",
      contractId: CONTRACT_ID,
      email: "other@example.com",
      code: h.provider.lastCode,
    });
    expect(status).toBe(400);
    expect(body).toMatchObject({ success: false, error: "no_code" });
  });

  it("rejects a malformed code", async () => {
    const h = makeHarness();
    await h.call({ action: "send", contractId: CONTRACT_ID, email: EMAIL });
    for (const bad of ["12345", "1234567", "abcdef", "12345a", 123456]) {
      const { status } = await h.call({
        action: "verify",
        contractId: CONTRACT_ID,
        email: EMAIL,
        code: bad,
      });
      expect(status).toBe(400);
    }
  });
});

describe("email OTP: resend", () => {
  it("enforces the 60s cooldown with retryAfterSeconds, then issues a new code", async () => {
    const h = makeHarness();
    await h.call({ action: "send", contractId: CONTRACT_ID, email: EMAIL });
    const firstCode = h.provider.lastCode;
    const cooled = await h.call({
      action: "resend",
      contractId: CONTRACT_ID,
      email: EMAIL,
    });
    expect(cooled.status).toBe(429);
    expect(cooled.body).toMatchObject({
      success: false,
      error: "resend_cooldown",
      retryAfterSeconds: 60,
    });
    expect(h.provider.sent).toHaveLength(1);

    h.clock.now += 61 * 1000;
    const { status, body } = await h.call({
      action: "resend",
      contractId: CONTRACT_ID,
      email: EMAIL,
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, sent: true });
    expect(h.provider.sent).toHaveLength(2);
    const secondCode = h.provider.lastCode;
    expect(secondCode).not.toBe(firstCode);
    // The old code is dead.
    const old = await h.call({
      action: "verify",
      contractId: CONTRACT_ID,
      email: EMAIL,
      code: firstCode,
    });
    expect(old.status).toBe(400);
    expect(old.body).toMatchObject({ success: false, error: "invalid_code" });
    // The new code works.
    const fresh = await h.call({
      action: "verify",
      contractId: CONTRACT_ID,
      email: EMAIL,
      code: secondCode,
    });
    expect(fresh.status).toBe(200);
    expect(fresh.body).toMatchObject({ success: true, verified: true });
  });
});

describe("email OTP: send cap", () => {
  it("allows 5 sends per hour per wallet+email, then 429s until the window rolls", async () => {
    const h = makeHarness();
    for (let i = 0; i < 5; i += 1) {
      const { status } = await h.call({
        action: "send",
        contractId: CONTRACT_ID,
        email: EMAIL,
      });
      expect(status).toBe(200);
      h.clock.now += 61 * 1000;
    }
    const capped = await h.call({
      action: "send",
      contractId: CONTRACT_ID,
      email: EMAIL,
    });
    expect(capped.status).toBe(429);
    expect(capped.body).toMatchObject({
      success: false,
      error: "send_limit_exceeded",
    });
    expect(typeof capped.body.retryAfterSeconds).toBe("number");
    expect(h.provider.sent).toHaveLength(5);

    // A different wallet is not capped by this wallet's sends.
    const other = await h.call({
      action: "send",
      contractId: OTHER_CONTRACT_ID,
      email: EMAIL,
    });
    expect(other.status).toBe(200);

    // After the hour window rolls, sending works again.
    h.clock.now += 60 * 60 * 1000;
    const rolled = await h.call({
      action: "send",
      contractId: CONTRACT_ID,
      email: EMAIL,
    });
    expect(rolled.status).toBe(200);
  });
});

describe("email OTP: status", () => {
  it("reflects each state: empty, sent, verified", async () => {
    const h = makeHarness();
    const empty = await h.call({ action: "status", contractId: CONTRACT_ID });
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({
      success: true,
      email: null,
      codeSent: false,
      sentAt: null,
      expiresAt: null,
      resendAvailableAt: null,
      verified: false,
      verifiedAt: null,
      providerConfigured: true,
      persistentStore: false,
    });
    // No code or hash anywhere in a status response.
    expect(JSON.stringify(empty.body)).not.toContain("codeHash");

    await h.call({ action: "send", contractId: CONTRACT_ID, email: EMAIL });
    const sent = await h.call({ action: "status", contractId: CONTRACT_ID });
    expect(sent.body).toMatchObject({
      email: EMAIL,
      codeSent: true,
      verified: false,
      verifiedAt: null,
    });
    expect(typeof sent.body.sentAt).toBe("string");
    expect(typeof sent.body.expiresAt).toBe("string");
    expect(JSON.stringify(sent.body)).not.toContain(h.provider.lastCode);

    const verified = await h.call({
      action: "verify",
      contractId: CONTRACT_ID,
      email: EMAIL,
      code: h.provider.lastCode,
    });
    expect(verified.status).toBe(200);
    const done = await h.call({ action: "status", contractId: CONTRACT_ID });
    expect(done.body).toMatchObject({
      email: EMAIL,
      codeSent: false,
      sentAt: null,
      verified: true,
    });
    expect(typeof done.body.verifiedAt).toBe("string");
  });

  it("reports providerConfigured false when no provider is set", async () => {
    const handler = createEmailOtpHandler({
      store: new InMemoryOtpStore(),
      provider: null,
      now: () => BASE_NOW,
      rateLimitStore: new Map(),
    });
    const { res, captured } = mockResponse();
    await handler(mockRequest("POST", { action: "status", contractId: CONTRACT_ID }), res);
    expect(captured.status).toBe(200);
    expect(captured.body).toMatchObject({ success: true, providerConfigured: false });
  });
});

describe("email OTP: request handling", () => {
  it("rejects non-POST with 405", async () => {
    const h = makeHarness();
    const { status, body } = await h.call(undefined, "GET");
    expect(status).toBe(405);
    expect(body).toMatchObject({ success: false, error: "method_not_allowed" });
  });

  it("rejects unknown actions, bad JSON and missing fields with 400", async () => {
    const h = makeHarness();
    const unknown = await h.call({ action: "explode", contractId: CONTRACT_ID });
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({ success: false });

    const badJson = await h.call("{not json");
    expect(badJson.status).toBe(400);
    expect(badJson.body).toMatchObject({ success: false });

    const missing = await h.call({ action: "send", contractId: CONTRACT_ID });
    expect(missing.status).toBe(400);

    const noAction = await h.call({ contractId: CONTRACT_ID });
    expect(noAction.status).toBe(400);
  });

  it("rate-limits per IP: 20 requests per 10 minutes", async () => {
    const h = makeHarness();
    for (let i = 0; i < 20; i += 1) {
      const { status } = await h.call({ action: "status", contractId: CONTRACT_ID });
      expect(status).toBe(200);
    }
    const limited = await h.call({ action: "status", contractId: CONTRACT_ID });
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ success: false, error: "rate_limited" });
    // After the window rolls, requests work again.
    h.clock.now += 10 * 60 * 1000 + 1000;
    const rolled = await h.call({ action: "status", contractId: CONTRACT_ID });
    expect(rolled.status).toBe(200);
  });
});

describe("email OTP: content", () => {
  it("builds an email with the code, wallet, and no-keys warning", () => {
    const message = buildVerificationEmail(EMAIL, "123456", CONTRACT_ID);
    expect(message.subject).toBe("Your VAULTORA verification code");
    expect(message.to).toBe(EMAIL);
    expect(message.text).toContain("123456");
    expect(message.text).toContain("valid for 10 minutes");
    expect(message.text).toContain(CONTRACT_ID);
    expect(message.text).toContain("Never share this code");
    expect(message.text).toContain("If you did not request this code");
    expect(message.text).toContain("cannot restore your wallet");
    expect(message.text).toContain("no keys or secrets");
    expect(message.html).toContain("123456");
    expect(message.html).toContain(CONTRACT_ID);
    expect(message.text).not.toMatch(/seed|private key/i);
  });
});
