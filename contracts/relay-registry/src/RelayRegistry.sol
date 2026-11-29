// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title RelayRegistry — Vaultora Relay document commitments on QoreChain Diana.
/// @notice Stores ONLY commitments and lifecycle metadata. No plaintext
/// documents, no private keys, no raw encryption keys and no PII ever go
/// on chain. The commitment is SHA-256 of the QoreSeal envelope bytes
/// (computed off chain); anyone holding the envelope can recompute it and
/// compare. Storage refs are opaque content identifiers, never URLs that
/// prove integrity by themselves.
/// @dev Minimal surface on purpose: no external calls, no upgradeability,
/// no owner/admin role, no OpenZeppelin dependency (nothing here needs it —
/// access control is a single sender check, and there are no token
/// transfers to reenter). Deployment target: QoreChain Diana testnet,
/// chain id 9800. NOT DEPLOYED yet — see docs/RELAY_PHASE0.md for the
/// manual deploy steps (Foundry `forge create`, QoreX EVM window first).
contract RelayRegistry {
    uint8 public constant PROTOCOL_VERSION = 1;
    /// Maximum document lifetime: 365 days. Zero expiry means "no expiry".
    uint256 public constant MAX_TTL = 365 days;

    struct Document {
        bytes32 docId;
        address sender;
        address recipient;
        bytes32 commitment;
        string storageRef;
        uint256 createdAt;
        uint256 expiresAt;
        bool revoked;
    }

    mapping(bytes32 => Document) private _documents;
    mapping(bytes32 => bool) private _exists;

    event DocumentRegistered(
        bytes32 indexed docId,
        address indexed sender,
        address indexed recipient,
        bytes32 commitment,
        string storageRef,
        uint256 expiresAt
    );
    event DocumentRevoked(bytes32 indexed docId, address indexed sender);

    error DuplicateDocument(bytes32 docId);
    error DocumentNotFound(bytes32 docId);
    error NotSender(address caller, address sender);
    error InvalidRecipient();
    error InvalidCommitment();
    error InvalidExpiry();
    error AlreadyRevoked(bytes32 docId);
    error EmptyStorageRef();

    /// @notice Register a sealed document's commitment. `docId` must be unique.
    /// @param docId Unique id (keccak256 of sender + recipient + commitment + nonce off chain, or a uuid-derived hash).
    /// @param recipient The recipient's EVM address (0x…); the QoreSeal recipient identity is off chain.
    /// @param commitment SHA-256 of the sealed envelope bytes.
    /// @param storageRef Opaque off-chain content reference (e.g. `relay/<docId>.envelope`). Not a proof of integrity.
    /// @param expiresAt Unix timestamp, or 0 for no expiry. Must be in the future and within MAX_TTL.
    function registerDocument(
        bytes32 docId,
        address recipient,
        bytes32 commitment,
        string calldata storageRef,
        uint256 expiresAt
    ) external {
        if (_exists[docId]) revert DuplicateDocument(docId);
        if (docId == bytes32(0)) revert InvalidCommitment();
        if (recipient == address(0)) revert InvalidRecipient();
        if (commitment == bytes32(0)) revert InvalidCommitment();
        if (bytes(storageRef).length == 0) revert EmptyStorageRef();
        if (expiresAt != 0) {
            if (expiresAt <= block.timestamp) revert InvalidExpiry();
            if (expiresAt > block.timestamp + MAX_TTL) revert InvalidExpiry();
        }
        _documents[docId] = Document({
            docId: docId,
            sender: msg.sender,
            recipient: recipient,
            commitment: commitment,
            storageRef: storageRef,
            createdAt: block.timestamp,
            expiresAt: expiresAt,
            revoked: false
        });
        _exists[docId] = true;
        emit DocumentRegistered(docId, msg.sender, recipient, commitment, storageRef, expiresAt);
    }

    /// @notice Sender-only revocation. Revocation is permanent.
    function revokeDocument(bytes32 docId) external {
        Document storage doc = _documents[docId];
        if (!_exists[docId]) revert DocumentNotFound(docId);
        if (doc.sender != msg.sender) revert NotSender(msg.sender, doc.sender);
        if (doc.revoked) revert AlreadyRevoked(docId);
        doc.revoked = true;
        emit DocumentRevoked(docId, msg.sender);
    }

    function getDocument(bytes32 docId) external view returns (Document memory) {
        if (!_exists[docId]) revert DocumentNotFound(docId);
        return _documents[docId];
    }

    function documentExists(bytes32 docId) external view returns (bool) {
        return _exists[docId];
    }

    /// @notice True when the recorded commitment equals `commitment`.
    function verifyCommitment(bytes32 docId, bytes32 commitment) external view returns (bool) {
        if (!_exists[docId]) revert DocumentNotFound(docId);
        return _documents[docId].commitment == commitment;
    }

    /// @notice Active = exists, not revoked, and not expired.
    function isActive(bytes32 docId) external view returns (bool) {
        if (!_exists[docId]) return false;
        Document storage doc = _documents[docId];
        if (doc.revoked) return false;
        if (doc.expiresAt != 0 && block.timestamp > doc.expiresAt) return false;
        return true;
    }

    function isExpired(bytes32 docId) external view returns (bool) {
        if (!_exists[docId]) revert DocumentNotFound(docId);
        Document storage doc = _documents[docId];
        return doc.expiresAt != 0 && block.timestamp > doc.expiresAt;
    }
}
