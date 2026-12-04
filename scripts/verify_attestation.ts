import * as anchor from "@coral-xyz/anchor";
import { Idl, Program } from "@coral-xyz/anchor";
import { Buffer } from "buffer";
import { createHash } from "crypto";

const idl = require("../target/idl/liquidity_shield_solana.json");

const DEFAULT_POLICY_PDA = "13MXV8HGqqWun5Mb7k84ew6c2mCPGFkGBDPSVeeJ5ujk";

const POLICY_HASH_DOMAIN = Buffer.from("LIQUIDITY_SHIELD_POLICY_V1", "utf8");
const ACTION_HASH_DOMAIN = Buffer.from("LIQUIDITY_SHIELD_ACTION_V1", "utf8");
const DECISION_HASH_DOMAIN_V2 = Buffer.from(
  "LIQUIDITY_SHIELD_DECISION_V2",
  "utf8",
);

function sha256(...parts: Buffer[]): Buffer {
  const hasher = createHash("sha256");

  for (const part of parts) {
    hasher.update(part);
  }

  return hasher.digest();
}

function toLittleEndian(value: unknown, bytes: number): Buffer {
  let remaining = BigInt(String(value));
  const output = Buffer.alloc(bytes);

  for (let index = 0; index < bytes; index += 1) {
    output[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }

  if (remaining !== 0n) {
    throw new Error(`Value does not fit in ${bytes} bytes.`);
  }

  return output;
}

function requireProposalHash(value: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(
      "proposalHash must be exactly 64 hexadecimal characters (32 bytes).",
    );
  }

  return Buffer.from(value, "hex");
}

function actionTag(actionName: string): number {
  const tags: Record<string, number> = {
    pause: 0,
    move: 1,
    rebalance: 2,
    hold: 3,
  };

  const tag = tags[actionName];

  if (tag === undefined) {
    throw new Error(`Unsupported on-chain action: ${actionName}`);
  }

  return tag;
}

function hashPolicy(policy: any): Buffer {
  return sha256(
    POLICY_HASH_DOMAIN,
    policy.authority.toBuffer(),
    toLittleEndian(policy.version, 8),
    toLittleEndian(policy.maxRiskScore, 8),
    toLittleEndian(policy.allowedActions, 2),
  );
}

function hashDecisionV2(
  rawInput: string,
  record: any,
  action: number,
): Buffer {
  return sha256(
    DECISION_HASH_DOMAIN_V2,
    Buffer.from(rawInput, "utf8"),
    Buffer.from(record.policyHash),
    toLittleEndian(record.policyVersion, 8),
    Buffer.from([action]),
    toLittleEndian(record.riskScore, 8),
    toLittleEndian(record.amount, 8),
    record.vault.toBuffer(),
    record.sourceTokenAccount.toBuffer(),
    record.destinationTokenAccount.toBuffer(),
    record.mint.toBuffer(),
  );
}

