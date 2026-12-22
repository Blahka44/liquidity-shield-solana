import * as anchor from "@coral-xyz/anchor";
import { Program, Idl } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, getAccount } from "@solana/spl-token";
import * as fs from "fs";

const idl = require("../target/idl/liquidity_shield_solana.json");
const PROGRAM = new PublicKey("7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH");

async function main() {
  const conn = new Connection("https://api.devnet.solana.com", "confirmed");
  const wallet = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(process.env.HOME + "/.config/solana/id.json", "utf8")))
  );
  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(wallet), { commitment: "confirmed" });
  anchor.setProvider(provider);
  const program = new Program(idl as Idl, provider) as any;

  const [policy] = PublicKey.findProgramAddressSync([Buffer.from("policy"), wallet.publicKey.toBuffer()], PROGRAM);
  const [keeperConfig] = PublicKey.findProgramAddressSync([Buffer.from("keeper"), policy.toBuffer()], PROGRAM);
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), policy.toBuffer()], PROGRAM);
  const [vaultAuthority] = PublicKey.findProgramAddressSync([Buffer.from("vault_authority"), vault.toBuffer()], PROGRAM);
  const [riskConfig] = PublicKey.findProgramAddressSync([Buffer.from("risk_config"), policy.toBuffer()], PROGRAM);
  const [spendWindow] = PublicKey.findProgramAddressSync([Buffer.from("spend_window"), policy.toBuffer()], PROGRAM);

  const policyAcc = await program.account.policy.fetch(policy);
  const keeperAcc = await program.account.keeperConfig.fetch(keeperConfig).catch(() => null);
  const vaultAcc = await program.account.vault.fetch(vault);
  const riskAcc = await program.account.riskConfig.fetch(riskConfig);
  const spendAcc = await program.account.spendWindow.fetch(spendWindow).catch(() => null);

  const source = vaultAcc.sourceTokenAccount as PublicKey;
  const sourceAcc = await getAccount(conn, source);
  const mint = sourceAcc.mint;
  const destination = getAssociatedTokenAddressSync(mint, wallet.publicKey);
  const destAcc = await getAccount(conn, destination).catch(() => null);

  const [recipientConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from("recipient"), policy.toBuffer(), destination.toBuffer()],
    PROGRAM
  );
  const recipientAcc = await program.account.recipientConfig.fetch(recipientConfig).catch(() => null);

  console.log(JSON.stringify({
    wallet: wallet.publicKey.toBase58(),
    policy: policy.toBase58(),
    policyAcc,
    keeperConfig: keeperConfig.toBase58(),
    keeperAcc,
    vault: vault.toBase58(),
    vaultAcc,
    vaultAuthority: vaultAuthority.toBase58(),
    sourceTokenAccount: source.toBase58(),
    sourceAmount: sourceAcc.amount.toString(),
    mint: mint.toBase58(),
    destination: destination.toBase58(),
    destAmount: destAcc ? destAcc.amount.toString() : null,
    recipientConfig: recipientConfig.toBase58(),
    recipientAcc,
    riskConfig: riskConfig.toBase58(),
    riskAcc,
    spendWindow: spendWindow.toBase58(),
    spendAcc,
  }, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
