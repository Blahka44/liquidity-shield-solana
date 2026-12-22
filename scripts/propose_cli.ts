import * as anchor from "@coral-xyz/anchor";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Ed25519Program, SYSVAR_INSTRUCTIONS_PUBKEY, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram, sendAndConfirmTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAccount } from "@solana/spl-token";
import { createHash, randomBytes } from "crypto";
import { readFileSync } from "fs";
import { gzipSync } from "zlib";

const idl = require("../target/idl/liquidity_shield_solana.json");
const PROGRAM_ID = new PublicKey("7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH");
const ACTION = Buffer.from("LIQUIDITY_SHIELD_ACTION_V1");
const CONFIG = Buffer.from("LIQUIDITY_SHIELD_RISK_CONFIG_V1");
const MESSAGE = Buffer.from("LIQUIDITY_SHIELD_RISK_MESSAGE_V1");
const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const TRACE_PREFIX = "LS_TRACE_GZ:";
const TRACE_CHUNK = 420;

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing --${name}`);
}

function sha256(...parts: Buffer[]): Buffer {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

function le(value: any, bytes: number): Buffer {
  let n = BigInt(value.toString());
  const out = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) {
    out[i] = Number(n & BigInt(255));
    n >>= BigInt(8);
  }
  return out;
}

function loadKeypair(path: string): Keypair {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(path.replace("~", process.env.HOME || ""), "utf8")))
  );
}

async function main() {
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const keeperPath = arg("keeper", `${process.env.HOME}/.config/solana/id.json`);
  const oraclePath = arg("oracle", `${process.env.HOME}/.config/solana/liquidity-shield-risk-oracle.json`);
  const policy = new PublicKey(arg("policy"));
  const destination = new PublicKey(arg("destination"));
  const amount = Number(arg("amount", "10"));
  const riskScore = Number(arg("risk", "12"));
  const intent = arg("intent", "rebalance");

  const keeper = loadKeypair(keeperPath);
  const oracle = loadKeypair(oraclePath);

  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(keeper), { commitment: "confirmed" });
  anchor.setProvider(provider);
  const program = new Program(idl as Idl, provider) as any;

  const [keeperConfig] = PublicKey.findProgramAddressSync([Buffer.from("keeper"), policy.toBuffer()], PROGRAM_ID);
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), policy.toBuffer()], PROGRAM_ID);
  const [vaultAuthority] = PublicKey.findProgramAddressSync([Buffer.from("vault_authority"), vault.toBuffer()], PROGRAM_ID);
  const [riskConfig] = PublicKey.findProgramAddressSync([Buffer.from("risk_config"), policy.toBuffer()], PROGRAM_ID);
  const [spendWindow] = PublicKey.findProgramAddressSync([Buffer.from("spend_window"), policy.toBuffer()], PROGRAM_ID);
  const [recipientConfig] = PublicKey.findProgramAddressSync([Buffer.from("recipient"), policy.toBuffer(), destination.toBuffer()], PROGRAM_ID);

  const [policyAcc, keeperAcc, vaultAcc, riskAcc] = await Promise.all([
    program.account.policy.fetch(policy),
    program.account.keeperConfig.fetch(keeperConfig),
    program.account.vault.fetch(vault),
    program.account.riskConfig.fetch(riskConfig),
  ]);

  if (!(keeperAcc.keeper as PublicKey).equals(keeper.publicKey)) throw new Error("Keeper key does not match keeperConfig.keeper");
  if (!(riskAcc.riskAttestor as PublicKey).equals(oracle.publicKey)) throw new Error("Oracle key does not match riskConfig.riskAttestor");

  const source = vaultAcc.sourceTokenAccount as PublicKey;
  const sourceTok = await getAccount(connection, source);
  const mint = sourceTok.mint;

  const nonce = randomBytes(8).toString("hex");
  const traceObj = { version: 1, mode: "cli", timestamp: new Date().toISOString(), intent, amount, riskScore, destination: destination.toBase58(), policy: policy.toBase58(), nonce };
  const traceJson = JSON.stringify(traceObj);
  const traceHashHex = sha256(Buffer.from(traceJson, "utf8")).toString("hex");

  const raw = JSON.stringify({ v: 3, m: "cli", th: traceHashHex, i: intent.slice(0, 36), a: amount, r: riskScore, n: nonce });
  const rawBytes = Buffer.from(raw, "utf8");
  if (rawBytes.length > 260) throw new Error("raw input too large");

  const proposalHash = sha256(rawBytes);
  const actionHash = sha256(ACTION, rawBytes, Buffer.from([1]));
  const configHash = sha256(CONFIG, policy.toBuffer(), oracle.publicKey.toBuffer(), le(riskAcc.maxTransferAmount, 8), le(riskAcc.maxWindowAmount, 8), le(riskAcc.windowSeconds, 8));
  const slot = await connection.getSlot("confirmed");
  const expirySlot = slot + 100;
  const riskMessage = sha256(MESSAGE, PROGRAM_ID.toBuffer(), policy.toBuffer(), le(policyAcc.version, 8), oracle.publicKey.toBuffer(), proposalHash, Buffer.from([1]), le(riskScore, 8), le(amount, 8), vault.toBuffer(), source.toBuffer(), destination.toBuffer(), mint.toBuffer(), le(expirySlot, 8), configHash);

  const [decisionRecordV3] = PublicKey.findProgramAddressSync([Buffer.from("decision"), policy.toBuffer(), proposalHash], PROGRAM_ID);
  const ed25519Ix = Ed25519Program.createInstructionWithPrivateKey({ privateKey: oracle.secretKey, message: riskMessage });

  const txSig: string = await (program.methods as any)
    .guardedTransferV3([...proposalHash], new BN(riskScore), { move: {} }, raw, [...actionHash], new BN(amount), new BN(expirySlot))
    .accounts({
      agent: keeper.publicKey,
      keeper: keeper.publicKey,
      policy,
      keeperConfig,
      vault,
      vaultAuthority,
      sourceTokenAccount: source,
      destinationTokenAccount: destination,
      riskConfig,
      recipientConfig,
      spendWindow,
      decisionRecordV3,
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .preInstructions([ed25519Ix])
    .rpc();

  const rec = await program.account.decisionRecordV3.fetch(decisionRecordV3);
  const outcome = "executed" in rec.outcome ? "EXECUTED" : "REJECTED";

  console.log("OUTCOME:", outcome);
  console.log("TX:", `https://explorer.solana.com/tx/${txSig}?cluster=devnet`);
  console.log("RECORD:", `https://explorer.solana.com/address/${decisionRecordV3.toBase58()}?cluster=devnet`);
  console.log("PROPOSAL_HASH:", proposalHash.toString("hex"));
  console.log("TRACE_HASH:", traceHashHex);

  // Write trace to Memo txs
  const b64 = gzipSync(Buffer.from(traceJson, "utf8")).toString("base64");
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += TRACE_CHUNK) chunks.push(b64.slice(i, i + TRACE_CHUNK));
  const traceTxs: string[] = [];
  for (let idx = 0; idx < chunks.length; idx++) {
    const memo = `${TRACE_PREFIX}${proposalHash.toString("hex")}:${idx + 1}/${chunks.length}:${chunks[idx]}`;
    const ix = new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [], data: Buffer.from(memo, "utf8") });
    const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 })).add(ix);
    tx.feePayer = keeper.publicKey;
    tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
    const sig = await sendAndConfirmTransaction(connection, tx, [keeper], { commitment: "confirmed" });
    traceTxs.push(sig);
    console.log(`TRACE_TX_${idx + 1}:`, `https://explorer.solana.com/tx/${sig}?cluster=devnet`);
  }
  console.log("TRACE_TXS_JSON:", JSON.stringify(traceTxs));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
