/**
 * Email delivery for the VAULTORA email verification backend
 * (`POST /api/email-otp`, see `email-otp-handler.ts`).
 *
 * `ResendEmailProvider` sends through the Resend HTTP API with plain
 * `fetch` — no SDK, no new dependency. The API key comes from the
 * `RESEND_API_KEY` env var; `createEmailProvider()` returns `null` when
 * it is unset, and the handler then answers `send`/`resend` with
 * 503 `email_not_configured` and stores nothing.
 *
 * Email content (`buildVerificationEmail`, pure and unit-testable):
 *  - the 6-digit code, valid for 5 minutes
 *  - the wallet's public contract address (a `C…` address is public
 *    information, safe to include)
 *  - "Never share this code" / "If you did not request this, ignore it"
 *  - a clear line that email alone cannot restore the wallet and that
 *    the email contains no keys or secrets
 *  - never any private key, seed phrase, or secret (there are none to
 *    include — the code is the only secret, and it is single-use)
 *
 * The sender defaults to `VAULTORA <onboarding@resend.dev>`; production
 * should set `RESEND_FROM_EMAIL` to an address on a verified domain
 * (Resend only delivers from `onboarding@resend.dev` to the account
 * owner's own address otherwise).
 */
// `process` is declared locally so this file typechecks under the app's
// tsconfig, which does not include `@types/node` (same as relayer-handler).
declare const process: { env: Record<string, string | undefined> };

export const RESEND_API_URL = "https://api.resend.com/emails";
export const DEFAULT_FROM_EMAIL = "VAULTORA <onboarding@resend.dev>";
export const VERIFICATION_EMAIL_SUBJECT = "Your VAULTORA verification code";

export interface EmailProvider {
  sendVerificationCode(email: string, code: string, contractId: string): Promise<void>;
  /** Relay notifications. Optional so existing providers stay compatible. */
  sendRelayNotification?(message: RelayEmail): Promise<void>;
}

