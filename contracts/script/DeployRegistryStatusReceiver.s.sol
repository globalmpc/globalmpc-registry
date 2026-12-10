// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {RegistryStatusReceiver} from "../src/RegistryStatusReceiver.sol";
import {DevKeyGuard} from "./DevKeyGuard.sol";

interface IDeploymentSafe {
    function masterCopy() external view returns (address);
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
    function getModulesPaginated(address start, uint256 pageSize) external view returns (address[] memory, address);
}

contract DeployRegistryStatusReceiver is Script, DevKeyGuard {
    address internal constant BSC_MAINNET_FORWARDER = 0x76c9cf548b4179F8901cda1f8623568b58215E62;
    address internal constant BSC_TESTNET_FORWARDER = 0x76c9cf548b4179F8901cda1f8623568b58215E62;

    function bscPins() internal pure virtual returns (address mainnet, address testnet) {
        return (BSC_MAINNET_FORWARDER, BSC_TESTNET_FORWARDER);
    }

    function defaultForwarder() internal view returns (address) {
        (address mainnet, address testnet) = bscPins();
        if (block.chainid == 56) return mainnet;
        if (block.chainid == 97) return testnet;
        if (block.chainid == 31337) return address(0);
        revert("Unsupported deployment chain");
    }

    function run() external returns (RegistryStatusReceiver receiver) {
        address forwarder = vm.envOr("CRE_FORWARDER", defaultForwarder());
        uint256 key = vm.envUint("ANCHOR_DEPLOYER_KEY");
        address admin = vm.envAddress("CRE_WORKFLOW_ADMIN");
        bytes32 workflowId = vm.envOr("CRE_WORKFLOW_ID", bytes32(0));
        address workflowOwner = vm.envOr("CRE_WORKFLOW_OWNER", address(0));
        uint256 ttl = vm.envOr("CRE_MAX_REPORT_TTL", uint256(3600));
        require(ttl > 0 && ttl <= 1 days, "Invalid report TTL");
        return deploy(key, admin, forwarder, workflowId, workflowOwner, uint64(ttl), vm.envOr("CRE_TESTNET_EOA", false));
    }

    function deploy(
        uint256 key,
        address admin,
        address forwarder,
        bytes32 workflowId,
        address workflowOwner,
        uint64 ttl,
        bool testnetEoa
    ) internal returns (RegistryStatusReceiver receiver) {
        address pinned = defaultForwarder();
        require(vm.envOr("CRE_BSC_MAINNET", false) == (block.chainid == 56), "Mainnet deployment target mismatch");
        require(block.chainid != 56 || !testnetEoa, "EOA mode forbidden on mainnet");
        if (block.chainid != 31337) {
            require(!publicDevAddress(vm.addr(key)) && !publicDevAddress(admin), "Public development key refused");
            require(forwarder == pinned, "Unexpected BSC forwarder");
        }
        require(
            forwarder.code.length > 0 && admin != address(0) && ttl > 0 && ttl <= 1 days
                && (workflowId == bytes32(0)) == (workflowOwner == address(0)),
            "Invalid receiver configuration"
        );
        address pauser = admin;
        address upgrader = admin;
        if (block.chainid != 31337 && !testnetEoa) {
            pauser = vm.envAddress("CRE_PAUSER");
            upgrader = vm.envAddress("CRE_UPGRADER");
            require(upgrader != address(0) && pauser != address(0), "Receiver roles must be configured");
            require(
                (admin == pauser && admin == upgrader) || (admin != pauser && admin != upgrader && pauser != upgrader),
                "Use one shared Safe or three distinct Safes"
            );
            require(!publicDevAddress(upgrader) && !publicDevAddress(pauser), "Public development key refused");
            bytes32 proxyHash = vm.envBytes32("REGISTRY_SAFE_PROXY_CODE_HASH");
            bytes32 singletonHash = vm.envBytes32("REGISTRY_SAFE_IMPLEMENTATION_CODE_HASH");
            validateSafe(admin, proxyHash, singletonHash, "CRE_WORKFLOW_ADMIN");
            validateSafe(upgrader, proxyHash, singletonHash, "CRE_UPGRADER");
            validateSafe(pauser, proxyHash, singletonHash, "CRE_PAUSER");
        }
        bytes memory setup = abi.encodeCall(
            RegistryStatusReceiver.initialize, (forwarder, workflowId, workflowOwner, ttl, admin, upgrader, pauser)
        );
        vm.startBroadcast(key);
        RegistryStatusReceiver implementation = new RegistryStatusReceiver();
        receiver = RegistryStatusReceiver(address(new ERC1967Proxy(address(implementation), setup)));
        vm.stopBroadcast();
        console.log("Receiver proxy", address(receiver));
        console.log("Implementation", address(implementation));
        console.log("Workflow admin", admin);
        console.log("Upgrade authority", upgrader);
        console.log("Emergency pauser", pauser);
        console.log("Workflow configured", workflowId != bytes32(0));
    }

    // Read-only preflight for a proposed role address on the selected RPC chain.
    function verifyRoleSafe(uint256 expectedChainId, address nominee) external view {
        require(expectedChainId != 0 && block.chainid == expectedChainId, "Unexpected Safe verification chain");
        validateSafe(
            nominee,
            vm.envBytes32("REGISTRY_SAFE_PROXY_CODE_HASH"),
            vm.envBytes32("REGISTRY_SAFE_IMPLEMENTATION_CODE_HASH"),
            "REGISTRY_SAFE"
        );
        console.log("Verified role Safe", nominee);
        console.log("Chain ID", block.chainid);
        console.log("Verification block", block.number);
    }

    function validateSafe(address account, bytes32 proxyHash, bytes32 singletonHash, string memory policy)
        private
        view
    {
        require(account.code.length > 0 && account.codehash == proxyHash, "Unexpected Safe proxy");
        IDeploymentSafe safe = IDeploymentSafe(account);
        address singleton = safe.masterCopy();
        require(singleton.code.length > 0 && singleton.codehash == singletonHash, "Unexpected Safe singleton");
        uint256 threshold = safe.getThreshold();
        address[] memory owners = safe.getOwners();
        require(
            threshold >= 2 && threshold <= owners.length
                && threshold == vm.envUint(string.concat(policy, "_THRESHOLD")),
            "Invalid Safe threshold"
        );
        address[] memory approved = vm.envAddress(string.concat(policy, "_OWNERS"), ",");
        require(owners.length == approved.length, "Unexpected Safe owners");
        // Safe returns distinct owners. Equal lengths and coverage of each live owner prove set equality.
        for (uint256 i; i < owners.length; ++i) {
            uint256 j;
            while (j < approved.length && approved[j] != owners[i]) ++j;
            require(j < approved.length, "Unexpected Safe owners");
        }
        (address[] memory modules, address next) = safe.getModulesPaginated(address(1), 1);
        require(modules.length == 0 && next == address(1), "Safe modules must be disabled");
    }
}
