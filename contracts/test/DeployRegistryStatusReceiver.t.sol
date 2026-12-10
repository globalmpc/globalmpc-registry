// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Test} from "forge-std/Test.sol";
import {DeployRegistryStatusReceiver} from "../script/DeployRegistryStatusReceiver.s.sol";
import {RegistryStatusReceiver} from "../src/RegistryStatusReceiver.sol";
import {LocalStatusForwarder} from "./RegistryStatusReceiver.t.sol";

contract ReceiverDeployHarness is DeployRegistryStatusReceiver {
    function exercise(uint256 key, address admin, address forwarder) external returns (RegistryStatusReceiver) {
        return deploy(key, admin, forwarder, bytes32(0), address(0), 3600, false);
    }

    function exerciseEoa(uint256 key, address admin, address forwarder) external returns (RegistryStatusReceiver) {
        return deploy(key, admin, forwarder, bytes32(0), address(0), 3600, true);
    }
}

contract DistinctPinHarness is ReceiverDeployHarness {
    function bscPins() internal pure override returns (address, address) {
        return (address(0x56), address(0x97));
    }

    function selected() external view returns (address) {
        return defaultForwarder();
    }
}

contract DeploymentSafeFixture {
    address public masterCopy;
    uint256 public getThreshold = 2;
    address private module;

    constructor(address singleton) {
        masterCopy = singleton;
    }

    function setConfiguration(uint256 threshold, address enabledModule) external {
        getThreshold = threshold;
        module = enabledModule;
    }

    function getOwners() external pure returns (address[] memory owners) {
        owners = new address[](2);
        owners[0] = address(0x101);
        owners[1] = address(0x102);
    }

    function getModulesPaginated(address, uint256) external view returns (address[] memory modules, address next) {
        modules = new address[](module == address(0) ? 0 : 1);
        if (modules.length > 0) modules[0] = module;
        return (modules, address(1));
    }
}

