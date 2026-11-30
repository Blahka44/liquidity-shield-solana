import * as anchor from "@coral-xyz/anchor";
import { Idl, Program } from "@coral-xyz/anchor";
import { Buffer } from "buffer";
import { createHash } from "crypto";

const idl = require("../target/idl/liquidity_shield_solana.json");
const ACTION_TAGS: Record<string, number> = { pause: 0, move: 1, rebalance: 2, hold: 3 };

function sha256(...parts: Buffer[]): Buffer {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
}
function outcomeName(value: Record<string, unknown>): string {
  return Object.keys(value)[0];
}

async function main() {
  const [recordAddress, rawInputJson, actionInput, expectedPolicyAddress] = process.argv.slice(2);
  if (!recordAddress || rawInputJson === undefined || !actionInput) {
    throw new Error("Usage: npx ts-node scripts/verify_attestation.ts <record-PDA> '<exact-raw-input-json>' <pause|move|rebalance|hold> [policy-PDA]");
  }
  const action = actionInput.toLowerCase();
  const tag = ACTION_TAGS[action];
  if (tag === undefined) throw new Error(`Unknown action "${actionInput}".`);

  const provider = anchor.AnchorProvider.env();
  const program = new Program(idl as Idl, provider) as any;
  const recordKey = new anchor.web3.PublicKey(recordAddress);
  const record = await program.account.decisionRecord.fetch(recordKey);

  const rawHash = sha256(Buffer.from(rawInputJson, "utf8"));
  const actionTag = Buffer.from([tag]);
  const expectedDecisionHash = sha256(
    Buffer.from("LIQUIDITY_SHIELD_DECISION_V2", "utf8"),
    rawHash,
    Buffer.from(record.policyHash),
    Buffer.from(record.proposalId),
    Buffer.from(record.riskScore.toArrayLike(Buffer, "le", 8)),
    actionTag,
    Buffer.from(record.amount.toArrayLike(Buffer, "le", 8)),
    record.destination.toBuffer(),
    record.mint.toBuffer(),
    Buffer.from(record.policyVersion.toArrayLike(Buffer, "le", 8)),
    record.agentId.toBuffer(),
    record.riskOracle.toBuffer(),
  );

  const rawMatches = rawHash.equals(Buffer.from(record.rawInputHash));
  const actionMatches = Object.keys(record.action)[0].toLowerCase() === action;
  const policyMatches = expectedPolicyAddress === undefined ||
    record.policy.equals(new anchor.web3.PublicKey(expectedPolicyAddress));
  const decisionMatches = expectedDecisionHash.equals(Buffer.from(record.decisionHash));

  console.log("\\nLIQUIDITY SHIELD V2 ATTESTATION VERIFICATION");
  console.log("DecisionRecord:", recordKey.toBase58());
  console.log("Policy:", record.policy.toBase58());
  console.log("Agent:", record.agentId.toBase58());
  console.log("Risk oracle:", record.riskOracle.toBase58());
  console.log("Proposal ID:", Buffer.from(record.proposalId).toString("hex"));
  console.log("Risk score:", record.riskScore.toString(10));
  console.log("Action:", Object.keys(record.action)[0]);
  console.log("Amount (mint base units):", record.amount.toString(10));
  console.log("Destination:", record.destination.toBase58());
  console.log("Mint:", record.mint.toBase58());
  console.log("Policy version:", record.policyVersion.toString(10));
  console.log("Outcome:", outcomeName(record.outcome));
  console.log("Rejection reason:", outcomeName(record.rejectionReason));
  console.log("Raw input hash matches:", rawMatches);
  console.log("Action matches:", actionMatches);
  console.log("Policy matches:", policyMatches);
  console.log("Decision hash matches:", decisionMatches);

  if (!rawMatches || !actionMatches || !policyMatches || !decisionMatches) {
    throw new Error("VERIFICATION FAILED: supplied input does not reproduce the on-chain v2 attestation.");
  }
  console.log("VERIFICATION PASSED: supplied input reproduces the on-chain v2 attestation.");
}
main().catch((error) => { console.error(error); process.exit(1); });
