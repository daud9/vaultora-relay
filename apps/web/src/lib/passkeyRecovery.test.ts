import { describe, expect, it } from "vitest";
import {
  RECOVERY_STORAGE_KEY,
  getRecoveryRecord,
  hasCompletedRecovery,
  markRecoverySetupDone,
  recordBackupPasskey,
  recordEmailVerified,
  validateRecoveryEmail,
  type RecoveryStorage,
} from "./passkeyRecovery";

const contractId = "C" + "B".repeat(55);

function memoryStorage(): RecoveryStorage & { clear: () => void } {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    clear: () => map.clear(),
  };
}

describe("recovery email validation", () => {
  it("rejects empty and malformed addresses", () => {
    expect(validateRecoveryEmail("")).toMatch(/enter an email/i);
    expect(validateRecoveryEmail("not-an-email")).toMatch(/valid email/i);
    expect(validateRecoveryEmail("user@")).toMatch(/valid email/i);
    expect(validateRecoveryEmail("user@example")).toMatch(/valid email/i);
  });

  it("accepts a normal address, trimming whitespace", () => {
    expect(validateRecoveryEmail("  you@example.com ")).toBeNull();
  });
});

describe("verified recovery storage", () => {
  it("records a server-confirmed verification and reports recovery as complete", () => {
    const storage = memoryStorage();
    expect(hasCompletedRecovery(contractId, storage)).toBe(false);
    const record = recordEmailVerified(contractId, "you@example.com", "2026-11-29T12:02:00.000Z", storage);
    expect(record.email).toBe("you@example.com");
    expect(record.emailVerified).toBe(true);
    expect(record.emailVerifiedAt).toBe("2026-11-29T12:02:00.000Z");
    expect(record.recoverySetupDone).toBe(false);
    expect(record.backupPasskeyAdded).toBe(false);
    expect(hasCompletedRecovery(contractId, storage)).toBe(true);
    expect(getRecoveryRecord(contractId, storage)?.email).toBe("you@example.com");
  });

  it("does not count an unverified record as complete", () => {
    const storage = memoryStorage();
    // A record seeded by an older build (or written without the flag)
    // must not satisfy hasCompletedRecovery.
    storage.setItem(
      RECOVERY_STORAGE_KEY,
      JSON.stringify({
        [contractId]: {
          contractId,
          email: "you@example.com",
          sentAt: "2026-11-27T00:00:00.000Z",
          emailVerified: false,
          recoverySetupDone: false,
          backupPasskeyAdded: false,
        },
      }),
    );
    expect(hasCompletedRecovery(contractId, storage)).toBe(false);
    expect(getRecoveryRecord(contractId, storage)?.emailVerified).toBe(false);
  });

  it("marks recovery setup done only for an existing record", () => {
    const storage = memoryStorage();
    expect(markRecoverySetupDone(contractId, storage)).toBeNull();
    recordEmailVerified(contractId, "you@example.com", undefined, storage);
    const done = markRecoverySetupDone(contractId, storage);
    expect(done?.recoverySetupDone).toBe(true);
    expect(done?.completedAt).toBeTruthy();
    expect(done?.emailVerified).toBe(true);
    expect(hasCompletedRecovery(contractId, storage)).toBe(true);
  });

  it("keeps records per contract address", () => {
    const storage = memoryStorage();
    const other = "C" + "D".repeat(55);
    recordEmailVerified(contractId, "you@example.com", undefined, storage);
    expect(hasCompletedRecovery(other, storage)).toBe(false);
    expect(getRecoveryRecord(other, storage)).toBeNull();
  });

  it("records a backup passkey against the existing record", () => {
    const storage = memoryStorage();
    recordEmailVerified(contractId, "you@example.com", undefined, storage);
    const record = recordBackupPasskey(contractId, "cred-backup", storage);
    expect(record?.backupPasskeyAdded).toBe(true);
    expect(record?.backupCredentialId).toBe("cred-backup");
    expect(record?.email).toBe("you@example.com");
    expect(hasCompletedRecovery(contractId, storage)).toBe(true);
  });

  it("does not create a record from a backup passkey alone", () => {
    const storage = memoryStorage();
    expect(recordBackupPasskey(contractId, "cred-backup", storage)).toBeNull();
    expect(hasCompletedRecovery(contractId, storage)).toBe(false);
  });

  it("rejects an invalid email instead of recording it", () => {
    const storage = memoryStorage();
    expect(() => recordEmailVerified(contractId, "nope", undefined, storage)).toThrow(/valid email/i);
    expect(hasCompletedRecovery(contractId, storage)).toBe(false);
  });

  it("tolerates restricted storage instead of crashing", () => {
    const failing: RecoveryStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(getRecoveryRecord(contractId, failing)).toBeNull();
    expect(hasCompletedRecovery(contractId, failing)).toBe(false);
    const record = recordEmailVerified(contractId, "you@example.com", undefined, failing);
    expect(record.email).toBe("you@example.com");
  });

  it("uses the documented storage key", () => {
    expect(RECOVERY_STORAGE_KEY).toBe("vaultora-passkey-recovery:v1");
  });
});