async function main() {
  const [proposalHashHex, offChainInputString] = process.argv.slice(2);

  if (!proposalHashHex || offChainInputString === undefined) {
    throw new Error(
      [
        "Usage:",
        "npx ts-node scripts/verify_attestation.ts",
        "<proposal-hash-hex>",
        "'<exact-off-chain-input-string>'",
      ].join(" "),
    );
  }

  const proposalHash = requireProposalHash(proposalHashHex);
  const policyAddress = new anchor.web3.PublicKey(
    process.env.POLICY_PDA ?? DEFAULT_POLICY_PDA,
  );

  const provider = anchor.AnchorProvider.env();
  const program = new Program(idl as Idl, provider) as any;

  /*
   * Trustless verification:
   *
   * 1. Recompute SHA-256 of the exact supplied raw input.
   * 2. Derive the DecisionRecord PDA locally from policy + proposal hash.
   * 3. Fetch Policy and DecisionRecord directly from Solana RPC.
   * 4. Recompute the action commitment and the transfer-bound decision
   *    commitment, including amount, vault, source, destination, and mint.
   * 5. Compare every reproducible value to the immutable account data.
   *
   * This script sends no transaction and contacts no Liquidity Shield server.
   */
  const localRawInputHash = sha256(
    Buffer.from(offChainInputString, "utf8"),
  );

  const [decisionRecord, canonicalBump] =
    anchor.web3.PublicKey.findProgramAddressSync(
      [
        Buffer.from("decision"),
        policyAddress.toBuffer(),
        proposalHash,
      ],
      program.programId,
    );

  const [onChainRecord, onChainPolicy] = await Promise.all([
    program.account.decisionRecordV2.fetch(decisionRecord),
    program.account.policy.fetch(policyAddress),
  ]);

  const actionName = Object.keys(onChainRecord.action)[0];
  const tag = actionTag(actionName);

  const onChainRawInputHash = Buffer.from(onChainRecord.rawInputHash);
  const onChainProposalHash = Buffer.from(onChainRecord.proposalId);
  const onChainPolicyHash = Buffer.from(onChainRecord.policyHash);
  const onChainDecisionHash = Buffer.from(onChainRecord.decisionHash);

  // Matches the program's hash_action(raw_input_json, action).
  const computedActionHash = sha256(
    ACTION_HASH_DOMAIN,
    Buffer.from(offChainInputString, "utf8"),
    Buffer.from([tag]),
  );

  const computedDecisionHash = hashDecisionV2(
    offChainInputString,
    onChainRecord,
    tag,
  );

  // Informational: current policy state can legitimately differ after updates.
  const computedCurrentPolicyHash = hashPolicy(onChainPolicy);

  const proposalMatchesInput = proposalHash.equals(localRawInputHash);
  const proposalMatchesRecord = proposalHash.equals(onChainProposalHash);
  const rawInputMatches = localRawInputHash.equals(onChainRawInputHash);
  const policyMatches = onChainRecord.policy.equals(policyAddress);
  const bumpMatches = Number(onChainRecord.bump) === canonicalBump;
  const decisionHashMatches = computedDecisionHash.equals(onChainDecisionHash);
  const currentPolicyHashMatches = computedCurrentPolicyHash.equals(
    onChainPolicyHash,
  );

  console.log("\nLIQUIDITY SHIELD FULL ATTESTATION VERIFICATION");
  console.log("Program:", program.programId.toBase58());
  console.log("Policy PDA:", policyAddress.toBase58());
  console.log("DecisionRecord PDA:", decisionRecord.toBase58());
  console.log("Agent:", onChainRecord.agentId.toBase58());
  console.log("Outcome:", Object.keys(onChainRecord.outcome)[0]);
  console.log("Risk score:", onChainRecord.riskScore.toString(10));
  console.log("Action:", actionName);
  console.log("Action tag:", tag);
  console.log("Policy version:", onChainRecord.policyVersion.toString(10));
  console.log("Vault:", onChainRecord.vault.toBase58());
  console.log("Source token account:", onChainRecord.sourceTokenAccount.toBase58());
  console.log(
    "Destination token account:",
    onChainRecord.destinationTokenAccount.toBase58(),
  );
  console.log("Mint:", onChainRecord.mint.toBase58());
  console.log("Amount:", onChainRecord.amount.toString(10));
  console.log("Timestamp:", onChainRecord.timestamp.toString(10));

  console.log("\nHASHES");
  console.log("Supplied proposal hash:", proposalHash.toString("hex"));
  console.log("Computed raw-input hash:", localRawInputHash.toString("hex"));
  console.log("On-chain raw-input hash:", onChainRawInputHash.toString("hex"));
  console.log("Computed action hash:", computedActionHash.toString("hex"));
  console.log("On-chain policy hash:", onChainPolicyHash.toString("hex"));
  console.log(
    "Computed current policy hash:",
    computedCurrentPolicyHash.toString("hex"),
  );
  console.log("Computed decision hash:", computedDecisionHash.toString("hex"));
  console.log("On-chain decision hash:", onChainDecisionHash.toString("hex"));

  console.log("\nCHECKS");
  console.log(`Proposal hash equals input hash: ${proposalMatchesInput}`);
  console.log(`Proposal hash equals record value: ${proposalMatchesRecord}`);
  console.log(`Raw input matches record: ${rawInputMatches}`);
  console.log(`Policy PDA matches record: ${policyMatches}`);
  console.log(`Canonical PDA bump matches: ${bumpMatches}`);
  console.log(`Decision hash matches: ${decisionHashMatches}`);
  console.log(
    `Current policy hash matches record: ${currentPolicyHashMatches}`,
  );

  const coreVerificationPassed =
    proposalMatchesInput &&
    proposalMatchesRecord &&
    rawInputMatches &&
    policyMatches &&
    bumpMatches &&
    decisionHashMatches;

  if (!coreVerificationPassed) {
    console.log("\n❌ FAILED: Attestation commitment mismatch.");
    process.exit(1);
  }

  console.log(
    "\n✅ FULL ATTESTATION VERIFIED: raw input, action, policy commitment, and decision hash match the on-chain record.",
  );

  if (!currentPolicyHashMatches) {
    console.log(
      "ℹ️ Current policy hash differs from the recorded policy hash. This is expected if the policy changed after this decision or is a legacy policy awaiting refresh.",
    );
  }
}

main().catch((error) => {
  console.error("\n❌ FAILED:", error.message ?? error);
  process.exit(1);
});
