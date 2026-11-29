export interface WalletDetailsProps {
  address: string;
  /** "Created on this device" after creation, "Connected" after reconnect. */
  passkeyStatus?: "Created on this device" | "Connected";
  copied?: boolean;
  onCopyAddress?: () => void;
}

/**
 * Collapsible wallet facts: the real smart-account address (with copy),
 * network, on-chain status and passkey status. Nothing here is editable
 * and no secret material is shown.
 */
export default function WalletDetails({
  address,
  passkeyStatus = "Created on this device",
  copied,
  onCopyAddress,
}: WalletDetailsProps) {
  return (
    <details className="wallet-details">
      <summary>Wallet details</summary>
      <dl className="wallet-details-list">
        <div>
          <dt>Smart-account address</dt>
          <dd>
            <code className="wallet-details-address">{address}</code>
            {onCopyAddress && (
              <button
                type="button"
                className="button button-secondary wallet-details-copy"
                onClick={onCopyAddress}
              >
                {copied ? "Copied" : "Copy"}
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
          <dd>{passkeyStatus}</dd>
        </div>
      </dl>
    </details>
  );
}