contract DeployRegistryStatusReceiverTest is Test {
    ReceiverDeployHarness private harness;
    address private constant MAINNET_FORWARDER = 0x76c9cf548b4179F8901cda1f8623568b58215E62;
    address private constant TESTNET_FORWARDER = 0x76c9cf548b4179F8901cda1f8623568b58215E62;

    function setApprovedPolicy(string memory prefix) private {
        vm.setEnv(string.concat(prefix, "_THRESHOLD"), "2");
        vm.setEnv(
            string.concat(prefix, "_OWNERS"),
            "0x0000000000000000000000000000000000000102,0x0000000000000000000000000000000000000101"
        );
    }

    function setUp() public {
        harness = new ReceiverDeployHarness();
    }

    function testRefusesUnsupportedChain() public {
        vm.chainId(5611);
        vm.expectRevert("Unsupported deployment chain");
        harness.exercise(1, address(this), address(this));
        vm.expectRevert("Unsupported deployment chain");
        harness.run();
    }

    function checkBscEoaMode() private {
        vm.chainId(97);
        (address deployer, uint256 key) = makeAddrAndKey("cre-testnet-eoa-deployer");
        vm.deal(deployer, 1 ether);
        address admin = makeAddr("cre-testnet-eoa-admin");
        LocalStatusForwarder local = new LocalStatusForwarder();
        vm.etch(TESTNET_FORWARDER, address(local).code);
        vm.expectRevert("Unexpected BSC forwarder");
        harness.exerciseEoa(key, admin, address(local));
        RegistryStatusReceiver receiver = harness.exerciseEoa(key, admin, TESTNET_FORWARDER);
        assertEq(receiver.owner(), admin);
        assertEq(receiver.upgradeAuthority(), admin);
        assertEq(receiver.emergencyPauser(), admin);
        assertEq(receiver.workflowEpoch(), 0);
    }

    function testBscDeploymentAndRoleSafePreflight() public {
        // Both scenarios mutate the same process-wide Safe hash environment variables.
        vm.setEnv("CRE_BSC_MAINNET", "false");
        DistinctPinHarness distinct = new DistinctPinHarness();
        vm.chainId(31337);
        assertEq(distinct.selected(), address(0));
        vm.chainId(97);
        assertEq(distinct.selected(), address(0x97));
        vm.expectRevert("Unexpected BSC forwarder");
        distinct.exercise(1, address(this), address(0x56));
        checkBscEoaMode();
        checkBscDeployment(97, TESTNET_FORWARDER);
        vm.chainId(56);
        vm.expectRevert("Mainnet deployment target mismatch");
        harness.exercise(1, address(this), MAINNET_FORWARDER);
        vm.setEnv("CRE_BSC_MAINNET", "true");
        assertEq(distinct.selected(), address(0x56));
        vm.expectRevert("Unexpected BSC forwarder");
        distinct.exercise(1, address(this), address(0x97));
        vm.expectRevert("EOA mode forbidden on mainnet");
        harness.exerciseEoa(1, address(this), MAINNET_FORWARDER);
        checkBscDeployment(56, MAINNET_FORWARDER);
        vm.chainId(97);
        vm.expectRevert("Mainnet deployment target mismatch");
        harness.exercise(1, address(this), TESTNET_FORWARDER);
        vm.setEnv("CRE_BSC_MAINNET", "false");
        checkRoleSafePreflight();
    }

    function checkBscDeployment(uint256 chainId, address forwarder) private {
        vm.chainId(chainId);
        vm.etch(forwarder, hex"");
        (address signer, uint256 key) = makeAddrAndKey("receiver-bsc-deployer");
        vm.deal(signer, 1 ether);
        vm.expectRevert("Unexpected BSC forwarder");
        harness.exercise(key, address(this), address(this));
        vm.expectRevert("Public development key refused");
        harness.exercise(key, 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266, forwarder);
        vm.expectRevert("Invalid receiver configuration");
        harness.exercise(key, address(this), forwarder);
        LocalStatusForwarder local = new LocalStatusForwarder();
        vm.etch(forwarder, address(local).code);
        address singleton = address(local);
        DeploymentSafeFixture adminSafe = new DeploymentSafeFixture(singleton);
        DeploymentSafeFixture upgradeSafe = new DeploymentSafeFixture(singleton);
        address admin = address(adminSafe);
        address pauser = address(new DeploymentSafeFixture(singleton));
        address upgrader = address(upgradeSafe);
        vm.setEnv("REGISTRY_SAFE_PROXY_CODE_HASH", vm.toString(admin.codehash));
        vm.setEnv("REGISTRY_SAFE_IMPLEMENTATION_CODE_HASH", vm.toString(singleton.codehash));
        setApprovedPolicy("CRE_WORKFLOW_ADMIN");
        setApprovedPolicy("CRE_UPGRADER");
        setApprovedPolicy("CRE_PAUSER");
        vm.setEnv("CRE_PAUSER", vm.toString(pauser));
        vm.setEnv("CRE_UPGRADER", vm.toString(address(0)));
        vm.expectRevert("Receiver roles must be configured");
        harness.exercise(key, admin, forwarder);
        vm.setEnv("CRE_UPGRADER", vm.toString(upgrader));
        vm.setEnv("CRE_PAUSER", vm.toString(address(0)));
        vm.expectRevert("Receiver roles must be configured");
        harness.exercise(key, admin, forwarder);
        vm.setEnv("CRE_PAUSER", "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
        vm.expectRevert("Public development key refused");
        harness.exercise(key, admin, forwarder);
        vm.setEnv("CRE_PAUSER", vm.toString(pauser));
        vm.setEnv("CRE_UPGRADER", "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
        vm.expectRevert("Public development key refused");
        harness.exercise(key, admin, forwarder);
        vm.setEnv("CRE_PAUSER", vm.toString(makeAddr("non-contract-pauser")));
        vm.setEnv("CRE_UPGRADER", vm.toString(upgrader));
        vm.expectRevert("Unexpected Safe proxy");
        harness.exercise(key, admin, forwarder);
        vm.setEnv("CRE_PAUSER", vm.toString(pauser));
        upgradeSafe.setConfiguration(1, address(0));
        vm.expectRevert("Invalid Safe threshold");
        harness.exercise(key, admin, forwarder);
        upgradeSafe.setConfiguration(2, address(0x1234));
        vm.expectRevert("Safe modules must be disabled");
        harness.exercise(key, admin, forwarder);
        upgradeSafe.setConfiguration(2, address(0));
        vm.setEnv("CRE_PAUSER", vm.toString(admin));
        vm.expectRevert("Use one shared Safe or three distinct Safes");
        harness.exercise(key, admin, forwarder);
        vm.setEnv("CRE_UPGRADER", vm.toString(admin));
        vm.setEnv("CRE_PAUSER_THRESHOLD", "3");
        vm.expectRevert("Invalid Safe threshold");
        harness.exercise(key, admin, forwarder);
        setApprovedPolicy("CRE_PAUSER");
        {
            RegistryStatusReceiver shared = harness.exercise(key, admin, forwarder);
            assertEq(shared.owner(), admin);
            assertEq(shared.upgradeAuthority(), admin);
            assertEq(shared.emergencyPauser(), admin);
        }
        vm.setEnv("CRE_PAUSER", vm.toString(pauser));
        vm.setEnv("CRE_UPGRADER", vm.toString(upgrader));
        RegistryStatusReceiver receiver = harness.exercise(key, admin, forwarder);
        assertEq(receiver.owner(), admin);
        assertEq(receiver.emergencyPauser(), pauser);
        assertEq(receiver.upgradeAuthority(), upgrader);
        assertEq(receiver.trustedForwarder(), forwarder);
        assertEq(receiver.expectedWorkflowId(), bytes32(0));
        address nominee = makeAddr("successor-upgrader");
        vm.prank(upgrader);
        receiver.nominateUpgradeAuthority(nominee);
        vm.prank(nominee);
        receiver.acceptUpgradeAuthority();
        assertEq(receiver.upgradeAuthority(), nominee);

        RegistryStatusReceiver next = new RegistryStatusReceiver();
        vm.prank(nominee);
        receiver.upgradeToAndCall(address(next), "");
        assertEq(
            vm.load(address(receiver), bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1)),
            bytes32(uint256(uint160(address(next))))
        );

        vm.prank(nominee);
        receiver.lockUpgrades();
        vm.prank(nominee);
        vm.expectRevert(RegistryStatusReceiver.UpgradesLocked.selector);
        receiver.upgradeToAndCall(address(next), "");
    }

    function checkRoleSafePreflight() private {
        vm.chainId(97);
        address singleton = address(new LocalStatusForwarder());
        DeploymentSafeFixture nominee = new DeploymentSafeFixture(singleton);
        vm.setEnv("REGISTRY_SAFE_PROXY_CODE_HASH", vm.toString(address(nominee).codehash));
        vm.setEnv("REGISTRY_SAFE_IMPLEMENTATION_CODE_HASH", vm.toString(singleton.codehash));
        setApprovedPolicy("REGISTRY_SAFE");
        vm.setEnv("REGISTRY_SAFE_THRESHOLD", "3");
        vm.expectRevert("Invalid Safe threshold");
        harness.verifyRoleSafe(97, address(nominee));
        vm.setEnv("REGISTRY_SAFE_THRESHOLD", "2");
        vm.setEnv(
            "REGISTRY_SAFE_OWNERS",
            "0x0000000000000000000000000000000000000101,0x0000000000000000000000000000000000000103"
        );
        vm.expectRevert("Unexpected Safe owners");
        harness.verifyRoleSafe(97, address(nominee));
        setApprovedPolicy("REGISTRY_SAFE");
        harness.verifyRoleSafe(97, address(nominee));

        vm.chainId(56);
        vm.expectRevert("Unexpected Safe verification chain");
        harness.verifyRoleSafe(97, address(nominee));
        harness.verifyRoleSafe(56, address(nominee));
        vm.expectRevert("Unexpected Safe verification chain");
        harness.verifyRoleSafe(0, address(nominee));
        vm.chainId(97);

        vm.setEnv("REGISTRY_SAFE_PROXY_CODE_HASH", vm.toString(bytes32(0)));
        vm.expectRevert("Unexpected Safe proxy");
        harness.verifyRoleSafe(97, address(nominee));
        vm.setEnv("REGISTRY_SAFE_PROXY_CODE_HASH", vm.toString(address(nominee).codehash));

        vm.expectRevert("Unexpected Safe proxy");
        harness.verifyRoleSafe(97, makeAddr("eoa-nominee"));
        vm.expectRevert("Unexpected Safe proxy");
        harness.verifyRoleSafe(97, singleton);
        DeploymentSafeFixture wrongSingleton = new DeploymentSafeFixture(address(harness));
        vm.expectRevert("Unexpected Safe singleton");
        harness.verifyRoleSafe(97, address(wrongSingleton));

        nominee.setConfiguration(1, address(0));
        vm.expectRevert("Invalid Safe threshold");
        harness.verifyRoleSafe(97, address(nominee));
        nominee.setConfiguration(2, address(0x1234));
        vm.expectRevert("Safe modules must be disabled");
        harness.verifyRoleSafe(97, address(nominee));
    }

    function testSeparatedRolesCanBeAssignedToOrdinaryAddresses() public {
        address admin = makeAddr("admin");
        address successor = makeAddr("successor");
        address upgrader = makeAddr("upgrader");
        address pauser = makeAddr("pauser");
        address forwarder = address(new LocalStatusForwarder());
        RegistryStatusReceiver implementation = new RegistryStatusReceiver();
        bytes memory invalid = abi.encodeCall(
            RegistryStatusReceiver.initialize, (forwarder, bytes32(0), address(0), 3600, admin, upgrader, admin)
        );
        vm.expectRevert(RegistryStatusReceiver.GovernanceRolesMustBeDistinct.selector);
        new ERC1967Proxy(address(implementation), invalid);
        bytes memory initializer = abi.encodeCall(
            RegistryStatusReceiver.initialize, (forwarder, bytes32(0), address(0), 3600, admin, upgrader, pauser)
        );
        RegistryStatusReceiver receiver =
            RegistryStatusReceiver(address(new ERC1967Proxy(address(implementation), initializer)));

        vm.prank(upgrader);
        vm.expectRevert(RegistryStatusReceiver.GovernanceRolesMustBeDistinct.selector);
        receiver.nominateEmergencyPauser(admin);

        vm.prank(upgrader);
        vm.expectRevert(RegistryStatusReceiver.GovernanceRolesMustBeDistinct.selector);
        receiver.nominateUpgradeAuthority(pauser);

        vm.prank(admin);
        vm.expectRevert(RegistryStatusReceiver.GovernanceRolesMustBeDistinct.selector);
        receiver.transferOwnership(upgrader);

        vm.prank(upgrader);
        receiver.nominateUpgradeAuthority(successor);
        vm.prank(upgrader);
        receiver.nominateEmergencyPauser(successor);
        vm.prank(successor);
        receiver.acceptEmergencyPauser();
        vm.prank(successor);
        vm.expectRevert(RegistryStatusReceiver.GovernanceRolesMustBeDistinct.selector);
        receiver.acceptUpgradeAuthority();

        vm.prank(upgrader);
        receiver.nominateEmergencyPauser(pauser);
        vm.prank(pauser);
        receiver.acceptEmergencyPauser();
        vm.prank(admin);
        receiver.transferOwnership(successor);
        vm.prank(upgrader);
        receiver.nominateEmergencyPauser(successor);
        vm.prank(successor);
        receiver.acceptEmergencyPauser();
        vm.prank(successor);
        vm.expectRevert(RegistryStatusReceiver.GovernanceRolesMustBeDistinct.selector);
        receiver.acceptOwnership();
        vm.prank(upgrader);
        receiver.nominateEmergencyPauser(pauser);
        vm.prank(pauser);
        receiver.acceptEmergencyPauser();

        vm.prank(successor);
        receiver.acceptOwnership();
        assertEq(receiver.owner(), successor);

        vm.prank(successor);
        receiver.configureWorkflow(bytes32(uint256(1)), pauser);
        assertEq(receiver.expectedWorkflowOwner(), pauser);
    }

    function testLegacySafeHashStillEnforcesRoleSeparationWithoutCheckingCode() public {
        address admin = makeAddr("legacy admin");
        address forwarder = address(new LocalStatusForwarder());
        RegistryStatusReceiver implementation = new RegistryStatusReceiver();
        RegistryStatusReceiver receiver = RegistryStatusReceiver(
            address(
                new ERC1967Proxy(
                    address(implementation),
                    abi.encodeCall(
                        RegistryStatusReceiver.initialize,
                        (forwarder, bytes32(0), address(0), 3600, admin, admin, admin)
                    )
                )
            )
        );
        // The first word of the former Safe policy was its proxy runtime hash.
        bytes32 legacyPolicySlot = bytes32(uint256(13));
        assertEq(vm.load(address(receiver), legacyPolicySlot), bytes32(0));
        vm.prank(admin);
        receiver.nominateEmergencyPauser(admin);
        assertEq(receiver.pendingEmergencyPauser(), admin);

        bytes32 legacyHash = keccak256("legacy Safe proxy code");
        vm.store(address(receiver), legacyPolicySlot, legacyHash);
        assertEq(vm.load(address(receiver), legacyPolicySlot), legacyHash);
        vm.prank(admin);
        vm.expectRevert(RegistryStatusReceiver.GovernanceRolesMustBeDistinct.selector);
        receiver.nominateEmergencyPauser(admin);
        RegistryStatusReceiver next = new RegistryStatusReceiver();
        vm.prank(admin);
        receiver.upgradeToAndCall(address(next), "");
        assertEq(receiver.upgradeAuthority(), admin);
    }
}
