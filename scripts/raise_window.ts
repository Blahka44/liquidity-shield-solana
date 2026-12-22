import * as anchor from "@coral-xyz/anchor";
import { BN } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import * as fs from "fs";

const idl = require("../target/idl/liquidity_shield_solana.json");

async function main() {
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const wallet = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(process.env.HOME + "/.config/solana/id.json", "utf8")))
  );
  const oracle = Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(fs.readFileSync(process.env.HOME + "/.config/solana/liquidity-shield-risk-oracle.json", "utf8"))
    )
  );

  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(wallet), {
    commitment: "confirmed",
  });
  anchor.setProvider(provider);

  const program = new anchor.Program(idl as any, provider) as any;

  const [policy] = PublicKey.findProgramAddressSync(
    [Buffer.from("policy"), wallet.publicKey.toBuffer()],
    program.programId
  );
  const [riskConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from("risk_config"), policy.toBuffer()],
    program.programId
  );

  // maxTransferAmount = 20, maxWindowAmount = 100, windowSeconds = 3600
  const tx = await program.methods
    .configureRiskControls(oracle.publicKey, new BN(20), new BN(100), new BN(3600))
    .accounts({
      authority: wallet.publicKey,
      policy,
      riskConfig,
      systemProgram: anchor.web3.SystemProgram.programId,
    })
    .rpc();

  console.log("Updated maxWindowAmount=100 tx:", tx);
  console.log("Explorer:", `https://explorer.solana.com/tx/${tx}?cluster=devnet`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
