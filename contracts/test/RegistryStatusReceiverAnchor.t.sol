// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Test} from "forge-std/Test.sol";
import {RegistryStatusReceiver} from "../src/RegistryStatusReceiver.sol";
import {LocalStatusForwarder} from "./RegistryStatusReceiver.t.sol";

contract RegistryStatusReceiverAnchorTest is Test {
    LocalStatusForwarder private forwarder;
    RegistryStatusReceiver private receiver;
    bytes32 private constant WORKFLOW = keccak256("unified-workflow");
    address private constant WORKFLOW_OWNER = address(0xA11CE);
    bytes32 private constant RECORD = keccak256("published-record");
    bytes32 private constant REPORT_TYPE = keccak256("RegistryStatusReceiver.batch.v2");
    bytes32 private constant BATCH = keccak256("canonical-batch");

    function setUp() public {
        vm.warp(1_800_000_000);
        forwarder = new LocalStatusForwarder();
        receiver = RegistryStatusReceiver(
            address(
                new ERC1967Proxy(
                    address(new RegistryStatusReceiver()),
                    abi.encodeCall(
                        RegistryStatusReceiver.initialize,
                        (
                            address(forwarder),
                            WORKFLOW,
                            WORKFLOW_OWNER,
                            3600,
                            address(this),
                            address(this),
                            address(this)
                        )
                    )
                )
            )
        );
    }

    function testAnchorOnlyEnforcesEpochAndDestinationAndStoresOnce() public {
        RegistryStatusReceiver.AnchorCommitment memory batch =
            RegistryStatusReceiver.AnchorCommitment(BATCH, keccak256("root"), keccak256("manifest"), 2, 1);
        uint64 epoch = receiver.workflowEpoch();
        bytes memory metadata = _metadata();
        vm.expectRevert(RegistryStatusReceiver.InvalidEpoch.selector);
        forwarder.deliver(receiver, metadata, _envelope(address(receiver), epoch + 1, batch));
        vm.expectRevert(RegistryStatusReceiver.InvalidDestination.selector);
        forwarder.deliver(receiver, metadata, _envelope(address(forwarder), epoch, batch));

        bytes memory payload = _envelope(address(receiver), epoch, batch);
        forwarder.deliver(receiver, metadata, payload);
        forwarder.deliver(receiver, metadata, payload);
        assertEq(receiver.getBatch(BATCH).root, batch.root);
        assertEq(receiver.getState(RECORD).sequence, 0);
    }

    function testConflictingRootRemainsRejectedAfterEpochRotation() public {
        _deliver(keccak256("root"));
        receiver.pause();
        receiver.configureWorkflow(WORKFLOW, WORKFLOW_OWNER);
        receiver.unpause(receiver.workflowEpoch());
        bytes memory conflict = _payload(keccak256("different root"));
        vm.expectRevert(abi.encodeWithSelector(RegistryStatusReceiver.AnchorCommitmentConflict.selector, BATCH));
        forwarder.deliver(receiver, _metadata(), conflict);
        assertEq(receiver.getBatch(BATCH).root, keccak256("root"));
    }

    function testRetiredCombinedEnvelopeIsRejected() public {
        vm.expectRevert(RegistryStatusReceiver.InvalidReport.selector);
        forwarder.deliver(receiver, _metadata(), new bytes(15 * 32));
    }

    function testUnauthorizedAndPausedDeliveryDoNotAppend() public {
        bytes memory metadata = _metadata();
        bytes memory payload = _payload(keccak256("root"));
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedForwarder.selector);
        receiver.onReport(metadata, payload);
        receiver.pause();
        vm.expectRevert(RegistryStatusReceiver.ReceiverPaused.selector);
        forwarder.deliver(receiver, metadata, payload);
        assertEq(receiver.getBatch(BATCH).root, bytes32(0));
    }

    function testFuzz_BatchRootCannotChangeAcrossObservations(bytes32 firstRoot, bytes32 changedRoot) public {
        vm.assume(firstRoot != bytes32(0) && changedRoot != bytes32(0) && firstRoot != changedRoot);
        _deliver(firstRoot);
        bytes memory conflict = _payload(changedRoot);
        vm.expectRevert(abi.encodeWithSelector(RegistryStatusReceiver.AnchorCommitmentConflict.selector, BATCH));
        forwarder.deliver(receiver, _metadata(), conflict);
        assertEq(receiver.getBatch(BATCH).root, firstRoot);
    }

    function testBatchReadReturnsOnlyCommitmentFields() public {
        bytes32 root = keccak256("root");
        _deliver(root);
        (bool ok, bytes memory result) = address(receiver).staticcall(abi.encodeCall(receiver.getBatch, (BATCH)));
        assertTrue(ok);
        assertEq(result, abi.encode(root, keccak256("manifest"), uint32(3), uint64(block.timestamp)));
    }

    function testPausedReceiverKeepsExistingBatchReadable() public {
        bytes32 root = keccak256("root");
        _deliver(root);
        receiver.pause();
        assertEq(receiver.getBatch(BATCH).root, root);
        assertFalse(receiver.isCurrent(RECORD));
    }

    function testInvalidBatchIsRejected() public {
        bytes memory payload = _payload(bytes32(0));
        vm.expectRevert(RegistryStatusReceiver.InvalidAnchorCommitment.selector);
        forwarder.deliver(receiver, _metadata(), payload);
        assertEq(receiver.getState(RECORD).sequence, 0);
        assertEq(receiver.getBatch(BATCH).root, bytes32(0));
    }

    function _deliver(bytes32 root) private {
        bytes memory payload = _payload(root);
        forwarder.deliver(receiver, _metadata(), payload);
    }

    function _metadata() private pure returns (bytes memory) {
        return abi.encodePacked(WORKFLOW, bytes10("registry"), WORKFLOW_OWNER, bytes2(0x0001));
    }

    function _payload(bytes32 root) private view returns (bytes memory) {
        RegistryStatusReceiver.AnchorCommitment memory commitment =
            RegistryStatusReceiver.AnchorCommitment(BATCH, root, keccak256("manifest"), 3, 1);
        return _envelope(address(receiver), receiver.workflowEpoch(), commitment);
    }

    function testBatchExpiresAtItsSignedDeadline() public {
        bytes memory payload = _payload(keccak256("root"));
        vm.warp(block.timestamp + 300);
        vm.expectRevert(RegistryStatusReceiver.InvalidReportTime.selector);
        forwarder.deliver(receiver, _metadata(), payload);
        assertEq(receiver.getBatch(BATCH).root, bytes32(0));
    }

    function _envelope(address destination, uint64 epoch, RegistryStatusReceiver.AnchorCommitment memory commitment)
        private
        view
        returns (bytes memory)
    {
        return abi.encode(
            REPORT_TYPE,
            block.chainid,
            destination,
            epoch,
            uint64(block.timestamp),
            uint64(block.timestamp + 300),
            commitment
        );
    }
}
