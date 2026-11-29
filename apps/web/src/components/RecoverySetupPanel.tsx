import { RECOVERY_WARNING } from "../lib/passkeyRecovery";

export interface RecoverySetupPanelProps {
  backupPasskeyAdded: boolean;
  backupBusy: boolean;
  onAddBackupPasskey: () => void;
  onContinue: () => void;
  /** True only once the server has confirmed the email. Continue is gated on it. */
  emailVerified: boolean;
  verifiedEmail?: string | null;
  backupMessage?: string;
}

export default function RecoverySetupPanel({
  backupPasskeyAdded,
  backupBusy,
  onAddBackupPasskey,
  onContinue,
  emailVerified,
  verifiedEmail,
  backupMessage,
}: RecoverySetupPanelProps) {
  return (
    <div className="recovery-setup">
      <h3>Set up recovery</h3>
      <p className="panel-copy">
        Your email proves you own this account — it cannot restore a lost passkey. If you lose
        your only passkey and never added a backup passkey, the account is unrecoverable.
      </p>
      <div className="inline-notice" role="note">
        <span>{RECOVERY_WARNING}</span>
      </div>
      {verifiedEmail && (
        <p className="cloud-feedback" role="status">
          Email verified: {verifiedEmail}
        </p>
      )}
      <div className="recovery-options">
        <section className="recovery-option">
          <h4>Add a backup passkey</h4>
          <p className="panel-copy">
            Enroll a second passkey on another device. It can connect this wallet on its own —
            this is the real backup.
          </p>
          <button
            className="button button-secondary"
            onClick={onAddBackupPasskey}
            disabled={backupBusy || backupPasskeyAdded}
          >
            {backupBusy
              ? "Adding backup passkey…"
              : backupPasskeyAdded
                ? "Backup passkey added"
                : "Add a backup passkey"}
          </button>
          {backupMessage && (
            <p className="cloud-feedback" role="status">
              {backupMessage}
            </p>
          )}
        </section>
        <section className="recovery-option">
          <h4>Recovery kit</h4>
          <p className="panel-copy">
            Not supported: this wallet has no exportable key material, so there is no recovery
            kit to download or print.
          </p>
        </section>
        <section className="recovery-option">
          <h4>Guardian recovery</h4>
          <p className="panel-copy">
            Planned, not available: independent guardian recovery is described in
            docs/RECOVERY_DESIGN.md and is not implemented yet.
          </p>
        </section>
      </div>
      <div className="dialog-actions onboarding-actions">
        <button
          className="button button-primary"
          onClick={onContinue}
          disabled={!emailVerified}
        >
          Continue to VAULTORA
        </button>
      </div>
      {!emailVerified && (
        <p className="field-hint" role="status">
          Continue is available once your email is verified.
        </p>
      )}
      <p className="fine-print">
        Adding a backup passkey is optional but recommended — approve the passkey prompt on a
        second device before you lose the first.
      </p>
    </div>
  );
}
