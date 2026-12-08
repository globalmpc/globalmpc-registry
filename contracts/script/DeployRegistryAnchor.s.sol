// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {RegistryStatusReceiver} from "../src/RegistryStatusReceiver.sol";

import {IRegistryAnchor} from "../src/interfaces/IRegistryAnchor.sol";

/// @dev Fixture for the released Anvil browser workflow.
contract LocalRegistryReceiverFixture is RegistryStatusReceiver {
    address private localAnchorSubmitter;

    function initializeLocalAnchor(address admin, address submitter, address pauser) external initializer {
        if (block.chainid != 31337 || admin == address(0) || submitter == address(0) || pauser == address(0)) {
            revert RegistryStatusReceiver.InvalidConfiguration();
        }
        __Ownable_init(admin);
        __Ownable2Step_init();
        localAnchorSubmitter = submitter;
        emergencyPauser = pauser;
        upgradeAuthority = admin;
    }

    /// @notice Local-only ABI for the existing Anvil worker and browser fixtures.
    function submitRoot(
        bytes32 batchId,
        bytes32 root,
        bytes32 manifestHash,
        string calldata schemaVersion,
        uint32 recordCount
    ) external {
        if (block.chainid != 31337 || msg.sender != localAnchorSubmitter) {
            revert RegistryStatusReceiver.UnauthorizedAuthority();
        }
        if (paused) revert RegistryStatusReceiver.ReceiverPaused();
        if (batchId == bytes32(0)) revert IRegistryAnchor.ZeroBatchId();
        if (root == bytes32(0)) revert IRegistryAnchor.ZeroRoot();
        if (recordCount == 0) revert IRegistryAnchor.EmptyBatch();
        if (getBatch(batchId).root != bytes32(0)) revert IRegistryAnchor.BatchAlreadyExists(batchId);
        _recordBatch(batchId, root, manifestHash, recordCount, schemaVersion);
    }

}

/// @notice Compatibility entry point for the released Anvil browser integration workflow.
contract DeployRegistryAnchor is Script {
    function run() external returns (LocalRegistryReceiverFixture receiver) {
        require(block.chainid == 31337, "Local Anchor compatibility requires Anvil");
        uint256 deployer = vm.envUint("ANCHOR_DEPLOYER_KEY");
        address admin = vm.envAddress("ANCHOR_ADMIN");
        address submitter = vm.envAddress("ANCHOR_SUBMITTER");
        address pauser = vm.envAddress("ANCHOR_PAUSER");

        vm.startBroadcast(deployer);
        LocalRegistryReceiverFixture implementation = new LocalRegistryReceiverFixture();
        receiver = LocalRegistryReceiverFixture(
            address(
                new ERC1967Proxy(
                    address(implementation),
                    abi.encodeCall(LocalRegistryReceiverFixture.initializeLocalAnchor, (admin, submitter, pauser))
                )
            )
        );
        vm.stopBroadcast();
        console.log("RegistryStatusReceiver proxy", address(receiver));
        console.log("RegistryAnchorV1", address(receiver));
    }
}
