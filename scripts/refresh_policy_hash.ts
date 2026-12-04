import * as anchor from "@coral-xyz/anchor";
import { Idl, Program } from "@coral-xyz/anchor";

const idl = require("../target/idl/liquidity_shield_solana.json");

const DEFAULT_POLICY_PDA = "13MXV8HGqqWun5Mb7k84ew6c2mCPGFkGBDPSVeeJ5ujk";

function hex(value: Uint8Array): string {
  return Buffer.from(value).toString("hex");
}

async function main() {
  const policyAddress = new anchor.web3.PublicKey(
    process.env.POLICY_PDA ?? DEFAULT_POLICY_PDA,
  );

  const provider = anchor.AnchorProvider.env();
  const program = new Program(idl as Idl, provider) as any;

  const before = await program.account.policy.fetch(policyAddress);

  if (!before.authority.equals(provider.wallet.publicKey)) {
    throw new Error(
      `Connected wallet is not the policy authority. ` +
        `Expected ${before.authority.toBase58()}, got ${provider.wallet.publicKey.toBase58()}.`,
    );
  }

  console.log("POLICY HASH REFRESH PREFLIGHT");
  console.log("Program:", program.programId.toBase58());
  console.log("Policy:", policyAddress.toBase58());
  console.log("Authority:", before.authority.toBase58());
  console.log("Current version:", before.version.toString());
  console.log("Risk limit:", before.maxRiskScore.toString());
  console.log("Allowed actions:", before.allowedActions);
  console.log("Old policy hash:", hex(before.policyHash));

  /*
   * Preserve all policy rules. The program will only:
   * - increment policy.version using checked arithmetic;
   * - recompute policy.policy_hash with the hardened canonical formula.
   */
  const signature = await program.methods
    .updatePolicy(before.maxRiskScore, before.allowedActions)
    .accounts({
      authority: provider.wallet.publicKey,
      policy: policyAddress,
    })
    .rpc();

  const after = await program.account.policy.fetch(policyAddress);

  const expectedVersion = before.version.add(new anchor.BN(1));

  if (!after.version.eq(expectedVersion)) {
    throw new Error("Policy version did not increment exactly once.");
  }

  if (!after.maxRiskScore.eq(before.maxRiskScore)) {
    throw new Error("Risk limit changed unexpectedly.");
  }

  if (after.allowedActions !== before.allowedActions) {
    throw new Error("Allowed-actions mask changed unexpectedly.");
  }

  console.log("\n✅ POLICY HASH REFRESHED");
  console.log(
    "Transaction:",
    `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
  );
  console.log("New version:", after.version.toString());
  console.log("Risk limit unchanged:", after.maxRiskScore.toString());
  console.log("Allowed actions unchanged:", after.allowedActions);
  console.log("New policy hash:", hex(after.policyHash));
}

main().catch((error) => {
  console.error("\n❌ POLICY REFRESH FAILED:", error.message ?? error);
  process.exit(1);
});
