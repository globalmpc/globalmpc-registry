// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IRegistryAnchor} from "./interfaces/IRegistryAnchor.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";

interface IRegistryStatusReportReceiver {
    function onReport(bytes calldata metadata, bytes calldata report) external;
}

/// @notice Stores the latest Registry observation and append-only batch commitments.
/// @dev The pinned Forwarder authenticates reports. Both paths check workflow identity,
/// destination, epoch and report times. Per record and epoch, status observations require
/// increasing sequences and nondecreasing observation times. Batches have no sequence
/// or cross-batch time ordering. Each batch ID binds an immutable commitment.
contract RegistryStatusReceiver is
    Initializable,
    Ownable2StepUpgradeable,
    UUPSUpgradeable,
    IRegistryStatusReportReceiver,
    IERC165
{
    uint8 public constant CURRENT = 1;
    uint8 public constant NEEDS_RE_REVIEW = 2;
    uint8 public constant REVOKED = 3;
    uint8 public constant EXPIRED = 4;
    uint8 public constant UNAVAILABLE = 5;

    struct Report {
        uint256 chainId;
        address receiver;
        bytes32 recordId;
        uint64 registryVersion;
        bytes32 contentHash;
        uint64 observedAt;
        uint64 validUntil;
        uint64 sequence;
        uint8 status;
    }

    address public trustedForwarder;
    bytes32 public expectedWorkflowId;
    address public expectedWorkflowOwner;
    uint64 public maxReportTTL;
    mapping(bytes32 recordId => Report state) private _states;

    uint64 public workflowEpoch;
    address public upgradeAuthority;
    address public emergencyPauser;
    bool public paused;
    bool public upgradesLocked;
    mapping(bytes32 => uint64) public observationEpoch;
    uint64 public epochActivatedAt;

    struct AnchorCommitment {
        bytes32 batchId;
        bytes32 root;
        bytes32 manifestHash;
        uint32 recordCount;
        uint32 schemaVersion;
    }

    mapping(bytes32 => IRegistryAnchor.Batch) private _batches;
    mapping(bytes32 => uint32) private _schemaVersions;
    // Reserved slots from the testnet rehearsal layout.
    bytes32[] private _deprecatedBatchIds;

    error InvalidAnchorCommitment();
    error AnchorCommitmentConflict(bytes32 batchId);

    address private _deprecatedLocalAnchorSubmitter;
    address public pendingUpgradeAuthority;

    struct GovernanceStorage {
        // Nonzero values enable role separation, including Safe proxy hashes stored by earlier implementations.
        /// @custom:oz-renamed-from proxyHash
        bytes32 roleSeparation;
        // Reserved for storage compatibility with earlier implementations.
        bytes32 singletonHash;
        address guard;
        bytes32 guardHash;
    }

    /// @custom:oz-renamed-from _upgradeSafePolicy
    GovernanceStorage private _governanceStorage;
    address public pendingEmergencyPauser;
    bytes32 private constant ROLE_SEPARATION_ENABLED = bytes32(uint256(1));
    bytes32 private constant BATCH_REPORT_TYPE = keccak256("RegistryStatusReceiver.batch.v2");

    error ReceiverPaused();
    error ReceiverNotPaused();
    error PauseRequired();
    error VersionGap();
    error RevokedVersion();
    error UnauthorizedAuthority();
    error GovernanceRolesMustBeDistinct();
    error InvalidEpoch();
    error UpgradesLocked();
    error WorkflowOwnershipRequired();
    error InvalidConfiguration();

    event ReportAcceptanceChanged(bool paused, uint64 indexed epoch);
    event UpgradesPermanentlyLocked();
    event UpgradeAuthorityTransferStarted(address indexed authority, address indexed nominee);
    event UpgradeAuthorityTransferred(address indexed previousAuthority, address indexed authority);
    event EmergencyPauserTransferStarted(address indexed pauser, address indexed nominee);
    event EmergencyPauserChanged(address indexed pauser);
    error UnauthorizedForwarder();
    error InvalidMetadata();
    error UnauthorizedWorkflow();
    error InvalidReport();
    error InvalidDestination();
    error InvalidReportTime();
    error OutOfOrderReport();
    error VersionRollback();
    error ContentHashConflict();

    event StatusObserved(
        bytes32 indexed recordId,
        uint64 registryVersion,
        bytes32 contentHash,
        uint64 sequence,
        uint8 status,
        uint64 observedAt,
        uint64 validUntil
    );

    event WorkflowConfigured(bytes32 indexed workflowId, address indexed workflowOwner, uint64 epoch);

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address forwarder,
        bytes32 workflowId,
        address workflowOwner,
        uint64 maxTTL,
        address admin,
        address upgrader,
        address pauser
    ) external initializer {
        if (
            forwarder == address(0) || forwarder.code.length == 0 || admin == address(0) || upgrader == address(0)
                || pauser == address(0) || maxTTL == 0 || maxTTL > 1 days
                || (workflowId == bytes32(0)) != (workflowOwner == address(0))
        ) revert InvalidConfiguration();
        _configureRoleSeparation(admin, upgrader, pauser);
        upgradeAuthority = upgrader;
        emergencyPauser = pauser;
        __Ownable_init(admin);
        __Ownable2Step_init();
        trustedForwarder = forwarder;
        maxReportTTL = maxTTL;
        emit UpgradeAuthorityTransferred(address(0), upgrader);
        emit EmergencyPauserChanged(pauser);
        // No workflow exists before CRE registration. A zero pair is a closed
        // bootstrap state, not a wildcard; onReport refuses every report below.
        if (workflowId != bytes32(0)) _configureWorkflow(workflowId, workflowOwner);
    }

    /// @notice Installs governance after upgrading a status-only proxy.
    function initializeGovernance(address upgrader, address pauser) external reinitializer(2) onlyOwner {
        if (
            upgradeAuthority != address(0) || trustedForwarder.code.length == 0 || upgrader == address(0)
                || pauser == address(0)
        ) revert InvalidConfiguration();
        _configureRoleSeparation(owner(), upgrader, pauser);
        upgradeAuthority = upgrader;
        emergencyPauser = pauser;
        _advanceEpoch();
        emit UpgradeAuthorityTransferred(address(0), upgrader);
        emit EmergencyPauserChanged(pauser);
    }

    function _configureRoleSeparation(address admin, address upgrader, address pauser) private {
        if (admin == upgrader && admin == pauser) return;
        if (admin == upgrader || admin == pauser || upgrader == pauser) revert GovernanceRolesMustBeDistinct();
        _governanceStorage.roleSeparation = ROLE_SEPARATION_ENABLED;
    }

    function nominateUpgradeAuthority(address nominee) external onlyUpgradeAuthority {
        if (nominee == address(0)) revert InvalidConfiguration();
        _requireDistinctRole(nominee, owner(), emergencyPauser);
        pendingUpgradeAuthority = nominee;
        emit UpgradeAuthorityTransferStarted(upgradeAuthority, nominee);
    }

    function cancelUpgradeAuthorityTransfer() external onlyUpgradeAuthority {
        delete pendingUpgradeAuthority;
        emit UpgradeAuthorityTransferStarted(upgradeAuthority, address(0));
    }

    function acceptUpgradeAuthority() external {
        if (msg.sender != pendingUpgradeAuthority) revert UnauthorizedAuthority();
        _requireDistinctRole(msg.sender, owner(), emergencyPauser);
        address previous = upgradeAuthority;
        upgradeAuthority = msg.sender;
        delete pendingUpgradeAuthority;
        if (pendingEmergencyPauser != address(0)) {
            delete pendingEmergencyPauser;
            emit EmergencyPauserTransferStarted(emergencyPauser, address(0));
        }
        emit UpgradeAuthorityTransferred(previous, msg.sender);
    }

    function nominateEmergencyPauser(address nominee) external onlyUpgradeAuthority {
        if (nominee != address(0)) _requireDistinctRole(nominee, owner(), upgradeAuthority);
        pendingEmergencyPauser = nominee;
        emit EmergencyPauserTransferStarted(emergencyPauser, nominee);
    }

    function acceptEmergencyPauser() external {
        if (msg.sender != pendingEmergencyPauser) revert UnauthorizedAuthority();
        _requireDistinctRole(msg.sender, owner(), upgradeAuthority);
        emergencyPauser = msg.sender;
        delete pendingEmergencyPauser;
        emit EmergencyPauserChanged(msg.sender);
    }

    function transferOwnership(address nominee) public override onlyOwner {
        if (nominee != address(0)) _requireDistinctRole(nominee, upgradeAuthority, emergencyPauser);
        super.transferOwnership(nominee);
    }

    function _transferOwnership(address newOwner) internal override {
        _requireDistinctRole(newOwner, upgradeAuthority, emergencyPauser);
        super._transferOwnership(newOwner);
    }

    function renounceOwnership() public view override onlyOwner {
        revert WorkflowOwnershipRequired();
    }

    function configureWorkflow(bytes32 workflowId, address workflowOwner) external onlyOwner {
        if (workflowId == bytes32(0) || workflowOwner == address(0)) revert InvalidConfiguration();
        if (expectedWorkflowId != bytes32(0) && !paused) revert PauseRequired();
        _configureWorkflow(workflowId, workflowOwner);
    }

    function _configureWorkflow(bytes32 workflowId, address workflowOwner) private {
        _advanceEpoch();
        expectedWorkflowId = workflowId;
        expectedWorkflowOwner = workflowOwner;
        emit WorkflowConfigured(workflowId, workflowOwner, workflowEpoch);
    }

    function pause() external {
        if (msg.sender != emergencyPauser) revert UnauthorizedAuthority();
        if (paused) revert ReceiverPaused();
        paused = true;
        _advanceEpoch();
        emit ReportAcceptanceChanged(true, workflowEpoch);
    }

    /// @notice Resume only the configuration reviewed by the upgrade authority.
    function unpause(uint64 reviewedEpoch) external onlyUpgradeAuthority {
        if (!paused) revert ReceiverNotPaused();
        if (reviewedEpoch != workflowEpoch) revert InvalidEpoch();
        paused = false;
        _advanceEpoch();
        emit ReportAcceptanceChanged(false, workflowEpoch);
    }

    function _advanceEpoch() private {
        ++workflowEpoch;
        epochActivatedAt = SafeCast.toUint64(block.timestamp);
    }

    modifier onlyUpgradeAuthority() {
        if (msg.sender != upgradeAuthority) revert UnauthorizedAuthority();
        _;
    }

    function lockUpgrades() external onlyUpgradeAuthority {
        if (upgradesLocked) revert UpgradesLocked();
        upgradesLocked = true;
        emit UpgradesPermanentlyLocked();
    }

    function _authorizeUpgrade(address) internal view override {
        address authority = upgradeAuthority;
        if (authority == address(0)) {
            // Historical owner-only proxies retain an upgrade exit until governance is initialized.
            authority = owner();
        }
        if (msg.sender != authority) revert UnauthorizedAuthority();
        if (upgradesLocked) revert UpgradesLocked();
    }

    function _requireDistinctRole(address candidate, address firstOtherRole, address secondOtherRole) private view {
        // Both the former Safe code hash and the current marker enable role separation.
        if (_governanceStorage.roleSeparation == bytes32(0)) return;
        if (candidate == firstOtherRole || candidate == secondOtherRole) revert GovernanceRolesMustBeDistinct();
    }

    /// @dev Production KeystoneForwarder metadata has the packed 62-byte identity
    /// followed by a two-byte report ID. Empty simulation metadata is intentionally rejected.
    function onReport(bytes calldata metadata, bytes calldata report) external override {
        if (msg.sender != trustedForwarder) revert UnauthorizedForwarder();
        if (paused) revert ReceiverPaused();
        if (upgradeAuthority == address(0)) revert InvalidConfiguration();
        if (metadata.length != 64) revert InvalidMetadata();
        bytes32 workflowId;
        address workflowOwner;
        assembly {
            workflowId := calldataload(metadata.offset)
            workflowOwner := shr(96, calldataload(add(metadata.offset, 42)))
        }
        if (
            expectedWorkflowId == bytes32(0) || expectedWorkflowOwner == address(0) || workflowId != expectedWorkflowId
                || workflowOwner != expectedWorkflowOwner
        ) {
            revert UnauthorizedWorkflow();
        }
        _receivePayload(report);
    }

    function _receivePayload(bytes calldata payload) private {
        if (payload.length == 11 * 32) {
            (
                bytes32 reportType,
                uint256 chainId,
                address receiver,
                uint64 anchorEpoch,
                uint64 observedAt,
                uint64 validUntil,
                AnchorCommitment memory commitment
            ) = abi.decode(payload, (bytes32, uint256, address, uint64, uint64, uint64, AnchorCommitment));
            if (reportType != BATCH_REPORT_TYPE) revert InvalidReport();
            if (anchorEpoch != workflowEpoch) revert InvalidEpoch();
            if (chainId != block.chainid || receiver != address(this)) revert InvalidDestination();
            _validateReportTime({observedAt: observedAt, validUntil: validUntil, requireFresh: true});
            _appendBatch(commitment);
            return;
        }
        if (payload.length != 10 * 32) revert InvalidReport();
        (Report memory status, uint64 statusEpoch) = abi.decode(payload, (Report, uint64));
        _acceptReport(status, statusEpoch);
    }

    function _appendBatch(AnchorCommitment memory anchor) private {
        if (
            anchor.batchId == bytes32(0) || anchor.root == bytes32(0) || anchor.manifestHash == bytes32(0)
                || anchor.recordCount == 0 || anchor.schemaVersion == 0
        ) revert InvalidAnchorCommitment();

        IRegistryAnchor.Batch storage previous = _batches[anchor.batchId];
        if (previous.root != bytes32(0)) {
            if (
                previous.root != anchor.root || previous.manifestHash != anchor.manifestHash
                    || previous.recordCount != anchor.recordCount
                    || _schemaVersions[anchor.batchId] != anchor.schemaVersion
            ) revert AnchorCommitmentConflict(anchor.batchId);
            return;
        }

        _schemaVersions[anchor.batchId] = anchor.schemaVersion;
        _recordBatch(
            anchor.batchId, anchor.root, anchor.manifestHash, anchor.recordCount, Strings.toString(anchor.schemaVersion)
        );
    }

    function _recordBatch(
        bytes32 batchId,
        bytes32 root,
        bytes32 manifestHash,
        uint32 recordCount,
        string memory schemaVersion
    ) internal {
        _batches[batchId] = IRegistryAnchor.Batch(root, manifestHash, recordCount, SafeCast.toUint64(block.timestamp));
        emit IRegistryAnchor.RootSubmitted(batchId, root, manifestHash, schemaVersion, recordCount, msg.sender);
    }

    function getBatch(bytes32 batchId) public view returns (IRegistryAnchor.Batch memory) {
        return _batches[batchId];
    }

    function _acceptReport(Report memory next, uint64 epoch) internal {
        if (epoch != workflowEpoch) revert InvalidEpoch();
        if (next.chainId != block.chainid || next.receiver != address(this)) revert InvalidDestination();
        if (
            next.recordId == bytes32(0) || next.contentHash == bytes32(0) || next.registryVersion == 0
                || next.sequence == 0 || next.status < CURRENT || next.status > UNAVAILABLE
        ) revert InvalidReport();
        _validateReportTime({
            observedAt: next.observedAt, validUntil: next.validUntil, requireFresh: next.status == CURRENT
        });
        Report storage previous = _states[next.recordId];
        if (observationEpoch[next.recordId] == epoch) {
            if (next.sequence <= previous.sequence || next.observedAt < previous.observedAt) {
                revert OutOfOrderReport();
            }
        }
        if (next.registryVersion < previous.registryVersion) revert VersionRollback();
        // Zero is the uninitialized version. Widen before adding for legacy uint64.max states.
        if (next.registryVersion > uint256(previous.registryVersion) + 1) revert VersionGap();
        if (next.registryVersion == previous.registryVersion) {
            if (next.contentHash != previous.contentHash) revert ContentHashConflict();
            if (previous.status == REVOKED && next.status != REVOKED) revert RevokedVersion();
        }
        observationEpoch[next.recordId] = epoch;
        _states[next.recordId] = next;
        emit StatusObserved(
            next.recordId,
            next.registryVersion,
            next.contentHash,
            next.sequence,
            next.status,
            next.observedAt,
            next.validUntil
        );
    }

    function _validateReportTime(uint64 observedAt, uint64 validUntil, bool requireFresh) private view {
        // A delayed negative observation can clear a still-current record. Keep
        // the signed expiry unchanged so accepting it never extends freshness.
        uint256 latest = uint256(observedAt) + maxReportTTL;
        if (
            observedAt < epochActivatedAt || observedAt > block.timestamp || validUntil <= observedAt
                || validUntil > latest || block.timestamp >= (requireFresh ? validUntil : latest)
        ) revert InvalidReportTime();
    }

    /// @notice Raw latest observation; consumers must inspect status and freshness.
    function getState(bytes32 recordId) external view returns (Report memory) {
        return _states[recordId];
    }

    /// @notice A fresh positive observation, not permission to operate, trade or invest.
    function isCurrent(bytes32 recordId) external view returns (bool) {
        Report storage state = _states[recordId];
        return state.status == CURRENT && isObservationFresh(recordId);
    }

    function isObservationFresh(bytes32 recordId) public view returns (bool) {
        return !paused && workflowEpoch != 0 && observationEpoch[recordId] == workflowEpoch
            && _states[recordId].validUntil > block.timestamp;
    }

    function supportsInterface(bytes4 interfaceId) external pure override returns (bool) {
        return
            interfaceId == type(IRegistryStatusReportReceiver).interfaceId || interfaceId == type(IERC165).interfaceId;
    }
}
