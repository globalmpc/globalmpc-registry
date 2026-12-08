// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @title IRegistryAnchor
/// @notice Fixes integrity commitments of the publicly approved Registry projection on BNB Chain.
///
/// @dev spec 08 §8.4·§8.11 / OD-05·OD-41.
///
/// What this contract does not do:
/// - Store source content. Leaves are commitments; content, PII, contracts, and coordinates
///   stay off-chain.
/// - Judge factuality. Inclusion only means "those bytes were in this batch".
/// - Confer legal effect. Even if it conflicts with the official register, the chain does not
///   decide precedence.
interface IRegistryAnchor {
    /// @notice A batch was submitted.
    /// @param batchId Logical batch identifier generated off-chain. Never reused.
    /// @param root Merkle root. Built from leaves sorted ascending by leafHash plus sorted-pair hashing.
    /// @param manifestHash keccak256 of the batch manifest. The manifest is kept off-chain.
    /// @param schemaVersion canonical serialization/schema version.
    /// @param recordCount Number of records in the batch. Zero is not allowed.
    event RootSubmitted(
        bytes32 indexed batchId,
        bytes32 indexed root,
        bytes32 manifestHash,
        string schemaVersion,
        uint32 recordCount,
        address submitter
    );

    error BatchAlreadyExists(bytes32 batchId);
    error EmptyBatch();
    error ZeroRoot();
    error ZeroBatchId();

    struct Batch {
        bytes32 root;
        bytes32 manifestHash;
        uint32 recordCount;
        uint64 submittedAt;
        bool revoked;
        bytes32 supersededBy;
    }

    function getBatch(bytes32 batchId) external view returns (Batch memory);
}
