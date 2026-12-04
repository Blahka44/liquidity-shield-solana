

## Liquidity Shield  Solana

Liquidity Shield is a pre-execution policy guard and on-chain attestation layer for AI agents managing token vaults on Solana.

## Architecture Diagram

```
[ AI Agent ] ----(proposes action & risk score)----> [ Liquidity Shield Program ]
                                                               |
                                                    [ Policy PDA Check ]
                                                    /                \
                                          (Fail) /                    \ (Pass)
                                                /                      \
                                 [ Write REJECTED ]               [ Execute CPI ]
                                 [ Decision Record]               [ Write EXECUTED]
                                                                  [ Decision Record]
```

## Quick Start

```bash
# Build
cargo build-sbf --tools-version v1.57

# Test
anchor test --skip-build
```

## Threat Model & Security Limitations

### Current MVP Limitations:
* **Risk Score Trust**: The current MVP assumes the agent submits an honest `risk_score`. In production, this must be replaced with a trusted oracle signature (e.g., AtlasYield) to prevent agents from spoofing their own risk score.
* **Agent Authentication**: Currently uses standard Solana signer checks. Future versions will integrate Decentralized Identifiers (DIDs).
* **Upgrade Authority**: The program is currently upgradeable by the deployer. This must be burned or moved to a multisig before mainnet.

## Security Testing
* **Pre-execution safety**: Rejected proposals change no token balances.
* **Dual-outcome attestations**: Both rejected and executed proposals create DecisionRecord PDAs.
* **Hash reproducibility**: The verifier recomputes the decision hash and matches it to the on-chain record (See `VERIFICATION.md`).
* **Replay resistance**: Reusing a proposal ID fails to create a new record.

## Repository Structure
* `programs/liquidity_shield_solana/` — The Anchor smart contract.
* `tests/` — Integration tests for policy enforcement.
* `scripts/` — Devnet deployment and cryptographic verifier scripts.


## Hardened SBPFv3 build status

The hardened implementation is committed to this repository and has passed five local security tests:

- unauthorized keepers cannot write decisions;
- rejected proposals create an attestation and do not transfer tokens;
- approved proposals transfer tokens before recording `EXECUTED`;
- replaying a proposal hash is blocked;
- vault transfers are gated by the program policy.

The hardened implementation is **not yet deployed to Devnet**. The current Devnet program is an earlier version.

### Verified SBPFv3 build

- Program ID: `7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH`
- Anchor CLI: `0.32.2`
- Solana CLI: `4.3.0`
- cargo-build-sbf: `4.2.0`
- Platform tools: `v1.56`
- Build target: SBPFv3
- ELF flags: `0x3`
- ELF SHA-256: `995b1e89f8da43fe6f029a882e8c5c9adaff8e1721eb3f92dee85cac2dea182b`
- ELF size: `334,544` bytes
- Local security tests: `5 passing`

Build command:

```bash
cargo build-sbf --tools-version v1.56 --arch v3
