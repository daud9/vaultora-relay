// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/RelayRegistry.sol";

contract RelayRegistryTest is Test {
    RelayRegistry registry;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address mallory = makeAddr("mallory");

    bytes32 constant DOC_ID = keccak256("doc-1");
    bytes32 constant COMMITMENT = keccak256("envelope-bytes");

    function setUp() public {
        registry = new RelayRegistry();
    }

    function registerAsAlice() internal returns (bytes32) {
        vm.prank(alice);
        registry.registerDocument(DOC_ID, bob, COMMITMENT, "relay/doc-1.envelope", 0);
        return DOC_ID;
    }

    function test_registerAndRead() public {
        registerAsAlice();
        assertTrue(registry.documentExists(DOC_ID));
        RelayRegistry.Document memory doc = registry.getDocument(DOC_ID);
        assertEq(doc.sender, alice);
        assertEq(doc.recipient, bob);
        assertEq(doc.commitment, COMMITMENT);
        assertEq(doc.storageRef, "relay/doc-1.envelope");
        assertEq(doc.expiresAt, 0);
        assertFalse(doc.revoked);
        assertTrue(registry.isActive(DOC_ID));
        assertTrue(registry.verifyCommitment(DOC_ID, COMMITMENT));
        assertFalse(registry.verifyCommitment(DOC_ID, keccak256("other")));
    }

    function test_duplicateIdRejected() public {
        registerAsAlice();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RelayRegistry.DuplicateDocument.selector, DOC_ID));
        registry.registerDocument(DOC_ID, bob, COMMITMENT, "relay/doc-1.envelope", 0);
    }

    function test_invalidInputsRejected() public {
        vm.prank(alice);
        vm.expectRevert(RelayRegistry.InvalidRecipient.selector);
        registry.registerDocument(DOC_ID, address(0), COMMITMENT, "relay/x", 0);

        vm.prank(alice);
        vm.expectRevert(RelayRegistry.InvalidCommitment.selector);
        registry.registerDocument(DOC_ID, bob, bytes32(0), "relay/x", 0);

        vm.prank(alice);
        vm.expectRevert(RelayRegistry.EmptyStorageRef.selector);
        registry.registerDocument(DOC_ID, bob, COMMITMENT, "", 0);

        vm.prank(alice);
        vm.expectRevert(RelayRegistry.InvalidExpiry.selector);
        registry.registerDocument(DOC_ID, bob, COMMITMENT, "relay/x", block.timestamp);

        vm.prank(alice);
        vm.expectRevert(RelayRegistry.InvalidExpiry.selector);
        registry.registerDocument(DOC_ID, bob, COMMITMENT, "relay/x", block.timestamp + 366 days);
    }

    function test_expiryEnforced() public {
        uint256 expiresAt = block.timestamp + 1 days;
        vm.prank(alice);
        registry.registerDocument(DOC_ID, bob, COMMITMENT, "relay/doc-1.envelope", expiresAt);
        assertTrue(registry.isActive(DOC_ID));
        assertFalse(registry.isExpired(DOC_ID));
        vm.warp(block.timestamp + 2 days);
        assertFalse(registry.isActive(DOC_ID));
        assertTrue(registry.isExpired(DOC_ID));
    }

    function test_revokeSenderOnly() public {
        registerAsAlice();
        vm.prank(mallory);
        vm.expectRevert(
            abi.encodeWithSelector(RelayRegistry.NotSender.selector, mallory, alice)
        );
        registry.revokeDocument(DOC_ID);
        vm.prank(alice);
        registry.revokeDocument(DOC_ID);
        assertFalse(registry.isActive(DOC_ID));
        assertTrue(registry.getDocument(DOC_ID).revoked);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RelayRegistry.AlreadyRevoked.selector, DOC_ID));
        registry.revokeDocument(DOC_ID);
    }

    function test_unknownDocumentReverts() public {
        vm.expectRevert(abi.encodeWithSelector(RelayRegistry.DocumentNotFound.selector, DOC_ID));
        registry.getDocument(DOC_ID);
        vm.expectRevert(abi.encodeWithSelector(RelayRegistry.DocumentNotFound.selector, DOC_ID));
        registry.verifyCommitment(DOC_ID, COMMITMENT);
        assertFalse(registry.isActive(DOC_ID));
    }

    function test_eventsEmitted() public {
        vm.prank(alice);
        vm.expectEmit(true, true, true, true);
        emit RelayRegistry.DocumentRegistered(DOC_ID, alice, bob, COMMITMENT, "relay/doc-1.envelope", 0);
        registry.registerDocument(DOC_ID, bob, COMMITMENT, "relay/doc-1.envelope", 0);
        vm.prank(alice);
        vm.expectEmit(true, true, false, true);
        emit RelayRegistry.DocumentRevoked(DOC_ID, alice);
        registry.revokeDocument(DOC_ID);
    }
}
