# Liquidity Shield — Integration Guide

**One feature:** Protect an AI agent's transaction before money moves.

Your AI agent proposes a transfer. Liquidity Shield checks it on-chain against the owner's rules.
Pass -> executes. Fail -> rejected. Either way, a real `DecisionRecordV3` is written on Solana
and the agent's reasoning is anchored in Memo transactions.

**Core invariant:** the agent's proposal alone can never authorize a transfer.
The vault token account is owned by a `vault_authority` PDA; the program requires a keeper
signature + Ed25519 risk-attestor signature + policy checks.

## Endpoint
POST https://liquidity-shield-demo.vercel.app/api/agent/propose
Content-Type: application/json

## Request body
{
  "externalDecision": {
    "provider": "my-ai-agent",
    "model": "gpt-4o",
    "risk_score": 12,
    "amount": 10,
    "destination": "<allowlisted destination token account>",
    "observation": "Agent read live vault balance and policy caps.",
    "reasoning_steps": ["Read caps", "10 <= 20", "Destination allowlisted"],
    "intent_summary": "rebalance"
  }
}

Required inside `externalDecision`:
- risk_score (int 0..100), amount (positive int base units)
- destination (allowlisted token account pubkey)
- reasoning_steps (array of strings), observation (string)
- optional: provider, model

Optional for custom Devnet sandbox policies only:
- policy (Policy PDA), keeperSecret, oracleSecret (ephemeral browser keys)
- NEVER send keeper/oracle secrets for production.

## Response
HTTP 200 means evaluated (both EXECUTED and REJECTED):
- outcome: "EXECUTED" | "REJECTED"
- txSignature, explorer, decisionRecord, recordExplorer
- proposalHashHex, agent.traceHashHex, agent.traceTxs
Check result.outcome, not just res.ok. HTTP 4xx/5xx = request failed, no record written.

## 3 ways to connect

### A. Hosted Demo Policy (fastest test, no keys)
Send only externalDecision. Demo allowlisted destination:
5Goyg1D7uhGuvZUXBWnYm4zVaoV7XAkGvoS1XG6y48Ky

### B. Own Devnet Test Policy (browser sandbox)
1. Open https://liquidity-shield-demo.vercel.app
2. Click "Create a test policy on Devnet"
3. Click "Download My Tenant Keys JSON (Devnet)"
4. Send externalDecision + policy + keeperSecret + oracleSecret
(Ephemeral Devnet-only sandbox keys; never use with real funds.)

### C. Production / Self-Hosted
1. Create own policy + vault with authority wallet; fund PDA source token account.
2. Relayer env vars: SOLANA_RPC, NEXT_PUBLIC_PROGRAM_ID, NEXT_PUBLIC_POLICY_PDA,
   KEEPER_KEYPAIR_JSON, RISK_ORACLE_KEYPAIR_JSON (server-only).
3. Agent sends only externalDecision (no secrets).

## Verify a decision from chain
GET https://liquidity-shield-demo.vercel.app/api/trace?proposalHash=<hash>&txs=<sig1>,<sig2>
Returns verifiedOnHash: true, recomputed traceHashHex, and reconstructed trace JSON.

## Security model
- PDA vault isolation: token account owner is vault_authority PDA, not the agent.
- Keeper signature must match keeperConfig.keeper.
- Ed25519 risk attestor checked via instructions sysvar before guardedTransferV3.
- On-chain rules: risk_score <= maxRiskScore, amount <= maxTransferAmount,
  spent+amount <= maxWindowAmount, destination allowlisted.
- DecisionRecordV3 written for both Executed and Rejected.
- Memo trace compressed & SHA-256 bound to proposal/record.
