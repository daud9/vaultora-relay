import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EmailOtpError,
  fetchVerificationStatus,
  formatCountdown,
  friendlyErrorMessage,
  isCompleteCode,
  msUntil,
  normalizeCode,
  requestCode,
  resendCode,
  verifyCode,
} from "./emailVerification";

function jsonResponse(payload: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => payload } as Response;
}

describe("OTP code helpers", () => {
  it("normalizes codes to at most 6 digits", () => {
    expect(normalizeCode("12 34-56")).toBe("123456");
    expect(normalizeCode("1234567")).toBe("123456");
    expect(normalizeCode("abc")).toBe("");
    expect(normalizeCode("")).toBe("");
  });

  it("reports completeness only for 6 digits", () => {
    expect(isCompleteCode("123456")).toBe(true);
    expect(isCompleteCode("12345")).toBe(false);
    expect(isCompleteCode("1234567")).toBe(true);
  });

  it("computes countdowns that never go negative", () => {
    const now = Date.parse("2026-11-29T12:00:00.000Z");
    expect(msUntil("2026-11-29T12:10:00.000Z", now)).toBe(600_000);
    expect(msUntil("2026-11-29T11:59:00.000Z", now)).toBe(0);
    expect(msUntil(null, now)).toBe(0);
    expect(msUntil("not-a-date", now)).toBe(0);
    expect(formatCountdown(599_000)).toBe("9:59");
    expect(formatCountdown(60_000)).toBe("1:00");
    expect(formatCountdown(0)).toBe("0:00");
  });
});

describe("email OTP client", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends a code with the documented request shape", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        success: true,
        sent: true,
        email: "you@example.com",
        sentAt: "2026-11-29T12:00:00.000Z",
        expiresAt: "2026-11-29T12:10:00.000Z",
        resendAvailableAt: "2026-11-29T12:01:00.000Z",
      }),
    );
    const result = await requestCode("CABC", "  you@example.com ");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/email-otp",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ action: "send", contractId: "CABC", email: "you@example.com" }),
      }),
    );
    expect(result.expiresAt).toBe("2026-11-29T12:10:00.000Z");
    expect(result.resendAvailableAt).toBe("2026-11-29T12:01:00.000Z");
  });

  it("resends with the resend action", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        success: true,
        sent: true,
        email: "you@example.com",
        sentAt: "2026-11-29T12:00:00.000Z",
        expiresAt: "2026-11-29T12:10:00.000Z",
        resendAvailableAt: "2026-11-29T12:01:00.000Z",
      }),
    );
    await resendCode("CABC", "you@example.com");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).action).toBe("resend");
  });

  it("verifies a code and maps server errors with attempts remaining", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: true, verified: true, email: "you@example.com", verifiedAt: "2026-11-29T12:02:00.000Z" }),
    );
    const ok = await verifyCode("CABC", "you@example.com", "123 456");
    expect(ok.verifiedAt).toBe("2026-11-29T12:02:00.000Z");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).code).toBe("123456");

    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { success: false, error: "invalid_code", message: "That code is not correct.", attemptsRemaining: 4 },
        400,
      ),
    );
    const error = await verifyCode("CABC", "you@example.com", "000000").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmailOtpError);
    expect((error as EmailOtpError).code).toBe("invalid_code");
    expect((error as EmailOtpError).attemptsRemaining).toBe(4);
    expect((error as EmailOtpError).message).toMatch(/not correct/);
  });

  it("surfaces email_not_configured (503) without advancing the caller", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { success: false, error: "email_not_configured", message: "Email is not configured on this deployment." },
        503,
      ),
    );
    const error = await requestCode("CABC", "you@example.com").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmailOtpError);
    expect((error as EmailOtpError).code).toBe("email_not_configured");
    expect((error as EmailOtpError).status).toBe(503);
    expect(friendlyErrorMessage("email_not_configured")).toMatch(/not configured/i);
  });

  it("maps a network failure to a friendly error", async () => {
    fetchMock.mockRejectedValueOnce(new Error("fetch failed"));
    const error = await fetchVerificationStatus("CABC").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmailOtpError);
    expect((error as EmailOtpError).code).toBe("network_error");
  });

  it("reads the status shape", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        email: "you@example.com",
        codeSent: true,
        sentAt: "2026-11-29T12:00:00.000Z",
        expiresAt: "2026-11-29T12:10:00.000Z",
        resendAvailableAt: "2026-11-29T12:01:00.000Z",
        verified: false,
        verifiedAt: null,
        providerConfigured: true,
        persistentStore: true,
      }),
    );
    const status = await fetchVerificationStatus("CABC");
    expect(status.codeSent).toBe(true);
    expect(status.verified).toBe(false);
    expect(status.providerConfigured).toBe(true);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).action).toBe("status");
  });

  it("never writes an OTP code to localStorage", async () => {
    const setItem = vi.spyOn(window.localStorage, "setItem");
    try {
      fetchMock.mockResolvedValue(
        jsonResponse({ success: true, verified: true, email: "you@example.com", verifiedAt: "2026-11-29T12:02:00.000Z" }),
      );
      await requestCode("CABC", "you@example.com");
      await verifyCode("CABC", "you@example.com", "123456");
      await fetchVerificationStatus("CABC");
      for (const call of setItem.mock.calls) {
        expect(String(call[1])).not.toContain("123456");
      }
    } finally {
      setItem.mockRestore();
    }
  });
});
