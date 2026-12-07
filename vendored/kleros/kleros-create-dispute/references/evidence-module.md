# EvidenceModule implementations (verified 2026-11-04)

`evidence` keys `submitEvidence` by the resolver's evidence group (`_externalDisputeID`),
which is correct only for the EvidenceModule implementations deployed today:

| Network | EvidenceModule proxy | Implementation (EIP-1967 slot) |
|---|---|---|
| Arbitrum One | `0x48e052B4A6dC4F30e90930F1CeaAFd83b3981EB3` | `0xA502A3942abCF8e71FBD87ed442B39b798b192C8` |
| Arbitrum Sepolia | `0xA88A9a25cE7f1d8b3941dA3b322Ba91D009E1397` | `0xC4e64e6E949936a18269937FC1e18cb11E3db14D` |

These match kleros-v2 `master`. Its `dev` branch re-keys `submitEvidence` by
arbitrator dispute ID behind the same proxy, so an upgrade could silently change which
case a submission attaches to. The helper reads the EIP-1967 implementation slot and
**refuses** `evidence` (and blocks `receipt`) on any other implementation. Do not
work around it: the skill needs updating.
