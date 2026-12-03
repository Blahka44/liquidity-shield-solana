import * as anchor from "@coral-xyz/anchor";
import { Idl, Program } from "@coral-xyz/anchor";
import { Buffer } from "buffer";
import { createHash } from "crypto";

const idl = require("../target/idl/liquidity_shield_solana.json");

// The currently public devnet Policy PDA. A third-party verifier may instead
// provide POLICY_PDA as an environment variable for another policy.
const DEFAULT_POLICY_PDA = "13MXV8HGqqWun5Mb7k84ew6c2mCPGFkGBDPSVeeJ5ujk";

function sha256(input: Buffer): Buffer {
  return createHash("sha256").update(input).digest();
}

function requireProposalHash(value: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(
      "proposalHash must be exactly 64 hexadecimal characters (32 bytes).",
    );
  }

  return Buffer.from(value, "hex");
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
   * 1. Recompute SHA-256 from independently supplied off-chain input.
   * 2. Confirm it equals the supplied proposal hash.
   * 3. Derive the deterministic DecisionRecord PDA locally.
   * 4. Fetch the public Solana account directly.
   * 5. Compare the local hash with rawInputHash stored on-chain.
   *
   * No Liquidity Shield server is contacted and this script submits no
   * transaction. Any protocol can repeat these steps using a Solana RPC node.
   */
  const localRawInputHash = sha256(
    Buffer.from(offChainInputString, "utf8"),
  );

  const proposalMatchesInput = proposalHash.equals(localRawInputHash);

  const [decisionRecord] = anchor.web3.PublicKey.findProgramAddressSync(
    [
      Buffer.from("decision"),
      policyAddress.toBuffer(),
      proposalHash,
    ],
    program.programId,
  );

  const onChainRecord = await program.account.decisionRecord.fetch(
    decisionRecord,
  );

  const onChainRawInputHash = Buffer.from(onChainRecord.rawInputHash);
  const onChainProposalHash = Buffer.from(onChainRecord.proposalId);

  const rawInputMatches = localRawInputHash.equals(onChainRawInputHash);
  const proposalMatchesRecord = proposalHash.equals(onChainProposalHash);
  const policyMatches = onChainRecord.policy.equals(policyAddress);

  console.log("\nLIQUIDITY SHIELD ATTESTATION VERIFICATION");
  console.log("Program:", program.programId.toBase58());
  console.log("Policy PDA:", policyAddress.toBase58());
  console.log("DecisionRecord PDA:", decisionRecord.toBase58());
  console.log("Agent:", onChainRecord.agentId.toBase58());
  console.log("Outcome:", Object.keys(onChainRecord.outcome)[0]);
  console.log("Risk score:", onChainRecord.riskScore.toString(10));
  console.log("Action:", Object.keys(onChainRecord.action)[0]);
  console.log("Timestamp:", onChainRecord.timestamp.toString(10));

  console.log("\nHASHES");
  console.log("Supplied proposal hash:", proposalHash.toString("hex"));
  console.log("Computed input hash:", localRawInputHash.toString("hex"));
  console.log(
    "On-chain raw-input hash:",
    onChainRawInputHash.toString("hex"),
  );

  console.log("\nCHECKS");
  console.log(`Proposal hash equals input hash: ${proposalMatchesInput}`);
  console.log(`Proposal hash equals record value: ${proposalMatchesRecord}`);
  console.log(`Policy PDA matches record: ${policyMatches}`);
  console.log(`Off-chain input matches record: ${rawInputMatches}`);

  if (
    !proposalMatchesInput ||
    !proposalMatchesRecord ||
    !policyMatches ||
    !rawInputMatches
  ) {
    console.log("\n❌ FAILED: Hash mismatch.");
    process.exit(1);
  }

  console.log(
    "\n✅ ATTESTATION VERIFIED: The AI acted exactly as recorded.",
  );
}

main().catch((error) => {
  console.error("\n❌ FAILED:", error.message ?? error);
  process.exit(1);
});
