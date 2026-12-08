// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {RegistryStatusReceiver} from "../src/RegistryStatusReceiver.sol";
import {LocalStatusForwarder} from "./RegistryStatusReceiver.t.sol";

contract RegistryStatusReceiverNext is RegistryStatusReceiver {
    function implementationVersion() external pure returns (uint256) {
        return 2;
    }
}

// Storage prefix and upgrade authorization of the historical status-only implementation.
contract LegacyStatusReceiver is OwnableUpgradeable, UUPSUpgradeable {
    address public trustedForwarder;
    bytes32 public expectedWorkflowId;
    address public expectedWorkflowOwner;
    uint64 public maxReportTTL;
    mapping(bytes32 => RegistryStatusReceiver.Report) private _states;

    function initialize(address forwarder, bytes32 workflowId, address workflowOwner) external initializer {
        __Ownable_init(msg.sender);
        trustedForwarder = forwarder;
        expectedWorkflowId = workflowId;
        expectedWorkflowOwner = workflowOwner;
        maxReportTTL = 3600;
    }

    function store(RegistryStatusReceiver.Report calldata prior) external onlyOwner {
        _states[prior.recordId] = prior;
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}
}

contract RegistryStatusReceiverProxyTest is Test {
    RegistryStatusReceiver private implementation;
    RegistryStatusReceiver private receiver;
    LocalStatusForwarder private forwarder;
    bytes32 private constant WORKFLOW = keccak256("registered-workflow");
    address private constant WORKFLOW_OWNER = address(0xB0B);
    bytes32 private constant RECORD = keccak256("published-project");
    bytes32 private constant CONTENT = keccak256("approved-version");

    function setUp() public {
        vm.warp(1_800_000_000);
        implementation = new RegistryStatusReceiver();
        forwarder = new LocalStatusForwarder();
        receiver = RegistryStatusReceiver(
            address(
                new ERC1967Proxy(
                    address(implementation),
                    abi.encodeCall(
                        RegistryStatusReceiver.initialize,
                        (
                            address(forwarder),
                            bytes32(0),
                            address(0),
                            uint64(3600),
                            address(this),
                            address(this),
                            address(this)
                        )
                    )
                )
            )
        );
    }

    function report(address destination, uint64 sequence) private view returns (RegistryStatusReceiver.Report memory) {
        return RegistryStatusReceiver.Report(
            block.chainid,
            destination,
            RECORD,
            1,
            CONTENT,
            uint64(block.timestamp),
            uint64(block.timestamp + 300),
            sequence,
            1
        );
    }

    function metadata(bytes32 id, address owner) private pure returns (bytes memory) {
        return abi.encodePacked(id, bytes10("registered"), owner, bytes2(0x0001));
    }

    function testImplementationAndProxyCannotBeInitializedAgain() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        implementation.initialize(
            address(forwarder), WORKFLOW, WORKFLOW_OWNER, 3600, address(this), address(this), address(this)
        );
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        receiver.initialize(
            address(forwarder), WORKFLOW, WORKFLOW_OWNER, 3600, address(this), address(this), address(this)
        );
    }

    function testBootstrapIsClosedEvenForZeroWorkflowMetadata() public {
        assertEq(receiver.owner(), address(this));
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedWorkflow.selector);
        forwarder.deliver(
            receiver, metadata(bytes32(0), address(0)), abi.encode(report(address(receiver), 1), uint64(1))
        );
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedWorkflow.selector);
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(receiver), 1), uint64(1))
        );
        assertEq(receiver.getState(RECORD).sequence, 0);
    }

    function testOnlyOwnerCanBindARegisteredWorkflow() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, address(0xBAD)));
        receiver.configureWorkflow(WORKFLOW, WORKFLOW_OWNER);
        receiver.configureWorkflow(WORKFLOW, WORKFLOW_OWNER);
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(receiver), 1), uint64(1))
        );
        assertTrue(receiver.isCurrent(RECORD));
        vm.expectRevert(RegistryStatusReceiver.InvalidConfiguration.selector);
        receiver.configureWorkflow(bytes32(0), WORKFLOW_OWNER);
        vm.expectRevert(RegistryStatusReceiver.InvalidConfiguration.selector);
        receiver.configureWorkflow(WORKFLOW, address(0));
    }

    function testSignedDestinationMustBeProxyNotImplementation() public {
        receiver.configureWorkflow(WORKFLOW, WORKFLOW_OWNER);
        vm.expectRevert(RegistryStatusReceiver.InvalidDestination.selector);
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(implementation), 1), uint64(1))
        );
    }

    function testUpgradePreservesConfigurationReportsAndReplayProtection() public {
        receiver.configureWorkflow(WORKFLOW, WORKFLOW_OWNER);
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(receiver), 1), uint64(1))
        );
        RegistryStatusReceiverNext next = new RegistryStatusReceiverNext();
        receiver.upgradeToAndCall(address(next), "");
        assertEq(RegistryStatusReceiverNext(address(receiver)).implementationVersion(), 2);
        assertEq(receiver.owner(), address(this));
        assertEq(receiver.trustedForwarder(), address(forwarder));
        assertEq(receiver.expectedWorkflowId(), WORKFLOW);
        assertEq(receiver.expectedWorkflowOwner(), WORKFLOW_OWNER);
        assertEq(receiver.maxReportTTL(), 3600);
        assertEq(receiver.getState(RECORD).contentHash, CONTENT);
        assertEq(receiver.getState(RECORD).sequence, 1);
        vm.expectRevert(RegistryStatusReceiver.OutOfOrderReport.selector);
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(receiver), 1), uint64(1))
        );
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(receiver), 2), uint64(1))
        );
        assertEq(receiver.getState(RECORD).sequence, 2);
    }

    function testUnrelatedAccountCannotUpgradeOrAcceptOwnership() public {
        RegistryStatusReceiverNext next = new RegistryStatusReceiverNext();
        vm.prank(address(0xBAD));
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedAuthority.selector);
        receiver.upgradeToAndCall(address(next), "");
        vm.prank(address(0xBAD));
        vm.expectRevert();
        receiver.acceptOwnership();
    }

    function testOwnerHandoverIsTwoStepAndPreservesUpgradeAuthority() public {
        address successor = address(0xA11CE);
        receiver.transferOwnership(successor);
        assertEq(receiver.owner(), address(this));
        vm.prank(successor);
        receiver.acceptOwnership();
        assertEq(receiver.owner(), successor);
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, address(this)));
        receiver.configureWorkflow(WORKFLOW, WORKFLOW_OWNER);
        vm.prank(successor);
        receiver.configureWorkflow(WORKFLOW, WORKFLOW_OWNER);
        RegistryStatusReceiverNext next = new RegistryStatusReceiverNext();
        vm.prank(successor);
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedAuthority.selector);
        receiver.upgradeToAndCall(address(next), "");
        receiver.upgradeToAndCall(address(next), "");
        assertEq(RegistryStatusReceiverNext(address(receiver)).implementationVersion(), 2);
    }

    function testWorkflowRotationRetainsHistoryAndRejectsPreviousIdentity() public {
        receiver.configureWorkflow(WORKFLOW, WORKFLOW_OWNER);
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(receiver), 1), uint64(1))
        );
        receiver.configureWorkflow(bytes32(uint256(2)), address(0xA11CE));
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedWorkflow.selector);
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(receiver), 2), uint64(1))
        );
        assertEq(receiver.getState(RECORD).sequence, 1);
        assertFalse(receiver.isCurrent(RECORD));
        forwarder.deliver(
            receiver,
            metadata(bytes32(uint256(2)), address(0xA11CE)),
            abi.encode(report(address(receiver), 1), uint64(2))
        );
    }

    function testPauseInvalidatesPreviousReportsAndLockKeepsRecoveryAvailable() public {
        receiver.configureWorkflow(WORKFLOW, WORKFLOW_OWNER);
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(receiver), 99), uint64(1))
        );
        assertTrue(receiver.isCurrent(RECORD));
        receiver.pause();
        assertFalse(receiver.isObservationFresh(RECORD));
        vm.expectRevert(RegistryStatusReceiver.ReceiverPaused.selector);
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(receiver), 100), uint64(1))
        );
        receiver.unpause();
        assertFalse(receiver.isCurrent(RECORD));
        vm.expectRevert(RegistryStatusReceiver.InvalidEpoch.selector);
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(receiver), 100), uint64(1))
        );

        RegistryStatusReceiverNext next = new RegistryStatusReceiverNext();
        receiver.lockUpgrades();
        vm.expectRevert(RegistryStatusReceiver.UpgradesLocked.selector);
        receiver.upgradeToAndCall(address(next), "");
        vm.expectRevert(RegistryStatusReceiver.UpgradesLocked.selector);
        receiver.lockUpgrades();
        forwarder.deliver(
            receiver, metadata(WORKFLOW, WORKFLOW_OWNER), abi.encode(report(address(receiver), 1), uint64(3))
        );
        assertTrue(receiver.isCurrent(RECORD));
        assertEq(receiver.getState(RECORD).sequence, 1);
    }

    function testEpochRotationResetsSequenceButPreservesVersionAndHash() public {
        receiver.configureWorkflow(WORKFLOW, WORKFLOW_OWNER);
        RegistryStatusReceiver.Report memory current = report(address(receiver), 99);
        current.registryVersion = 2;
        bytes memory identity = metadata(WORKFLOW, WORKFLOW_OWNER);
        forwarder.deliver(receiver, identity, abi.encode(current, uint64(1)));
        receiver.configureWorkflow(WORKFLOW, WORKFLOW_OWNER);

        RegistryStatusReceiver.Report memory next = current;
        bytes32 originalHash = current.contentHash;
        next.sequence = 1;
        next.registryVersion = 1;
        vm.expectRevert(RegistryStatusReceiver.VersionRollback.selector);
        forwarder.deliver(receiver, identity, abi.encode(next, uint64(2)));

        next.registryVersion = 2;
        next.contentHash = keccak256("mutated content");
        vm.expectRevert(RegistryStatusReceiver.ContentHashConflict.selector);
        forwarder.deliver(receiver, identity, abi.encode(next, uint64(2)));
        assertFalse(receiver.isCurrent(RECORD));

        next.contentHash = originalHash;
        forwarder.deliver(receiver, identity, abi.encode(next, uint64(2)));
        assertTrue(receiver.isCurrent(RECORD));
        assertEq(receiver.getState(RECORD).sequence, 1);
    }

    function testLegacyUpgradePreservesHistoryAndAllowsGovernanceMigration() public {
        LegacyStatusReceiver legacy = LegacyStatusReceiver(
            address(
                new ERC1967Proxy(
                    address(new LegacyStatusReceiver()),
                    abi.encodeCall(LegacyStatusReceiver.initialize, (address(forwarder), WORKFLOW, WORKFLOW_OWNER))
                )
            )
        );
        legacy.store(report(address(legacy), 9));
        legacy.upgradeToAndCall(address(implementation), "");
        RegistryStatusReceiver migrated = RegistryStatusReceiver(address(legacy));
        assertEq(migrated.getState(RECORD).sequence, 9);
        assertFalse(migrated.isCurrent(RECORD));

        address successor = address(0x1234);
        address pauser = address(0x5678);
        vm.prank(successor);
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, successor));
        migrated.initializeGovernance(successor, pauser);
        vm.expectRevert(RegistryStatusReceiver.GovernanceRolesMustBeDistinct.selector);
        migrated.initializeGovernance(successor, address(this));
        migrated.initializeGovernance(successor, pauser);
        assertEq(migrated.workflowEpoch(), 1);
        assertEq(migrated.upgradeAuthority(), successor);
        assertEq(migrated.emergencyPauser(), pauser);
        assertEq(migrated.getState(RECORD).sequence, 9);

        vm.prank(successor);
        vm.expectRevert(RegistryStatusReceiver.GovernanceRolesMustBeDistinct.selector);
        migrated.nominateUpgradeAuthority(pauser);

        vm.prank(pauser);
        migrated.pause();
        vm.prank(successor);
        migrated.unpause();
        assertFalse(migrated.paused());
    }

    function testGovernanceTransferAndPauserRotationPreserveUpgradeLock() public {
        address successor = address(0xABCD);
        receiver.lockUpgrades();
        receiver.nominateUpgradeAuthority(successor);
        receiver.cancelUpgradeAuthorityTransfer();
        vm.prank(successor);
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedAuthority.selector);
        receiver.acceptUpgradeAuthority();

        receiver.nominateEmergencyPauser(address(0xDEAD));
        receiver.nominateEmergencyPauser(address(0));
        assertEq(receiver.pendingEmergencyPauser(), address(0));
        receiver.nominateEmergencyPauser(address(0xDEAD));
        receiver.nominateUpgradeAuthority(successor);
        vm.prank(successor);
        receiver.acceptUpgradeAuthority();
        assertEq(receiver.pendingEmergencyPauser(), address(0));
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedAuthority.selector);
        receiver.nominateEmergencyPauser(successor);

        vm.prank(successor);
        receiver.nominateEmergencyPauser(successor);
        assertEq(receiver.emergencyPauser(), address(this));
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedAuthority.selector);
        receiver.acceptEmergencyPauser();
        vm.prank(successor);
        receiver.acceptEmergencyPauser();
        assertEq(receiver.emergencyPauser(), successor);
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedAuthority.selector);
        receiver.pause();
        vm.prank(successor);
        receiver.pause();

        RegistryStatusReceiverNext next = new RegistryStatusReceiverNext();
        vm.prank(successor);
        vm.expectRevert(RegistryStatusReceiver.UpgradesLocked.selector);
        receiver.upgradeToAndCall(address(next), "");
    }

    function testInvalidOwnerAndNonUUPSUpgradeAreRejected() public {
        vm.expectRevert(RegistryStatusReceiver.InvalidConfiguration.selector);
        new ERC1967Proxy(
            address(implementation),
            abi.encodeCall(
                RegistryStatusReceiver.initialize,
                (address(forwarder), WORKFLOW, WORKFLOW_OWNER, uint64(3600), address(0), address(this), address(this))
            )
        );
        vm.expectRevert();
        receiver.upgradeToAndCall(address(forwarder), "");
        assertEq(receiver.owner(), address(this));
    }
}
