/**
 * Email OTP verification entry point (`POST /api/email-otp`).
 *
 * Thin wrapper on purpose: this file has NO runtime imports, so it can
 * always load. It dynamically imports the real implementation
 * (`./email-otp-handler`) inside the request handler and answers with
 * JSON even when that import fails — the same pattern as the relayer
 * (`api/relayer.ts`), which exists because on 2026-11-28 the live
 * preview answered a real request with a bare platform 500 and no JSON
 * body while the identical handler code worked locally.
 */
import type { EmailOtpRequest, EmailOtpResponse } from "./email-otp-handler.js";

function sendJsonError(res: EmailOtpResponse, status: number, message: string): void {
  const body = JSON.stringify({ success: false, error: message, message });
  try {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body);
    return;
  } catch {
    // Fall through to the Express-style helpers.
  }
  try {
    res.setHeader("Content-Type", "application/json");
    res.status?.(status)?.json?.({ success: false, error: message, message });
  } catch {
    try {
      res.end();
    } catch {
      // Nothing left to do.
    }
  }
}

export default async function emailOtpEntry(
  req: EmailOtpRequest,
  res: EmailOtpResponse,
): Promise<void> {
  try {
    const { createEmailOtpHandler } = await import("./email-otp-handler.js");
    const handler = createEmailOtpHandler();
    await handler(req, res);
  } catch (error) {
    // Load/start failure: say so in JSON (never a bare platform 500).
    const message =
      error instanceof Error && error.message
        ? `Email OTP failed to start: ${error.message.slice(0, 200)}`
        : "Email OTP failed to start.";
    sendJsonError(res, 502, message);
  }
}
