import { NextRequest, NextResponse } from "next/server";
import * as anchor from "@coral-xyz/anchor";
import { BN } from "@coral-xyz/anchor";
import {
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
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction,
  getOrCreateAssociatedTokenAccount,
  getAccount,
} from "@solana/spl-token";
import {
  PROGRAM_ID,
  IDL,
  getConnection,
  derivePdas,
  loadKeypair,
} from "@/lib/solana";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const RATE_LIMIT: Map<string, number[]> = new Map();
function allow(ip: string): boolean {
  const now = Date.now();
  const arr = (RATE_LIMIT.get(ip) ?? []).filter((t) => now - t < 600_000);
  if (arr.length >= 5) return false;
  arr.push(now);
  RATE_LIMIT.set(ip, arr);
  return true;
}

export async function POST(req: NextRequest) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (!allow(ip)) {
    return NextResponse.json(
      { error: "rate limit: 5 policy creations per 10 min per IP" },
      { status: 429 }
    );
  }

  try {
    const body = await req.json();

    const maxRiskScore = Number(body.maxRiskScore ?? 50);
    const allowedActions = Number(body.allowedActions ?? 65535);
    const maxTransferAmount = Number(body.maxTransferAmount ?? 20);
    const maxWindowAmount = Number(body.maxWindowAmount ?? 100);
    const windowSeconds = Number(body.windowSeconds ?? 3600);
    const mintSupply = Number(body.mintSupply ?? 1000);
    const customDestination = body.customDestination ? String(body.customDestination) : "";

    if (!Number.isInteger(maxRiskScore) || maxRiskScore <= 0 || maxRiskScore > 100) {
      return NextResponse.json({ error: "maxRiskScore must be integer 1..100" }, { status: 400 });
    }
    if (!Number.isInteger(maxTransferAmount) || maxTransferAmount <= 0) {
      return NextResponse.json({ error: "maxTransferAmount must be positive integer" }, { status: 400 });
    }
    if (!Number.isInteger(maxWindowAmount) || maxWindowAmount < maxTransferAmount) {
      return NextResponse.json(
        { error: "maxWindowAmount must be >= maxTransferAmount" },
        { status: 400 }
      );
    }
    if (!Number.isInteger(windowSeconds) || windowSeconds <= 0) {
      return NextResponse.json({ error: "windowSeconds must be positive integer" }, { status: 400 });
    }
    if (!Number.isInteger(mintSupply) || mintSupply <= 0 || mintSupply > 1_000_000) {
      return NextResponse.json({ error: "mintSupply must be 1..1,000,000" }, { status: 400 });
    }

    const connection = getConnection();

    const authority =
      Array.isArray(body.authoritySecret) && body.authoritySecret.length > 0
        ? Keypair.fromSecretKey(Uint8Array.from(body.authoritySecret))
        : Keypair.generate();

    const oracle =
      Array.isArray(body.oracleSecret) && body.oracleSecret.length > 0
        ? Keypair.fromSecretKey(Uint8Array.from(body.oracleSecret))
        : Keypair.generate();

    // Fund new ephemeral authority with Devnet SOL from demo keeper if needed
    const bal = await connection.getBalance(authority.publicKey);
    let fundTx: string | null = null;
    if (bal < 300_000_000) {
      const demoKeeper = loadKeypair("KEEPER_KEYPAIR_PATH", "KEEPER_KEYPAIR_JSON");
      const transferIx = SystemProgram.transfer({
        fromPubkey: demoKeeper.publicKey,
        toPubkey: authority.publicKey,
        lamports: 500_000_000, // 0.5 SOL
      });
      const tx = new Transaction().add(transferIx);
      tx.feePayer = demoKeeper.publicKey;
      tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
      fundTx = await sendAndConfirmTransaction(connection, tx, [demoKeeper], {
        commitment: "confirmed",
      });
    }

    const provider = new anchor.AnchorProvider(
      connection,
      new anchor.Wallet(authority),
      { commitment: "confirmed" }
    );
    anchor.setProvider(provider);
    const program = new anchor.Program(IDL, provider) as any;

    const policy = (
      await PublicKey.findProgramAddressSync(
        [Buffer.from("policy"), authority.publicKey.toBuffer()],
        PROGRAM_ID
      )
    )[0];

    const { keeperConfig, vault, vaultAuthority, riskConfig } = derivePdas(policy);

    const existingPolicy = await connection.getAccountInfo(policy);

    let createPolicyTx: string | null = null;
    if (!existingPolicy) {
      createPolicyTx = await program.methods
        .createPolicy(new BN(maxRiskScore), allowedActions, authority.publicKey)
        .accounts({
          authority: authority.publicKey,
          policy,
          keeperConfig,
          systemProgram: SystemProgram.programId,
        })
        .rpc();
    }

    // Create test SPL mint (6 decimals)
    const mint = await createMint(connection, authority, authority.publicKey, null, 6);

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
      await sendAndConfirmTransaction(connection, tx, [authority], { commitment: "confirmed" });
    }

    // Mint test tokens into vault source account
    const amountToMint = BigInt(mintSupply) * BigInt(1_000_000);
    await mintTo(connection, authority, mint, sourceAta, authority, amountToMint);

    // create_vault if not yet created
    const existingVault = await connection.getAccountInfo(vault);
    if (!existingVault) {
      await program.methods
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
    }

    // configure_risk_controls
    await program.methods
      .configureRiskControls(
        oracle.publicKey,
        new BN(maxTransferAmount),
        new BN(maxWindowAmount),
        new BN(windowSeconds)
      )
      .accounts({
        authority: authority.publicKey,
        policy,
        riskConfig,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    // Destination ATA
    let destination: PublicKey;
    if (customDestination) {
      destination = new PublicKey(customDestination);
      const acc = await getAccount(connection, destination).catch(() => null);
      if (!acc || !acc.mint.equals(mint)) {
        return NextResponse.json(
          { error: "customDestination must be an SPL token account for the newly created mint (leave blank to auto-create one for your authority)." },
          { status: 400 }
        );
      }
    } else {
      const destAcc = await getOrCreateAssociatedTokenAccount(
        connection,
        authority,
        mint,
        authority.publicKey
      );
      destination = destAcc.address;
    }

    const [recipientConfig] = PublicKey.findProgramAddressSync(
      [Buffer.from("recipient"), policy.toBuffer(), destination.toBuffer()],
      PROGRAM_ID
    );

    await program.methods
      .setRecipient(destination, true)
      .accounts({
        authority: authority.publicKey,
        policy,
        recipientConfig,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    return NextResponse.json({
      ok: true,
      fundTx,
      createPolicyTx,
      authority: authority.publicKey.toBase58(),
      authoritySecret: Array.from(authority.secretKey),
      keeper: authority.publicKey.toBase58(),
      oracle: oracle.publicKey.toBase58(),
      oracleSecret: Array.from(oracle.secretKey),
      policy: policy.toBase58(),
      keeperConfig: keeperConfig.toBase58(),
      vault: vault.toBase58(),
      vaultAuthority: vaultAuthority.toBase58(),
      sourceTokenAccount: sourceAta.toBase58(),
      mint: mint.toBase58(),
      destination: destination.toBase58(),
      recipientConfig: recipientConfig.toBase58(),
      riskConfig: riskConfig.toBase58(),
      config: {
        maxRiskScore,
        allowedActions,
        maxTransferAmount,
        maxWindowAmount,
        windowSeconds,
        mintSupply,
      },
    });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? String(e) }, { status: 500 });
  }
}