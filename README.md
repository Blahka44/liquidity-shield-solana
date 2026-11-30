# Liquidity Shield (Solana)

A Solana/Anchor prototype for pre-execution policy enforcement and on-chain decision attestations for token-vault transfers.

## Current policy controls (v2 branch)

The policy PDA stores one configured agent, one risk-oracle signer, one SPL token mint, one destination token account, a maximum per-transfer amount, a daily spending limit, a maximum risk score and an allowed-action bitset.

`guarded_transfer` checks the configured agent and oracle keys, risk threshold, action, amount, destination, mint and daily budget before the Token Program CPI. Rejected proposals write a `DecisionRecord` and return without transferring. Approved proposals execute the CPI, update the vault's daily spending counter and write an execution record. Solana transaction atomicity rolls back the transfer and accounting if a later operation fails.

The oracle must co-sign the same Solana transaction as the agent. Its signature covers the full serialized transaction message, including instruction arguments and accounts. The decision hash also binds the raw-input hash, policy hash/version, proposal ID, risk score, action, amount, destination, mint, agent and oracle.

Decision records include the actual amount, destination, mint, policy version, oracle key and a structured rejection reason. The raw input JSON is hashed as opaque input; the program does not parse or claim to validate the truth of its contents.

## Scope and limitations

- This branch supports a single authorized agent, single oracle, single mint and single destination per policy. It is not a general allowlist registry.
- The daily budget uses Unix-day buckets (UTC) and token base units. The configured mint fixes the denomination. This is not a rolling 24-hour window.
- The oracle co-signature attests that the configured oracle approved this exact transaction message. It does not prove that the oracle's risk analysis is correct, that its data sources are truthful, or that an LLM's private reasoning is valid.
- `raw_input_json` is opaque. The program binds its hash to the actual transfer arguments in the decision hash, but does not parse semantic fields from JSON.
- The destination is constrained to one exact token-account address. A future registry is needed for multiple approved recipients.
- These controls only protect transfers that use this program's guarded instruction and vault PDA. They do not intercept arbitrary transfers through unrelated programs or other accounts.
- The program remains upgradeable by its deployment authority. Review upgrade governance, oracle key custody, policy recovery and account migration before mainnet.
- The policy account layout and instruction signatures changed on this branch. Existing deployed v1 accounts and clients are not compatible without migration and regenerated IDL/client code.

## Build and test

After checking out this branch, regenerate the Anchor IDL and TypeScript types before running tests:

```bash
anchor build
anchor test
```

The integration tests cover vault setup, rejected and successful transfers, per-transfer cap, destination allowlisting, untrusted oracle, daily budget and proposal replay. Tests must be run against a local validator before treating this branch as verified.

## Architecture

```
Agent + configured Oracle co-sign
              |
              v
      guarded_transfer
              |
   agent / oracle / policy checks
   risk / action / amount / mint
   destination / daily budget
              |
        +-----+------+
        |            |
     Reject        Approve
        |            |
 DecisionRecord   Token CPI
        |            |
        +-----+------+
              |
       DecisionAttested
```

## Repository

- `programs/liquidity_shield_solana/`: Anchor program.
- `tests/`: integration tests.
- `scripts/`: verification utilities, which still need updating for the v2 decision hash and record fields.