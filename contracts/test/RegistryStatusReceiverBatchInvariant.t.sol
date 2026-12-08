// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {RegistryStatusReceiver} from "../src/RegistryStatusReceiver.sol";
import {IRegistryAnchor} from "../src/interfaces/IRegistryAnchor.sol";
import {LocalStatusForwarder} from "./RegistryStatusReceiver.t.sol";

contract BatchLifecycleHandler is Test {
    bytes32 private constant WORKFLOW = keccak256("batch-invariant");
    bytes32 private constant BATCH = keccak256("first batch");
    bytes32 private constant ROOT = keccak256("first root");
    bytes32 private constant MANIFEST = keccak256("first manifest");
    LocalStatusForwarder private immutable forwarder;
    RegistryStatusReceiver private immutable receiver;
    RegistryStatusReceiver private immutable first;
    RegistryStatusReceiver private immutable second;
    bool private usingSecond;
    uint64 private immutable submittedAt;
    bool public unexpectedDelivery;

    constructor() {
        forwarder = new LocalStatusForwarder();
        first = new RegistryStatusReceiver();
        second = new RegistryStatusReceiver();
        receiver = RegistryStatusReceiver(
            address(
                new ERC1967Proxy(
                    address(first),
                    abi.encodeCall(
                        RegistryStatusReceiver.initialize,
                        (address(forwarder), WORKFLOW, address(this), 3600, address(this), address(this), address(this))
                    )
                )
            )
        );
        deliver(0);
        submittedAt = uint64(block.timestamp);
        require(receiver.getBatch(BATCH).root == ROOT);
    }

    function deliver(uint8 mutation) public {
        vm.warp(block.timestamp + 1);
        RegistryStatusReceiver.AnchorCommitment memory batch =
            RegistryStatusReceiver.AnchorCommitment(BATCH, ROOT, MANIFEST, 2, 1);
        uint8 field = mutation % 5;
        if (field == 1) batch.root = bytes32(uint256(1));
        if (field == 2) batch.manifestHash = bytes32(uint256(2));
        if (field == 3) batch.recordCount++;
        if (field == 4) batch.schemaVersion++;
        bytes memory payload = abi.encode(
            keccak256("RegistryStatusReceiver.batch.v2"),
            block.chainid,
            address(receiver),
            receiver.workflowEpoch(),
            uint64(block.timestamp),
            uint64(block.timestamp + 300),
            batch
        );
        bool shouldAccept = field == 0 && !receiver.paused();
        try forwarder.deliver(
            receiver, abi.encodePacked(WORKFLOW, bytes10("registry"), address(this), bytes2(0)), payload
        ) {
            if (!shouldAccept) unexpectedDelivery = true;
        } catch {
            if (shouldAccept) unexpectedDelivery = true;
        }
    }

    function togglePause() external {
        if (receiver.paused()) receiver.unpause();
        else receiver.pause();
    }

    function rotate() external {
        receiver.configureWorkflow(WORKFLOW, address(this));
    }

    function upgrade() external {
        receiver.upgradeToAndCall(address(usingSecond ? first : second), "");
        usingSecond = !usingSecond;
    }

    function checkBatch() external view {
        IRegistryAnchor.Batch memory batch = receiver.getBatch(BATCH);
        assertEq(batch.root, ROOT);
        assertEq(batch.manifestHash, MANIFEST);
        assertEq(batch.recordCount, 2);
        assertEq(batch.submittedAt, submittedAt);
        assertFalse(batch.revoked);
        assertEq(batch.supersededBy, bytes32(0));
        assertFalse(unexpectedDelivery);
    }
}

contract RegistryStatusReceiverBatchInvariantTest is Test {
    BatchLifecycleHandler private handler;

    function setUp() public {
        handler = new BatchLifecycleHandler();
        bytes4[] memory selectors = new bytes4[](4);
        selectors[0] = handler.deliver.selector;
        selectors[1] = handler.togglePause.selector;
        selectors[2] = handler.rotate.selector;
        selectors[3] = handler.upgrade.selector;
        targetSelector(FuzzSelector(address(handler), selectors));
        targetContract(address(handler));
    }

    function invariant_committedBatchSurvivesLifecycle() public view {
        handler.checkBatch();
    }
}
