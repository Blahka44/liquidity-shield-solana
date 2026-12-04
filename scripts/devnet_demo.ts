import * as anchor from "@coral-xyz/anchor";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import {
  createMint,
  getAccount,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Buffer } from "buffer";
import { createHash, randomBytes } from "crypto";

const idl = require("../target/idl/liquidity_shield_solana.json");

const PROGRAM_ID = new anchor.web3.PublicKey(
  "7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH",
);

const ACTION_HASH_DOMAIN = Buffer.from("LIQUIDITY_SHIELD_ACTION_V1");

function sha256(...parts: Buffer[]): Buffer {
  const hash = createHash("sha256");

  for (const part of parts) {
    hash.update(part);
  }

  return hash.digest();
}

function moveActionHash(rawInputJson: string): Buffer {
  return sha256(
    ACTION_HASH_DOMAIN,
    Buffer.from(rawInputJson, "utf8"),
    Buffer.from([1]), // ActionType::Move
  );
}

function explorer(address: anchor.web3.PublicKey | string): string {
  return `https://explorer.solana.com/address/${address.toString()}?cluster=devnet`;
}

function txExplorer(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

async function main() {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = new Program(idl as Idl, provider) as any;
  const payer = (provider.wallet as any).payer as anchor.web3.Keypair;
  const { connection } = provider;

  if (!program.programId.equals(PROGRAM_ID)) {
    throw new Error("The IDL does not match the intended devnet program.");
  }

  const [policy] = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("policy"), provider.wallet.publicKey.toBuffer()],
    program.programId,
  );

  const [keeperConfig] = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("keeper"), policy.toBuffer()],
    program.programId,
  );

  const [vault] = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), policy.toBuffer()],
    program.programId,
  );

  const [vaultAuthority] = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("vault_authority"), vault.toBuffer()],
    program.programId,
  );

  console.log("Program:", explorer(program.programId));
  console.log("Policy PDA:", explorer(policy));
  console.log("KeeperConfig PDA:", explorer(keeperConfig));
  console.log("Vault PDA:", explorer(vault));

  const policyExists = await connection.getAccountInfo(policy);

  if (policyExists === null) {
    const signature = await program.methods
      .createPolicy(
        new BN(50),
        0xffff,
        provider.wallet.publicKey,
      )
      .accounts({
        authority: provider.wallet.publicKey,
        policy,
        keeperConfig,
        systemProgram: anchor.web3.SystemProgram.programId,
      })
      .rpc();

    console.log("Created policy:", txExplorer(signature));
  } else {
    // Supports the pre-hardening devnet policy by creating its KeeperConfig.
    const signature = await program.methods
      .setKeeper(provider.wallet.publicKey)
      .accounts({
        authority: provider.wallet.publicKey,
        policy,
        keeperConfig,
        systemProgram: anchor.web3.SystemProgram.programId,
      })
      .rpc();

    console.log("Configured keeper:", txExplorer(signature));
  }

  const vaultExists = await connection.getAccountInfo(vault);
  let sourceTokenAccount: anchor.web3.PublicKey;
  let mint: anchor.web3.PublicKey;

  if (vaultExists === null) {
    mint = await createMint(
      connection,
      payer,
      provider.wallet.publicKey,
      null,
      6,
    );

    sourceTokenAccount = (
      await getOrCreateAssociatedTokenAccount(
        connection,
        payer,
        mint,
        vaultAuthority,
        true,
      )
    ).address;

    await mintTo(
      connection,
      payer,
      mint,
      sourceTokenAccount,
      payer,
      100n,
    );

    const signature = await program.methods
      .createVault()
      .accounts({
        authority: provider.wallet.publicKey,
        policy,
        vault,
        vaultAuthority,
        sourceTokenAccount,
        systemProgram: anchor.web3.SystemProgram.programId,
      })
      .rpc();

    console.log("Created mint:", explorer(mint));
    console.log("Created vault:", txExplorer(signature));
  } else {
    const vaultState = await program.account.vault.fetch(vault);
    sourceTokenAccount = vaultState.sourceTokenAccount;
    mint = (await getAccount(connection, sourceTokenAccount)).mint;

    // Adds fresh demonstration liquidity on a rerun.
    await mintTo(
      connection,
      payer,
      mint,
      sourceTokenAccount,
      payer,
      100n,
    );
  }

  const destinationTokenAccount = (
    await getOrCreateAssociatedTokenAccount(
      connection,
      payer,
      mint,
      provider.wallet.publicKey,
    )
  ).address;

  // Each raw JSON string includes a nonce. Therefore each proposal hash and
  // DecisionRecord PDA is unique, while an exact replay remains impossible.
  const rejectedRawInput = JSON.stringify({
    demo: "liquidity-shield-devnet-hardening",
    nonce: randomBytes(16).toString("hex"),
    intent: "blocked move",
    amount: 10,
    riskScore: 51,
  });

  const rejectedProposalHash = sha256(
    Buffer.from(rejectedRawInput, "utf8"),
  );

  const [rejectedRecord] = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("decision"), policy.toBuffer(), rejectedProposalHash],
    program.programId,
  );

  const rejectedSignature = await program.methods
    .guardedTransfer(
      [...rejectedProposalHash],
      new BN(51),
      { move: {} },
      rejectedRawInput,
      [...moveActionHash(rejectedRawInput)],
      new BN(10),
    )
    .accounts({
      agent: provider.wallet.publicKey,
      keeper: provider.wallet.publicKey,
      policy,
      keeperConfig,
      vault,
      vaultAuthority,
      sourceTokenAccount,
      destinationTokenAccount,
      decisionRecordV2: rejectedRecord,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: anchor.web3.SystemProgram.programId,
    })
    .rpc();

  const executedRawInput = JSON.stringify({
    demo: "liquidity-shield-devnet-hardening",
    nonce: randomBytes(16).toString("hex"),
    intent: "approved move",
    amount: 10,
    riskScore: 25,
  });

  const executedProposalHash = sha256(
    Buffer.from(executedRawInput, "utf8"),
  );

  const [executedRecord] = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("decision"), policy.toBuffer(), executedProposalHash],
    program.programId,
  );

  const executedSignature = await program.methods
    .guardedTransfer(
      [...executedProposalHash],
      new BN(25),
      { move: {} },
      executedRawInput,
      [...moveActionHash(executedRawInput)],
      new BN(10),
    )
    .accounts({
      agent: provider.wallet.publicKey,
      keeper: provider.wallet.publicKey,
      policy,
      keeperConfig,
      vault,
      vaultAuthority,
      sourceTokenAccount,
      destinationTokenAccount,
      decisionRecordV2: executedRecord,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: anchor.web3.SystemProgram.programId,
    })
    .rpc();

  const source = await getAccount(connection, sourceTokenAccount);
  const destination = await getAccount(connection, destinationTokenAccount);

  console.log("\nHARDENED DEVNET ATTESTATIONS");
  console.log("REJECTED record:", explorer(rejectedRecord));
  console.log("REJECTED transaction:", txExplorer(rejectedSignature));
  console.log("REJECTED proposal hash:", rejectedProposalHash.toString("hex"));
  console.log("REJECTED raw input:", rejectedRawInput);

  console.log("\nEXECUTED record:", explorer(executedRecord));
  console.log("EXECUTED transaction:", txExplorer(executedSignature));
  console.log("EXECUTED proposal hash:", executedProposalHash.toString("hex"));
  console.log("EXECUTED raw input:", executedRawInput);

  console.log("\nTOKEN BALANCES");
  console.log("Vault source:", source.amount.toString());
  console.log("Destination:", destination.amount.toString());
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
