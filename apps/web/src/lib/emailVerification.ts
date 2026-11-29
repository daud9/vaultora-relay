/**
 * Client for the server-side email OTP verification endpoint
 * (POST /api/email-otp). The server owns code generation, expiry,
 * attempt limits and resend cooldowns; this module only transports
 * requests and maps errors for display.
 *
 * SECURITY: an OTP code must never be written to localStorage (or any
 * other persistent storage) and must never be logged. Codes live only
 * in React state for the lifetime of the verification screen.
 */

export interface VerificationState {
  email: string | null;
  codeSent: boolean;
  sentAt: string | null;
  expiresAt: string | null;
  resendAvailableAt: string | null;
  verified: boolean;
  verifiedAt: string | null;
  providerConfigured: boolean;
  persistentStore: boolean;
}

export interface SendCodeResult {
  email: string;
  sentAt: string;
  expiresAt: string;
  resendAvailableAt: string;
}

export interface VerifyCodeResult {
  email: string;
  verifiedAt: string;
}

const ENDPOINT = "/api/email-otp";

/** Error thrown when the OTP endpoint answers with success:false. */
export class EmailOtpError extends Error {
  code: string;
  retryAfterSeconds?: number;
  attemptsRemaining?: number;
  status: number;

  constructor(
    message: string,
    code: string,
    status: number,
    opts?: { retryAfterSeconds?: number; attemptsRemaining?: number },
  ) {
    super(message);
    this.name = "EmailOtpError";
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = opts?.retryAfterSeconds;
    this.attemptsRemaining = opts?.attemptsRemaining;
  }
}

type OtpAction = "send" | "resend" | "verify" | "status";

async function postOtp(
  action: OtpAction,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...body }),
    });
  } catch {
    throw new EmailOtpError(
      "The verification service could not be reached. Check your connection and try again.",
      "network_error",
      0,
    );
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new EmailOtpError(
      "The verification service returned an unreadable response. Try again.",
      "bad_response",
      response.status,
    );
  }
  if (payload.success !== true) {
    const code = typeof payload.error === "string" ? payload.error : "otp_error";
    const message =
      typeof payload.message === "string" && payload.message.trim()
        ? payload.message
        : friendlyErrorMessage(code);
    throw new EmailOtpError(message, code, response.status, {
      retryAfterSeconds:
        typeof payload.retryAfterSeconds === "number" ? payload.retryAfterSeconds : undefined,
      attemptsRemaining:
        typeof payload.attemptsRemaining === "number" ? payload.attemptsRemaining : undefined,
    });
  }
  return payload;
}

/** Human-readable fallback for known server error codes. */
export function friendlyErrorMessage(code: string): string {
  switch (code) {
    case "email_not_configured":
      return "Email verification is not configured on this deployment yet. Ask the VAULTORA operator to configure an email provider, then try again.";
    case "invalid_code":
      return "That code is not correct. Check the email and try again.";
    case "code_expired":
      return "That code has expired. Request a new code.";
    case "code_not_found":
    case "no_code":
      return "No verification code is waiting for this wallet. Request a new code.";
    case "code_invalidated":
      return "That code was replaced by a newer one. Use the latest code sent to your email.";
    case "too_many_attempts":
      return "Too many incorrect attempts. Request a new code.";
    case "rate_limited":
      return "Too many codes requested. Wait a while before requesting another.";
    case "resend_too_soon":
      return "Wait for the cooldown to end before requesting another code.";
    case "invalid_email":
      return "Enter a valid email address, for example you@example.com.";
    case "network_error":
      return "The verification service could not be reached. Check your connection and try again.";
    default:
      return "Email verification failed. Try again.";
  }
}

export async function requestCode(contractId: string, email: string): Promise<SendCodeResult> {
  const payload = await postOtp("send", { contractId, email: email.trim() });
  return {
    email: String(payload.email ?? email.trim()),
    sentAt: String(payload.sentAt ?? new Date().toISOString()),
    expiresAt: String(payload.expiresAt ?? ""),
    resendAvailableAt: String(payload.resendAvailableAt ?? ""),
  };
}

export async function resendCode(contractId: string, email: string): Promise<SendCodeResult> {
  const payload = await postOtp("resend", { contractId, email: email.trim() });
  return {
    email: String(payload.email ?? email.trim()),
    sentAt: String(payload.sentAt ?? new Date().toISOString()),
    expiresAt: String(payload.expiresAt ?? ""),
    resendAvailableAt: String(payload.resendAvailableAt ?? ""),
  };
}

export async function verifyCode(
  contractId: string,
  email: string,
  code: string,
): Promise<VerifyCodeResult> {
  const payload = await postOtp("verify", {
    contractId,
    email: email.trim(),
    code: normalizeCode(code),
  });
  return {
    email: String(payload.email ?? email.trim()),
    verifiedAt: String(payload.verifiedAt ?? new Date().toISOString()),
  };
}

export async function fetchVerificationStatus(contractId: string): Promise<VerificationState> {
  const payload = await postOtp("status", { contractId });
  return {
    email: typeof payload.email === "string" ? payload.email : null,
    codeSent: payload.codeSent === true,
    sentAt: typeof payload.sentAt === "string" ? payload.sentAt : null,
    expiresAt: typeof payload.expiresAt === "string" ? payload.expiresAt : null,
    resendAvailableAt:
      typeof payload.resendAvailableAt === "string" ? payload.resendAvailableAt : null,
    verified: payload.verified === true,
    verifiedAt: typeof payload.verifiedAt === "string" ? payload.verifiedAt : null,
    providerConfigured: payload.providerConfigured === true,
    persistentStore: payload.persistentStore === true,
  };
}

/** Strip everything but digits, cap at 6 characters. */
export function normalizeCode(value: string): string {
  return value.replace(/\D/g, "").slice(0, 6);
}

export function isCompleteCode(value: string): boolean {
  return normalizeCode(value).length === 6;
}

/** Milliseconds from `now` until an ISO timestamp (never negative). */
export function msUntil(isoTimestamp: string | null | undefined, now = Date.now()): number {
  if (!isoTimestamp) return 0;
  const target = Date.parse(isoTimestamp);
  if (Number.isNaN(target)) return 0;
  return Math.max(0, target - now);
}

/** Format a millisecond duration as m:ss (e.g. 9:59). */
export function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
