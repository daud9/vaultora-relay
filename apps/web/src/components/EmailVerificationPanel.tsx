import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, ClipboardEvent, KeyboardEvent } from "react";
import { formatCountdown, isCompleteCode, msUntil, normalizeCode } from "../lib/emailVerification";

export interface EmailVerificationPanelProps {
  /** "email" = step 2 (enter address), "verify" = steps 3–4 (enter code). */
  stage: "email" | "verify";
  email: string;
  onEmailChange: (email: string) => void;
  onSend: () => void;
  onVerify: () => void;
  onResend: () => void;
  onChangeEmail: () => void;
  /** The 6-digit code, held in React state only — never persisted. */
  code: string;
  onCodeChange: (code: string) => void;
  /** Busy sending or verifying. */
  busy: boolean;
  resendBusy?: boolean;
  error: string;
  /** Server timestamps (ISO) driving the live countdowns. */
  sentAt?: string | null;
  expiresAt?: string | null;
  resendAvailableAt?: string | null;
  /** Set once the server confirms the email. */
  verifiedEmail?: string | null;
  /** Wallet address shown in the WalletDetails section (email stage). */
  walletAddress?: string;
  onCopyAddress?: () => void;
  addressCopied?: boolean;
}

function useNowTick(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function OtpInput({
  code,
  onCodeChange,
  disabled,
}: {
  code: string;
  onCodeChange: (code: string) => void;
  disabled: boolean;
}) {
  const inputsRef = useRef<(HTMLInputElement | null)[]>([]);
  const digits = Array.from({ length: 6 }, (_, i) => normalizeCode(code)[i] ?? "");

  function setCodeAt(index: number, digit: string) {
    const current = normalizeCode(code).split("");
    while (current.length < 6) current.push("");
    current[index] = digit;
    onCodeChange(current.join("").slice(0, 6));
  }

  function handleChange(index: number, event: ChangeEvent<HTMLInputElement>) {
    const value = normalizeCode(event.currentTarget.value);
    if (!value) {
      setCodeAt(index, "");
      return;
    }
    // A multi-digit change here means autofill/paste into one box.
    if (value.length > 1) {
      onCodeChange(normalizeCode(value));
      inputsRef.current[Math.min(5, index + value.length - 1)]?.focus();
      return;
    }
    setCodeAt(index, value);
    if (index < 5) inputsRef.current[index + 1]?.focus();
  }

  function handleKeyDown(index: number, event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Backspace") {
      if (digits[index]) {
        setCodeAt(index, "");
      } else if (index > 0) {
        event.preventDefault();
        inputsRef.current[index - 1]?.focus();
        setCodeAt(index - 1, "");
      }
    } else if (event.key === "ArrowLeft" && index > 0) {
      event.preventDefault();
      inputsRef.current[index - 1]?.focus();
    } else if (event.key === "ArrowRight" && index < 5) {
      event.preventDefault();
      inputsRef.current[index + 1]?.focus();
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLInputElement>) {
    event.preventDefault();
    const pasted = normalizeCode(event.clipboardData.getData("text"));
    if (!pasted) return;
    onCodeChange(pasted);
    inputsRef.current[Math.min(5, pasted.length - 1)]?.focus();
  }

  return (
    <div className="otp-inputs" role="group" aria-label="6-digit verification code">
      {digits.map((digit, index) => (
        <input
          key={index}
          ref={(el) => {
            inputsRef.current[index] = el;
          }}
          className="otp-box"
          type="text"
          inputMode="numeric"
          autoComplete={index === 0 ? "one-time-code" : "off"}
          aria-label={`Digit ${index + 1} of 6`}
          maxLength={1}
          value={digit}
          disabled={disabled}
          onChange={(event) => handleChange(index, event)}
          onKeyDown={(event) => handleKeyDown(index, event)}
          onPaste={handlePaste}
        />
      ))}
    </div>
  );
}

export default function EmailVerificationPanel(props: EmailVerificationPanelProps) {
  const {
    stage, email, onEmailChange, onSend, onVerify, onResend, onChangeEmail,
    code, onCodeChange, busy, resendBusy, error, expiresAt, resendAvailableAt,
    verifiedEmail, walletAddress, onCopyAddress, addressCopied,
  } = props;
  const now = useNowTick(stage === "verify");
  const expiresInMs = stage === "verify" ? msUntil(expiresAt, now) : 0;
  const resendInMs = stage === "verify" ? msUntil(resendAvailableAt, now) : 0;
  const codeComplete = isCompleteCode(code);

  if (stage === "email") {
    return (
      <div className="email-verification">
        <h3>Secure your account.</h3>
        <p className="panel-copy">
          Add your email address to receive important account notifications and recovery
          instructions.
        </p>
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            onSend();
          }}
        >
          <label className="field-label" htmlFor="passkey-verify-email">
            Email address
          </label>
          <input
            id="passkey-verify-email"
            className="email-input"
            type="email"
            autoComplete="email"
            inputMode="email"
            value={email}
            onChange={(event) => onEmailChange(event.currentTarget.value)}
            placeholder="you@example.com"
            maxLength={254}
            disabled={busy}
            required
          />
          {error && (
            <div role="alert" className="form-error">
              {error}
            </div>
          )}
          <div className="dialog-actions onboarding-actions">
            <button className="button button-primary" type="submit" disabled={busy}>
              {busy ? "Sending…" : "Send verification code"}
            </button>
          </div>
        </form>
        {walletAddress && (
          <details className="wallet-details">
            <summary>Wallet details</summary>
            <dl className="wallet-details-list">
              <div>
                <dt>Smart-account address</dt>
                <dd>
                  <code className="wallet-details-address">{walletAddress}</code>
                  {onCopyAddress && (
                    <button
                      type="button"
                      className="button button-secondary wallet-details-copy"
                      onClick={onCopyAddress}
                    >
                      {addressCopied ? "Copied" : "Copy"}
                    </button>
                  )}
                </dd>
              </div>
              <div>
                <dt>Network</dt>
                <dd>Stellar Testnet</dd>
              </div>
              <div>
                <dt>Wallet status</dt>
                <dd>Deployed — confirmed on-chain</dd>
              </div>
              <div>
                <dt>Passkey status</dt>
                <dd>Created on this device</dd>
              </div>
            </dl>
          </details>
        )}
        <p className="fine-print">
          You cannot skip this step. The code expires in 10 minutes and can be resent after a
          short wait.
        </p>
      </div>
    );
  }

  return (
    <div className="email-verification">
      <h3>Check your email</h3>
      <p className="panel-copy">
        We sent a 6-digit code to <strong>{email}</strong>. It expires in{" "}
        {expiresInMs > 0 ? formatCountdown(expiresInMs) : "10 minutes"} — enter it below to
        verify this address.
      </p>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          onVerify();
        }}
      >
        <OtpInput code={code} onCodeChange={onCodeChange} disabled={busy} />
        {error && (
          <div role="alert" className="form-error">
            {error}
          </div>
        )}
        <div className="dialog-actions onboarding-actions">
          <button
            className="button button-primary"
            type="submit"
            disabled={busy || !codeComplete}
          >
            {busy ? "Verifying…" : "Verify email"}
          </button>
          <button
            className="button button-secondary"
            type="button"
            onClick={onResend}
            disabled={busy || resendBusy || resendInMs > 0}
          >
            {resendBusy
              ? "Sending…"
              : resendInMs > 0
                ? `Resend code (${formatCountdown(resendInMs)})`
                : "Resend code"}
          </button>
          <button
            className="button button-secondary"
            type="button"
            onClick={onChangeEmail}
            disabled={busy}
          >
            Change email
          </button>
        </div>
      </form>
      {verifiedEmail && (
        <p className="cloud-feedback" role="status">
          Email verified: {verifiedEmail}
        </p>
      )}
      <p className="fine-print">
        The code is valid for 10 minutes. After 5 incorrect attempts you will need a new code.
      </p>
    </div>
  );
}
