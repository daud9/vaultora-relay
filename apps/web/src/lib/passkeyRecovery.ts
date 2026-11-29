/**
 * Email verification + recovery-setup record for a passkey
 * smart-account wallet.
 *
 * HONEST DESIGN — read this before changing anything:
 *
 * An email address is NOT a cryptographic recovery key. It cannot by
 * itself restore a lost passkey, decrypt anything, or re-create a smart
 * account. Email verification only proves the user controls an inbox
 * at the address they typed, so VAULTORA can send account
 * notifications and recovery instructions there. The verification
 * itself is server-side (POST /api/email-otp); the record kept here
 * is local bookkeeping only and is NEVER trusted on its own — the
 * app re-confirms verification with the server status endpoint on
 * load/restore before treating a wallet as verified.
 *
 * What actually backs the wallet up is a second passkey enrolled on
 * another device. If the only passkey is lost and no backup passkey
 * was ever enrolled, the account is unrecoverable. The UI and docs
 * must say that plainly and must never claim otherwise.
 *
 * Nothing secret is stored here: no private keys, no seed phrases, no
 * passkey private material, and never an OTP code — only the public
 * contract address, the email the user typed, and verification flags.
 * Storage is localStorage, guarded so restricted storage never
 * crashes the app.
 */

export const RECOVERY_STORAGE_KEY = "vaultora-passkey-recovery:v1";

export const RECOVERY_WARNING =
  "Email alone cannot restore this wallet. If you lose your only passkey and never added a backup passkey, the account is unrecoverable.";

export interface RecoveryRecord {
  /** Public smart-account contract address (C…). Never a secret. */
  contractId: string;
  email: string;
  /** ISO timestamp when the email was verified server-side. */
  sentAt: string;
  /** True only once the server has confirmed the email (OTP verified). */
  emailVerified: boolean;
  /** ISO timestamp of the server-confirmed verification. */
  emailVerifiedAt?: string;
  /** True once the user finished the recovery setup step. */
  recoverySetupDone: boolean;
  /** ISO timestamp when the recovery setup step was completed. */
  completedAt?: string;
  backupPasskeyAdded: boolean;
  backupCredentialId?: string;
}

export type RecoveryStorage = Pick<Storage, "getItem" | "setItem">;

/** Returns an error message, or null when the address is acceptable. */
export function validateRecoveryEmail(email: string): string | null {
  const value = email.trim();
  if (!value) return "Enter an email address to back up your wallet.";
  if (value.length > 254) return "That email address is too long.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) {
    return "Enter a valid email address, for example you@example.com.";
  }
  return null;
}

function getStorage(storage?: RecoveryStorage | null): RecoveryStorage | null {
  if (storage) return storage;
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
  } catch {
    return null;
  }
  return null;
}

function readAll(storage?: RecoveryStorage | null): Record<string, RecoveryRecord> {
  const store = getStorage(storage);
  if (!store) return {};
  try {
    const raw = store.getItem(RECOVERY_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, RecoveryRecord>;
  } catch {
    return {};
  }
}

function writeAll(records: Record<string, RecoveryRecord>, storage?: RecoveryStorage | null): void {
  const store = getStorage(storage);
  if (!store) return;
  try {
    store.setItem(RECOVERY_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Restricted storage must not crash the app; the in-memory record
    // is still returned to the caller.
  }
}

export function getRecoveryRecord(
  contractId: string,
  storage?: RecoveryStorage | null,
): RecoveryRecord | null {
  if (!contractId.trim()) return null;
  return readAll(storage)[contractId.trim()] ?? null;
}

/**
 * True only when the email for this wallet was verified server-side.
 * Callers must still re-confirm with the server status endpoint on
 * load/restore — this local flag is bookkeeping, not proof.
 */
export function hasCompletedRecovery(
  contractId: string,
  storage?: RecoveryStorage | null,
): boolean {
  const record = getRecoveryRecord(contractId, storage);
  return Boolean(record && record.emailVerified && record.email.trim());
}

/**
 * Record a server-confirmed email verification. Call only after the
 * /api/email-otp verify action returned success.
 */
export function recordEmailVerified(
  contractId: string,
  email: string,
  verifiedAt?: string,
  storage?: RecoveryStorage | null,
): RecoveryRecord {
  const trimmedContract = contractId.trim();
  if (!trimmedContract) throw new Error("A wallet address is required to record recovery.");
  const validation = validateRecoveryEmail(email);
  if (validation) throw new Error(validation);
  const records = readAll(storage);
  const existing = records[trimmedContract];
  const now = verifiedAt ?? new Date().toISOString();
  const record: RecoveryRecord = {
    contractId: trimmedContract,
    email: email.trim(),
    sentAt: existing?.sentAt ?? now,
    emailVerified: true,
    emailVerifiedAt: now,
    recoverySetupDone: existing?.recoverySetupDone ?? false,
    ...(existing?.completedAt ? { completedAt: existing.completedAt } : {}),
    backupPasskeyAdded: existing?.backupPasskeyAdded ?? false,
    ...(existing?.backupCredentialId ? { backupCredentialId: existing.backupCredentialId } : {}),
  };
  records[trimmedContract] = record;
  writeAll(records, storage);
  return record;
}

/** Mark the recovery setup step complete for a verified wallet. */
export function markRecoverySetupDone(
  contractId: string,
  storage?: RecoveryStorage | null,
): RecoveryRecord | null {
  const trimmedContract = contractId.trim();
  if (!trimmedContract) return null;
  const records = readAll(storage);
  const existing = records[trimmedContract];
  if (!existing) return null;
  const record: RecoveryRecord = {
    ...existing,
    recoverySetupDone: true,
    completedAt: new Date().toISOString(),
  };
  records[trimmedContract] = record;
  writeAll(records, storage);
  return record;
}

export function recordBackupPasskey(
  contractId: string,
  credentialId: string,
  storage?: RecoveryStorage | null,
): RecoveryRecord | null {
  const trimmedContract = contractId.trim();
  if (!trimmedContract || !credentialId.trim()) return null;
  const records = readAll(storage);
  const existing = records[trimmedContract];
  if (!existing) return null;
  const record: RecoveryRecord = {
    ...existing,
    backupPasskeyAdded: true,
    backupCredentialId: credentialId.trim(),
  };
  records[trimmedContract] = record;
  writeAll(records, storage);
  return record;
}
