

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

The hardened implementation is deployed on Solana Devnet and was verified with live rejected and executed attestations on 4 December 2026.

## Pending V2 attestation-binding upgrade

Commit [`0347a22`](https://github.com/Blahka44/liquidity-shield-solana/commit/0347a22) introduces a locally tested attestation-binding upgrade. It is **not deployed to Devnet yet**.

V2 changes the decision commitment so it binds the actual guarded transfer parameters:

- policy version and policy hash;
- action and risk score;
- vault PDA;
- source token account;
- destination token account;
- token mint;
- exact token amount;
- raw-input hash.

V2 writes a new `DecisionRecordV2` account type. Legacy `DecisionRecord` accounts remain readable, and V2 intentionally uses the existing proposal PDA seeds so a proposal already recorded under V1 remains replay-blocked.

For V2, typed account fields are the authoritative description of the executed transfer. The raw input JSON remains signed/hashed context and is independently committed alongside those typed fields.

The generated client API changes the guarded-transfer account name from `decisionRecord` to `decisionRecordV2`. The V2 verifier is for V2 records; historic V1 records remain publicly available through the legacy account type.

### Live Devnet verification

- Program: [`7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH`](https://explorer.solana.com/address/7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH?cluster=devnet)
- Hardened SBPFv3 upgrade: [`5VyXGmzJHjBeMKMbd8nBFqpdfBzEdSs7LYgaDwo2sLcES75nghF7XMDkQEXRByajs7modjWGa5s2zidSxosA2CxC`](https://explorer.solana.com/tx/5VyXGmzJHjBeMKMbd8nBFqpdfBzEdSs7LYgaDwo2sLcES75nghF7XMDkQEXRByajs7modjWGa5s2zidSxosA2CxC?cluster=devnet)
- Keeper configuration: [`2z6Gw1FfJa47LAJZL8zTuMagEGXcZvJQ5Hzx4GreQb7uuVgWfxqj4gsUbcGudAKLFcKxC5w4DSPVd7Ymk1csEAKb`](https://explorer.solana.com/tx/2z6Gw1FfJa47LAJZL8zTuMagEGXcZvJQ5Hzx4GreQb7uuVgWfxqj4gsUbcGudAKLFcKxC5w4DSPVd7Ymk1csEAKb?cluster=devnet)
- Rejected DecisionRecord: [`6mGWSmXchQ8rQ7ZwmZvr1JrNaN477qyTe9fEpzG3YM8Y`](https://explorer.solana.com/address/6mGWSmXchQ8rQ7ZwmZvr1JrNaN477qyTe9fEpzG3YM8Y?cluster=devnet)
- Executed DecisionRecord: [`BcwFW21E2dXRXL9fHSht4JsMAo1dZBh2XLWfS39D4f8G`](https://explorer.solana.com/address/BcwFW21E2dXRXL9fHSht4JsMAo1dZBh2XLWfS39D4f8G?cluster=devnet)

Both records were independently verified by reproducing SHA-256 hashes from their exact raw inputs.

### Canonical policy-v2 verification

The original policy was refreshed under the hardened policy-hash formula without changing its risk limit (`50`) or allowed-action mask (`65535`). The refresh incremented its version from `1` to `2`.

- Policy hash refresh: [`YtDTs1V72SPN9CXpYeEttrDHzqd1boj6N8t2MeH9pPniXUK8u3dhagYMBpP8MojU45xz8dJQhNoryda35qoqtx8`](https://explorer.solana.com/tx/YtDTs1V72SPN9CXpYeEttrDHzqd1boj6N8t2MeH9pPniXUK8u3dhagYMBpP8MojU45xz8dJQhNoryda35qoqtx8?cluster=devnet)
- Canonical policy hash: `8ad062684b45216476714b989f1ad8d05d554d64fb1118ce53faba75794d0516`
- Rejected DecisionRecord: [`2CSf7ckCsWhuJFVwkCzYGhKYsa6drmDjG4gWDBGn9PYV`](https://explorer.solana.com/address/2CSf7ckCsWhuJFVwkCzYGhKYsa6drmDjG4gWDBGn9PYV?cluster=devnet)
- Executed DecisionRecord: [`5ZPptNCaukk1fm1wE7FsPDn7pXv4EBzSZX1od2ZXder5`](https://explorer.solana.com/address/5ZPptNCaukk1fm1wE7FsPDn7pXv4EBzSZX1od2ZXder5?cluster=devnet)

For both records, the independent verifier reproduced the proposal hash, raw-input hash, action tag, policy hash, canonical PDA bump, and full decision hash directly from public Solana account data and the supplied raw intent.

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
