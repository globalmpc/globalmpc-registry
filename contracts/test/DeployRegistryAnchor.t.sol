// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeployRegistryAnchor, LocalRegistryReceiverFixture} from "../script/DeployRegistryAnchor.s.sol";
import {DevKeyGuard} from "../script/DevKeyGuard.sol";
import {RegistryStatusReceiver} from "../src/RegistryStatusReceiver.sol";
import {IRegistryAnchor} from "../src/interfaces/IRegistryAnchor.sol";

contract DeployRegistryAnchorTest is Test, DevKeyGuard {
    function testLocalWorkerCanSubmitToTheReceiver() public {
        vm.chainId(31337);
        uint256 deployerKey = 0xA11CE;
        address admin = address(0xA1);
        address submitter = address(0xB2);
        vm.setEnv("ANCHOR_DEPLOYER_KEY", vm.toString(bytes32(deployerKey)));
        vm.setEnv("ANCHOR_ADMIN", vm.toString(admin));
        vm.setEnv("ANCHOR_SUBMITTER", vm.toString(submitter));
        vm.setEnv("ANCHOR_PAUSER", vm.toString(admin));
        LocalRegistryReceiverFixture receiver = new DeployRegistryAnchor().run();
        bytes32 batchId = keccak256("batch");
        bytes32 root = keccak256("root");

        vm.expectRevert(RegistryStatusReceiver.UnauthorizedAuthority.selector);
        receiver.submitRoot(batchId, root, bytes32(0), "1", 1);

        vm.prank(submitter);
        receiver.submitRoot(batchId, root, bytes32(0), "1", 1);
        assertEq(receiver.getBatch(batchId).root, root);

        vm.prank(submitter);
        vm.expectRevert(abi.encodeWithSelector(IRegistryAnchor.BatchAlreadyExists.selector, batchId));
        receiver.submitRoot(batchId, root, bytes32(0), "1", 1);

        vm.chainId(97);
        vm.prank(submitter);
        vm.expectRevert(RegistryStatusReceiver.UnauthorizedAuthority.selector);
        receiver.submitRoot(batchId, root, bytes32(0), "1", 1);
    }

    function testLocalDeploymentRefusesPublicChains() public {
        DeployRegistryAnchor script = new DeployRegistryAnchor();
        vm.chainId(97);
        vm.expectRevert("Local Anchor compatibility requires Anvil");
        script.run();
    }

    /// @dev The worker and the API refuse the same addresses through `packages/config`. Two
    ///      hand-kept lists drift; this reads the TypeScript source and fails when they do.
    function test_DevAddressListsMatchTheTypeScriptSource() public view {
        string memory source = vm.readFile("../packages/config/src/dev-keys.ts");
        _assertSameList(_tsList(source, "ANVIL_DEV_ADDRESSES"), anvilDevAddresses(), "ANVIL_DEV_ADDRESSES");
        _assertSameList(
            _tsList(source, "COMMITTED_FIXTURE_ADDRESSES"), committedFixtureAddresses(), "COMMITTED_FIXTURE_ADDRESSES"
        );
    }

    /// @dev The quoted strings between `NAME: readonly string[] = [` and the closing `];`.
    function _tsList(string memory source, string memory name) private pure returns (string[] memory list) {
        string[] memory afterOpen = vm.split(source, string.concat(name, ": readonly string[] = ["));
        require(afterOpen.length == 2, string.concat(name, " not found exactly once in dev-keys.ts"));
        string[] memory quoted = vm.split(vm.split(afterOpen[1], "];")[0], "\"");
        list = new string[](quoted.length / 2);
        for (uint256 i = 0; i < list.length; i++) {
            list[i] = quoted[2 * i + 1];
        }
    }

    function _assertSameList(string[] memory expected, address[] memory actual, string memory name) private pure {
        assertEq(actual.length, expected.length, name);
        for (uint256 i = 0; i < actual.length; i++) {
            assertEq(vm.toLowercase(vm.toString(actual[i])), expected[i], name);
        }
    }
}
