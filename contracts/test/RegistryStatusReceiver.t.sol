// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Test} from "forge-std/Test.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {RegistryStatusReceiver, IRegistryStatusReportReceiver} from "../src/RegistryStatusReceiver.sol";

contract LocalStatusForwarder {
    function deliver(RegistryStatusReceiver receiver, bytes memory metadata, bytes memory report) external {
        receiver.onReport(metadata, report);
    }
}

contract RegistryStatusReceiverTest is Test {
    LocalStatusForwarder private forwarder;
    RegistryStatusReceiver private receiver;
    RegistryStatusReceiver private implementation;
    bytes32 private constant WORKFLOW = keccak256("test-workflow");
    address private constant OWNER = address(0xA11CE);
    bytes32 private constant RECORD = keccak256("published-record");
    bytes32 private constant HASH = keccak256("approved-public-content");

    function setUp() public {
        vm.warp(1_800_000_000);
        implementation = new RegistryStatusReceiver();
        forwarder = new LocalStatusForwarder();
        receiver = deployReceiver(address(forwarder), WORKFLOW, OWNER, 3600);
    }

    function deployReceiver(address trusted, bytes32 workflowId, address workflowOwner, uint64 ttl)
        internal
        returns (RegistryStatusReceiver)
    {
        return RegistryStatusReceiver(
            address(
                new ERC1967Proxy(
                    address(implementation),
                    abi.encodeCall(
                        RegistryStatusReceiver.initialize,
                        (trusted, workflowId, workflowOwner, ttl, address(this), address(this), address(this))
                    )
                )
            )
        );
    }

    function metadata() private pure returns (bytes memory) {
        return abi.encodePacked(WORKFLOW, bytes10("0123456789"), OWNER, bytes2(0x0001));
    }

    function fresh() private view returns (RegistryStatusReceiver.Report memory) {
        return RegistryStatusReceiver.Report(
            block.chainid,
            address(receiver),
            RECORD,
            1,
            HASH,
            uint64(block.timestamp),
            uint64(block.timestamp + 300),
            1,
            1
        );
    }

    function deliver(RegistryStatusReceiver.Report memory report) private {
        forwarder.deliver(receiver, metadata(), abi.encode(report, uint64(1)));
    }

    function testFreshObservationExpiresAtExactTTLAndUnknownFailsClosed() public {
        assertFalse(receiver.isCurrent(RECORD));
        deliver(fresh());
        assertTrue(receiver.isCurrent(RECORD));
        vm.warp(block.timestamp + 300);
        assertFalse(receiver.isCurrent(RECORD));
        assertEq(receiver.getState(RECORD).contentHash, HASH);
    }

    function testRejectsForgedSenderAndWorkflow() public {
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedForwarder.selector);
        receiver.onReport(metadata(), abi.encode(fresh(), uint64(1)));
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedWorkflow.selector);
        forwarder.deliver(
            receiver,
            abi.encodePacked(bytes32(uint256(1)), bytes10(0), OWNER, bytes2(0)),
            abi.encode(fresh(), uint64(1))
        );
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedWorkflow.selector);
        forwarder.deliver(
            receiver, abi.encodePacked(WORKFLOW, bytes10(0), address(1), bytes2(0)), abi.encode(fresh(), uint64(1))
        );
    }

    function testMetadataAndReportLengthsAreStrict() public {
        vm.expectRevert(RegistryStatusReceiver.InvalidMetadata.selector);
        forwarder.deliver(receiver, abi.encodePacked(WORKFLOW, bytes10(0), OWNER), abi.encode(fresh(), uint64(1)));
        vm.expectRevert(RegistryStatusReceiver.InvalidMetadata.selector);
        forwarder.deliver(receiver, "", abi.encode(fresh(), uint64(1)));
        vm.expectRevert(RegistryStatusReceiver.InvalidReport.selector);
        forwarder.deliver(receiver, metadata(), bytes.concat(abi.encode(fresh(), uint64(1)), hex"00"));
        vm.expectRevert(RegistryStatusReceiver.InvalidReport.selector);
        forwarder.deliver(receiver, metadata(), "");
    }

    function testDestinationBinding() public {
        RegistryStatusReceiver.Report memory report = fresh();
        report.chainId++;
        vm.expectRevert(RegistryStatusReceiver.InvalidDestination.selector);
        deliver(report);
        report = fresh();
        report.receiver = address(1);
        vm.expectRevert(RegistryStatusReceiver.InvalidDestination.selector);
        deliver(report);
    }

    function testReplayAndObservationRollbackRejected() public {
        vm.warp(block.timestamp + 1);
        RegistryStatusReceiver.Report memory report = fresh();
        deliver(report);
        vm.expectRevert(RegistryStatusReceiver.OutOfOrderReport.selector);
        deliver(report);
        report.sequence = 2;
        report.observedAt--;
        vm.expectRevert(RegistryStatusReceiver.OutOfOrderReport.selector);
        deliver(report);
    }

    function testVersionRollbackAndSameVersionHashMutationRejected() public {
        RegistryStatusReceiver.Report memory report = fresh();
        deliver(report);
        report.registryVersion = 2;
        report.sequence = 2;
        deliver(report);
        report.sequence = 3;
        report.registryVersion = 1;
        vm.expectRevert(RegistryStatusReceiver.VersionRollback.selector);
        deliver(report);
        report.registryVersion = 2;
        report.contentHash = keccak256("different-content");
        vm.expectRevert(RegistryStatusReceiver.ContentHashConflict.selector);
        deliver(report);
        report.registryVersion = 3;
        deliver(report);
        assertEq(receiver.getState(RECORD).contentHash, report.contentHash);
    }

    function testNegativeStatesImmediatelyReplacePositiveAndDoNotExpireIntoPositive() public {
        RegistryStatusReceiver.Report memory report = fresh();
        deliver(report);
        for (uint8 status = 2; status <= 5; status++) {
            if (status == 4) report.registryVersion++;
            report.sequence++;
            report.status = status;
            deliver(report);
            assertFalse(receiver.isCurrent(RECORD));
            assertEq(receiver.getState(RECORD).status, status);
        }
        vm.warp(report.validUntil);
        assertFalse(receiver.isCurrent(RECORD));
        assertEq(receiver.getState(RECORD).status, 5);
    }

    function testFreshTrustedRecoveryRequiresANewerSequence() public {
        RegistryStatusReceiver.Report memory report = fresh();
        report.status = 2;
        deliver(report);
        report.status = 1;
        vm.expectRevert(RegistryStatusReceiver.OutOfOrderReport.selector);
        deliver(report);
        report.sequence++;
        deliver(report);
        assertTrue(receiver.isCurrent(RECORD));
    }

    function testDelayedRevocationClearsCurrentWithoutExtendingFreshness() public {
        RegistryStatusReceiver.Report memory report = fresh();
        deliver(report);
        report.observedAt += 10;
        report.validUntil = report.observedAt + 20;
        report.sequence++;
        report.status = receiver.REVOKED();
        vm.warp(report.validUntil + 1);
        assertTrue(receiver.isCurrent(RECORD));
        deliver(report);
        RegistryStatusReceiver.Report memory stored = receiver.getState(RECORD);
        assertEq(stored.status, receiver.REVOKED());
        assertEq(stored.sequence, report.sequence);
        assertEq(stored.validUntil, report.validUntil);
        assertFalse(receiver.isObservationFresh(RECORD));
        assertFalse(receiver.isCurrent(RECORD));
        vm.expectRevert(RegistryStatusReceiver.OutOfOrderReport.selector);
        deliver(report);
        report.status = receiver.CURRENT();
        report.sequence++;
        report.validUntil = uint64(block.timestamp + 60);
        vm.expectRevert(RegistryStatusReceiver.RevokedVersion.selector);
        deliver(report);
    }

    function testSignedDeadlineRemainsStrictForCurrent() public {
        RegistryStatusReceiver.Report memory report = fresh();
        vm.warp(report.validUntil);
        vm.expectRevert(RegistryStatusReceiver.InvalidReportTime.selector);
        deliver(report);
        report.status = receiver.NEEDS_RE_REVIEW();
        deliver(report);
        assertFalse(receiver.isObservationFresh(RECORD));
        report.sequence++;
        report.status = receiver.CURRENT();
        report.observedAt = uint64(block.timestamp);
        report.validUntil = report.observedAt + 60;
        deliver(report);
        assertTrue(receiver.isCurrent(RECORD));
    }

    function testNonCurrentDeliveryUsesExclusiveMaximumAge() public {
        RegistryStatusReceiver.Report memory report = fresh();
        uint256 limit = uint256(report.observedAt) + receiver.maxReportTTL();
        vm.warp(limit - 1);
        for (uint8 status = 2; status <= 5; ++status) {
            report.recordId = bytes32(uint256(status));
            report.status = status;
            deliver(report);
            assertEq(receiver.getState(report.recordId).status, status);
            assertFalse(receiver.isObservationFresh(report.recordId));
        }
        vm.warp(limit);
        report.sequence++;
        vm.expectRevert(RegistryStatusReceiver.InvalidReportTime.selector);
        deliver(report);
        assertEq(receiver.getState(report.recordId).sequence, 1);
    }

    function testLateDeliveryStillRequiresValidSignedWindow() public {
        RegistryStatusReceiver.Report memory report = fresh();
        report.status = receiver.REVOKED();
        report.validUntil = report.observedAt;
        vm.expectRevert(RegistryStatusReceiver.InvalidReportTime.selector);
        deliver(report);
        report.validUntil = report.observedAt + receiver.maxReportTTL() + 1;
        vm.expectRevert(RegistryStatusReceiver.InvalidReportTime.selector);
        deliver(report);
        report.observedAt--;
        report.validUntil = report.observedAt + 1;
        vm.expectRevert(RegistryStatusReceiver.InvalidReportTime.selector);
        deliver(report);
    }

    function testInvalidReportTimes() public {
        RegistryStatusReceiver.Report memory report = fresh();
        report.observedAt++;
        vm.expectRevert(RegistryStatusReceiver.InvalidReportTime.selector);
        deliver(report);
        report = fresh();
        report.validUntil = uint64(block.timestamp);
        vm.expectRevert(RegistryStatusReceiver.InvalidReportTime.selector);
        deliver(report);
        report.validUntil = uint64(block.timestamp + 3601);
        vm.expectRevert(RegistryStatusReceiver.InvalidReportTime.selector);
        deliver(report);
        report.observedAt = uint64(block.timestamp - 4000);
        report.validUntil = uint64(block.timestamp + 1);
        vm.expectRevert(RegistryStatusReceiver.InvalidReportTime.selector);
        deliver(report);
    }

    function testFuzzRejectsInvalidStatus(uint8 status) public {
        vm.assume(status == 0 || status > 5);
        RegistryStatusReceiver.Report memory report = fresh();
        report.status = status;
        vm.expectRevert(RegistryStatusReceiver.InvalidReport.selector);
        deliver(report);
    }

    function testZeroIdentityFieldsRejected() public {
        RegistryStatusReceiver.Report memory report = fresh();
        report.recordId = bytes32(0);
        vm.expectRevert(RegistryStatusReceiver.InvalidReport.selector);
        deliver(report);
        report = fresh();
        report.contentHash = bytes32(0);
        vm.expectRevert(RegistryStatusReceiver.InvalidReport.selector);
        deliver(report);
        report = fresh();
        report.registryVersion = 0;
        vm.expectRevert(RegistryStatusReceiver.InvalidReport.selector);
        deliver(report);
        report = fresh();
        report.sequence = 0;
        vm.expectRevert(RegistryStatusReceiver.InvalidReport.selector);
        deliver(report);
    }

    function testConfigurationCannotDisableAuthenticationOrTTL() public {
        vm.expectRevert(RegistryStatusReceiver.InvalidConfiguration.selector);
        deployReceiver(address(0), WORKFLOW, OWNER, 3600);
        vm.expectRevert(RegistryStatusReceiver.InvalidConfiguration.selector);
        deployReceiver(address(1), WORKFLOW, OWNER, 3600);
        vm.expectRevert(RegistryStatusReceiver.InvalidConfiguration.selector);
        deployReceiver(address(forwarder), bytes32(0), OWNER, 3600);
        vm.expectRevert(RegistryStatusReceiver.InvalidConfiguration.selector);
        deployReceiver(address(forwarder), WORKFLOW, address(0), 3600);
        vm.expectRevert(RegistryStatusReceiver.InvalidConfiguration.selector);
        deployReceiver(address(forwarder), WORKFLOW, OWNER, 0);
        vm.expectRevert(RegistryStatusReceiver.InvalidConfiguration.selector);
        deployReceiver(address(forwarder), WORKFLOW, OWNER, 86401);
    }

    function testSupportsReceiverAndERC165Only() public view {
        assertTrue(receiver.supportsInterface(type(IRegistryStatusReportReceiver).interfaceId));
        assertTrue(receiver.supportsInterface(type(IERC165).interfaceId));
        assertFalse(receiver.supportsInterface(0xffffffff));
    }

    function testRejectSecondVersionOnEmptyRecord() public {
        RegistryStatusReceiver.Report memory report = fresh();
        report.registryVersion = 2;
        vm.expectRevert(RegistryStatusReceiver.VersionGap.selector);
        deliver(report);
        assertEq(receiver.getState(RECORD).registryVersion, 0);
        deliver(fresh());
        report.sequence = 2;
        deliver(report);
        assertEq(receiver.getState(RECORD).registryVersion, 2);
    }

    function testFuzzRejectSkippedVersions(uint64 version) public {
        vm.assume(version > 2);
        RegistryStatusReceiver.Report memory report = fresh();
        report.registryVersion = version;
        vm.expectRevert(RegistryStatusReceiver.VersionGap.selector);
        deliver(report);
        deliver(fresh());
        report.sequence = 2;
        vm.expectRevert(RegistryStatusReceiver.VersionGap.selector);
        deliver(report);
        assertEq(receiver.getState(RECORD).registryVersion, 1);
    }

    function testRevocationSurvivesEpochUntilNewPublication() public {
        RegistryStatusReceiver.Report memory report = fresh();
        report.status = 3;
        deliver(report);
        report.sequence++;
        report.status = 2;
        vm.expectRevert(RegistryStatusReceiver.RevokedVersion.selector);
        deliver(report);
        receiver.pause();
        receiver.unpause(receiver.workflowEpoch());
        report.status = 1;
        vm.expectRevert(RegistryStatusReceiver.RevokedVersion.selector);
        forwarder.deliver(receiver, metadata(), abi.encode(report, uint64(3)));
        report.status = 3;
        forwarder.deliver(receiver, metadata(), abi.encode(report, uint64(3)));
        report.sequence++;
        report.registryVersion++;
        report.status = 1;
        forwarder.deliver(receiver, metadata(), abi.encode(report, uint64(3)));
        assertTrue(receiver.isCurrent(RECORD));
    }

    function testIndependentRecordsKeepSeparateOrderingAndHealth() public {
        RegistryStatusReceiver.Report memory first = fresh();
        first.sequence = 100;
        first.status = 3;
        deliver(first);
        RegistryStatusReceiver.Report memory second = fresh();
        second.recordId = keccak256("another-approved-public-record");
        deliver(second);
        assertFalse(receiver.isCurrent(first.recordId));
        assertTrue(receiver.isCurrent(second.recordId));
        assertEq(receiver.getState(first.recordId).sequence, 100);
        assertEq(receiver.getState(second.recordId).sequence, 1);
    }
}