export interface RelayEmail {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Escape a value interpolated into an HTML email body. File names,
 * addresses and event text are attacker-controllable, so nothing goes
 * into `html` unescaped; the plain-text body keeps the raw value. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Relay "document received" notification. Contains only the doc id, sender
 * address, file name and expiry — never the document, never a key, never a
 * download link that bypasses verification. The recipient still has to open
 * Relay and verify the commitment before the file is shown.
 */
export function buildRelayDocumentReceivedEmail(args: {
  email: string;
  docId: string;
  senderAddress: string;
  fileName: string;
  expiresAt: string | null;
  appBaseUrl: string;
  from?: string;
}): RelayEmail {
  const link = `${args.appBaseUrl.replace(/\/+$/, "")}/#relay/received`;
  const subject = "You received a secure document via VAULTORA Relay";
  const text =
    `You received an encrypted document via VAULTORA Relay.\n\n` +
    `From: ${args.senderAddress}\nFile: ${args.fileName}\nDocument ID: ${args.docId}\n` +
    (args.expiresAt ? `Expires: ${args.expiresAt}\n` : ``) +
    `\nOpen it in Relay to verify and decrypt it: ${link}\n\n` +
    `The document was encrypted for you before upload. Only you can decrypt it. ` +
    `If you were not expecting this document, do not open it.\n`;
  const html =
    `<p>You received an encrypted document via VAULTORA Relay.</p>` +
    `<p>From: <code>${escapeHtml(args.senderAddress)}</code><br>File: ${escapeHtml(args.fileName)}<br>Document ID: <code>${escapeHtml(args.docId)}</code>` +
    (args.expiresAt ? `<br>Expires: ${escapeHtml(args.expiresAt)}` : ``) +
    `</p><p><a href="${escapeHtml(link)}">Open it in Relay to verify and decrypt it</a></p>` +
    `<p>The document was encrypted for you before upload. Only you can decrypt it. ` +
    `If you were not expecting this document, do not open it.</p>`;
  return { from: args.from ?? DEFAULT_FROM_EMAIL, to: args.email, subject, text, html };
}

/** Relay security notification (new device unlock, revocation, failed unlocks). No secrets, no codes. */
export function buildRelaySecurityEmail(args: {
  email: string;
  event: string;
  detail: string;
  appBaseUrl: string;
  from?: string;
}): RelayEmail {
  const link = `${args.appBaseUrl.replace(/\/+$/, "")}/#relay/security`;
  const subject = `VAULTORA Relay security notice: ${args.event}`;
  const text =
    `VAULTORA Relay security notice.\n\nEvent: ${args.event}\n${args.detail}\n\n` +
    `Review your Relay security settings: ${link}\n\n` +
    `If this was not you, lock your Relay wallet from that page and contact support. ` +
    `This email contains no keys or recovery codes.\n`;
  const html =
    `<p>VAULTORA Relay security notice.</p><p>Event: <strong>${escapeHtml(args.event)}</strong><br>${escapeHtml(args.detail)}</p>` +
    `<p><a href="${escapeHtml(link)}">Review your Relay security settings</a></p>` +
    `<p>If this was not you, lock your Relay wallet from that page. ` +
    `This email contains no keys or recovery codes.</p>`;
  return { from: args.from ?? DEFAULT_FROM_EMAIL, to: args.email, subject, text, html };
}

export interface VerificationEmail {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * Build the verification email. Pure: no I/O, no secrets beyond the
 * one-time code passed in (which the caller generated and hashed).
 */
export function buildVerificationEmail(
  email: string,
  code: string,
  contractId: string,
  from: string = DEFAULT_FROM_EMAIL,
): VerificationEmail {
  const subject = VERIFICATION_EMAIL_SUBJECT;
  const text =
    `Your VAULTORA verification code is: ${code}\n\n` +
    `It is valid for 5 minutes.\n\n` +
    `Wallet: ${contractId}\n\n` +
    `Never share this code with anyone. VAULTORA will never ask you for it.\n` +
    `If you did not request this code, you can safely ignore this email.\n\n` +
    `This email alone cannot restore your wallet, and it contains no keys ` +
    `or secrets. Keep your passkey and your recovery backup safe.`;
  const html =
    `<p>Your VAULTORA verification code is:</p>` +
    `<p style="font-size: 28px; font-weight: bold; letter-spacing: 4px;">${escapeHtml(code)}</p>` +
    `<p>It is valid for 5 minutes.</p>` +
    `<p>Wallet: <code>${escapeHtml(contractId)}</code></p>` +
    `<p>Never share this code with anyone. VAULTORA will never ask you for it.</p>` +
    `<p>If you did not request this code, you can safely ignore this email.</p>` +
    `<p>This email alone cannot restore your wallet, and it contains no keys or secrets. ` +
    `Keep your passkey and your recovery backup safe.</p>`;
  return { from, to: email, subject, text, html };
}

export class ResendEmailProvider implements EmailProvider {
  private readonly apiKey: string;
  private readonly from: string;

  constructor(apiKey: string, from: string = DEFAULT_FROM_EMAIL) {
    this.apiKey = apiKey;
    this.from = from;
  }

  async sendVerificationCode(email: string, code: string, contractId: string): Promise<void> {
    const message = buildVerificationEmail(email, code, contractId, this.from);
    let res: Response;
    try {
      res = await fetch(RESEND_API_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: message.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
        }),
      });
    } catch {
      throw new Error("The email service did not respond. Try again.");
    }
    if (!res.ok) {
      // Do not echo the provider body: it can contain account details.
      throw new Error(`The email service rejected the message (status ${res.status}). Try again.`);
    }
  }

  async sendRelayNotification(message: RelayEmail): Promise<void> {
    let res: Response;
    try {
      res = await fetch(RESEND_API_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: message.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
        }),
      });
    } catch {
      throw new Error("The email service did not respond. Try again.");
    }
    if (!res.ok) {
      throw new Error(`The email service rejected the message (status ${res.status}). Try again.`);
    }
  }
}

/**
 * Build the provider from the environment, or `null` when email is not
 * configured. `env` is injectable for tests.
 */
export function createEmailProvider(
  env: Record<string, string | undefined> = process.env,
): EmailProvider | null {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) return null;
  const from = env.RESEND_FROM_EMAIL?.trim() || DEFAULT_FROM_EMAIL;
  return new ResendEmailProvider(apiKey, from);
}
