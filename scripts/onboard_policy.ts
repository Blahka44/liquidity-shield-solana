import * as anchor from "@coral-xyz/anchor";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createMint,
  mintTo,
  getAccount,
  getOrCreateAssociatedTokenAccount,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction,
} from "@solana/spl-token";
import { readFileSync, writeFileSync, existsSync } from "fs";

const idl = require("../target/idl/liquidity_shield_solana.json");
const PROGRAM_ID = new PublicKey("7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH");

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return fallback;
}

function loadKeypair(path: string): Keypair {
  const p = path.replace("~", process.env.HOME || "");
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(p, "utf8")))
  );
}

function loadOrCreateOracle(path: string): Keypair {
  const p = path.replace("~", process.env.HOME || "");
  if (existsSync(p)) return loadKeypair(p);
  const kp = Keypair.generate();
  writeFileSync(p, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  console.log("Generated new risk oracle keypair at:", p);
  return kp;
}

async function main() {
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const authorityPath = arg("authority", `${process.env.HOME}/.config/solana/id.json`)!;
  const authority = loadKeypair(authorityPath);

  const oraclePath = arg(
    "oracle",
    `${process.env.HOME}/.config/solana/liquidity-shield-oracle-${authority.publicKey.toBase58().slice(0, 6)}.json`
  )!;
  const oracle = loadOrCreateOracle(oraclePath);

  const maxRisk = Number(arg("max-risk", "50"));
  const allowedActions = Number(arg("allowed-actions", "65535"));
  const maxTransfer = Number(arg("max-transfer", "20"));
  const maxWindow = Number(arg("max-window", "100"));
  const windowSeconds = Number(arg("window-seconds", "3600"));
  const keeper = arg("keeper") ? new PublicKey(arg("keeper")!) : authority.publicKey;

  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(authority), {
    commitment: "confirmed",
  });
  anchor.setProvider(provider);
  const program = new Program(idl as Idl, provider) as any;

  const [policy] = PublicKey.findProgramAddressSync(
    [Buffer.from("policy"), authority.publicKey.toBuffer()],
    PROGRAM_ID
  );
  const [keeperConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from("keeper"), policy.toBuffer()],
    PROGRAM_ID
  );
  const [vault] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), policy.toBuffer()],
    PROGRAM_ID
  );
  const [vaultAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault_authority"), vault.toBuffer()],
    PROGRAM_ID
  );
  const [riskConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from("risk_config"), policy.toBuffer()],
    PROGRAM_ID
  );

  const existingPolicy = await connection.getAccountInfo(policy);
  if (existingPolicy) {
    console.log("Policy already exists for this authority:", policy.toBase58());
    console.log("Skipping create_policy. Continuing to ensure vault/risk/recipient configs...");
  } else {
    const tx = await program.methods
      .createPolicy(new BN(maxRisk), allowedActions, keeper)
      .accounts({
        authority: authority.publicKey,
        policy,
        keeperConfig,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    console.log("create_policy tx:", tx);
  }

  // Mint: use provided --mint or create a fresh test SPL mint (6 decimals)
  let mint: PublicKey;
  let createdMint = false;
  const mintArg = arg("mint");
  if (mintArg) {
    mint = new PublicKey(mintArg);
  } else {
    mint = await createMint(connection, authority, authority.publicKey, null, 6);
    createdMint = true;
    console.log("Created test mint (6 decimals):", mint.toBase58());
  }

  // Source token account owned by vault_authority PDA
  const sourceAta = getAssociatedTokenAddressSync(mint, vaultAuthority, true);
  const sourceInfo = await connection.getAccountInfo(sourceAta);
  if (!sourceInfo) {
    const ix = createAssociatedTokenAccountInstruction(
      authority.publicKey,
      sourceAta,
      vaultAuthority,
      mint,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID
    );
    const tx = new Transaction().add(ix);
    tx.feePayer = authority.publicKey;
    tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
    const sig = await sendAndConfirmTransaction(connection, tx, [authority], {
      commitment: "confirmed",
    });
    console.log("Created vault source token account:", sourceAta.toBase58(), "tx:", sig);
  } else {
    console.log("Vault source token account exists:", sourceAta.toBase58());
  }

  // Destination ATA owned by authority (default allowlisted recipient)
  const destAtaAcc = await getOrCreateAssociatedTokenAccount(
    connection,
    authority,
    mint,
    authority.publicKey
  );
  const destination = destAtaAcc.address;
  console.log("Allowlisted destination token account:", destination.toBase58());

  // If we created the mint, mint 1000 tokens directly into the vault source account
  if (createdMint) {
    const decimals = 6;
    const amount = BigInt(1000) * BigInt(10) ** BigInt(decimals);
    const sig = await mintTo(connection, authority, mint, sourceAta, authority, amount);
    console.log("Minted 1000 tokens into vault source account, tx:", sig);
  } else {
    const acc = await getAccount(connection, sourceAta).catch(() => null);
    console.log(
      "Vault source balance:",
      acc ? acc.amount.toString() : "0 (fund it with tokens before testing EXECUTED)"
    );
  }

  // create_vault (if not already)
  const existingVault = await connection.getAccountInfo(vault);
  if (!existingVault) {
    const tx = await program.methods
      .createVault()
      .accounts({
        authority: authority.publicKey,
        policy,
        vault,
        vaultAuthority,
        sourceTokenAccount: sourceAta,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    console.log("create_vault tx:", tx);
  } else {
    console.log("Vault already exists:", vault.toBase58());
  }

  // configure_risk_controls
  const txRisk = await program.methods
    .configureRiskControls(oracle.publicKey, new BN(maxTransfer), new BN(maxWindow), new BN(windowSeconds))
    .accounts({
      authority: authority.publicKey,
      policy,
      riskConfig,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  console.log("configure_risk_controls tx:", txRisk);

  // set_recipient (allow destination ATA)
  const [recipientConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from("recipient"), policy.toBuffer(), destination.toBuffer()],
    PROGRAM_ID
  );
  const txRecipient = await program.methods
    .setRecipient(destination, true)
    .accounts({
      authority: authority.publicKey,
      policy,
      recipientConfig,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  console.log("set_recipient tx:", txRecipient);

  console.log("\n=== ONBOARDED ===");
  console.log("Authority:", authority.publicKey.toBase58());
  console.log("Policy PDA:", policy.toBase58());
  console.log("Keeper PDA:", keeperConfig.toBase58());
  console.log("Keeper pubkey:", keeper.toBase58());
  console.log("Vault PDA:", vault.toBase58());
  console.log("Vault authority PDA:", vaultAuthority.toBase58());
  console.log("Source token account:", sourceAta.toBase58());
  console.log("Mint:", mint.toBase58());
  console.log("Destination token account:", destination.toBase58());
  console.log("Risk config PDA:", riskConfig.toBase58());
  console.log("Risk oracle pubkey:", oracle.publicKey.toBase58());
  console.log("Risk oracle keypair path:", oraclePath);
  console.log("\nTest a guarded transfer:");
  console.log(
    `npx ts-node scripts/propose_cli.ts --policy ${policy.toBase58()} --destination ${destination.toBase58()} --keeper ${authorityPath} --oracle ${oraclePath} --amount 10 --risk 12 --intent "first guard test"`
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});