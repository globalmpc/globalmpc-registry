# Historical opBNB testnet Anchor deployment

The standalone Anchor contracts are historical deployments. New contract rehearsals use
[RegistryStatusReceiver](../../contracts/README.md) on BSC Testnet (97). The dev worker and the
public Explorer can continue reading and verifying historical opBNB commitments at the original
addresses. The local browser CI deployment script targets Anvil.

## Deployment record

The current opBNB testnet deployment. It is not upgradeable: a new version is a new address,
and this one stays readable. Public proofs and hash search name the contract each anchor was
sent to (`contractAddress`, stored with the transaction hash), so anchors made here keep pointing
at this address after a new version is deployed.

| Field | Value |
|---|---|
| Chain | opBNB testnet (5611) |
| Contract | RegistryAnchorV1 (runtime 5,874 bytes) |
| Address | [`0x40197aff5a3db7542ceff4198fc52dc730a6c39f`](https://testnet.opbnbscan.com/address/0x40197aff5a3db7542ceff4198fc52dc730a6c39f) |
| Deploy transaction | [`0xb988b33f528f9a151fb34bea4c343ae9118dd1598969936de7f16425dcb884a3`](https://testnet.opbnbscan.com/tx/0xb988b33f528f9a151fb34bea4c343ae9118dd1598969936de7f16425dcb884a3) |
| Block | 217760921 |
| Source commit | `a3b8538` (`contracts/src` unchanged since `060c1f3`) |
| Admin (`DEFAULT_ADMIN_ROLE`, `defaultAdmin()`) | `0xb4BED63690D1A7DB7E7a1f856eE42F82ECf22D3f` |
| Pauser (`PAUSER_ROLE`) | `0xb4BED63690D1A7DB7E7a1f856eE42F82ECf22D3f` |
| Submitter (`ANCHOR_SUBMITTER_ROLE`) | `0x97839769Ca75A189C8E55Ef77c61fA3fC6aF7ab6` |
| Admin delay (`defaultAdminDelay()`) | 3600 s |
| Deployed | 2026-10-29 |

Checked on chain after deployment: the submitter role is held only by the submitter, the admin
and pauser roles by the admin, no admin handover is pending, and the contract is not paused.

## Correcting a batch

`revokeBatch` and `supersedeBatch` are permanent, and the order matters. A batch takes one
`supersededBy` link, and only an unrevoked head of a chain can become a successor. So
**revoking a successor ends its predecessor's line for good**: after A→B, revoking B leaves A
pointing at a withdrawn root, and neither A nor B can be linked onward. To correct, submit the
replacement and supersede the bad head with it first. Revoke a head only when that line should
end with no replacement.

## Source verification

The deployment above was verified on opBNBScan on 2026-11-13:
[`RegistryAnchorV1`](https://testnet.opbnbscan.com/address/0x40197afF5a3DB7542ceFF4198FC52DC730A6C39F).
Its verification API returned `Pass - Verified` with match status `partial`.

The deployed build uses `bytecodeHash: none` and `appendCBOR: false`.
opBNBScan rejected that input with `Unexpected data: 0x80`; submitting the same
sources and compiler settings with `appendCBOR: true` succeeded. The submitted
runtime differs only by the 12-byte compiler metadata trailer; removing that
trailer reproduces all 5,874 deployed runtime bytes. The deployed contract and
repository build settings were not changed.

[Sourcify](https://repo.sourcify.dev/5611/0x40197afF5a3DB7542ceFF4198FC52DC730A6C39F)
verified the original build settings, including creation and runtime matches.
