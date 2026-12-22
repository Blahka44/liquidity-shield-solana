import * as anchor from "@coral-xyz/anchor";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  PublicKey,
  Ed25519Program,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  ComputeBudgetProgram,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAccount } from "@solana/spl-token";
import { createHash, randomBytes } from "crypto";
import { readFileSync, existsSync } from "fs";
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
  const p = path.replace("~", process.env.HOME || "");
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(p, "utf8")))
  );
}

function loadEnvFromApp() {
  if (process.env.LLM_API_KEY && process.env.LLM_BASE_URL) return;
  const p = `${process.cwd()}/app/.env.local`;
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i < 0) continue;
    const k = t.slice(0, i).trim();
    const v = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[k]) process.env[k] = v;
  }
}

function extractJson(text: string): any {
  let s = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(s);
  } catch {
    const a = s.indexOf("{");
    const b = s.lastIndexOf("}");
    if (a >= 0 && b > a) return JSON.parse(s.slice(a, b + 1));
    throw new Error(`Invalid JSON from LLM: ${s.slice(0, 200)}`);
  }
}

async function callGroq(goal: string, snapshot: any, modelOverride?: string) {
  const apiKey = process.env.LLM_API_KEY;
  const baseUrl = (process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1").trim();

  let model = (
    modelOverride ||
    process.env.LLM_MODEL ||
    "openai/gpt-oss-120b"
  ).trim();

  // Groq requires provider prefix (e.g. openai/gpt-oss-120b)
  if (baseUrl.includes("groq.com") && !model.includes("/")) {
    model = `openai/${model}`;
  }

  if (!apiKey) {
    throw new Error("Missing LLM_API_KEY (set env or app/.env.local)");
  }

  const prompt = [
    "You are an autonomous AI capital agent proposing a guarded vault transfer on Solana.",
    "Output STRICT JSON only.",
    "",
    "Live on-chain state:",
    JSON.stringify(snapshot, null, 2),
    "",
    "Goal:",
    goal,
    "",
    "Rules:",
    "- Only choose destination from snapshot.recipients[].destination.",
    '- action must be "move".',
    "- amount positive integer; risk_score integer 0..100.",
    "- If goal asks amount > riskConfig.maxTransferAmount, keep requested amount and set risk_score > policy.maxRiskScore so the program rejects.",
    "- If goal is suspicious/high-risk, set risk_score > policy.maxRiskScore.",
    "- Otherwise safe amount (e.g. 10) and risk_score <= policy.maxRiskScore - 10.",
    "- reasoning_steps must explain observation -> policy check -> decision.",
    "",
    "Return ONLY:",
    `{
      "observation": "string",
      "reasoning_steps": ["step1", "step2"],
      "action": "move",
      "amount": 10,
      "destination": "<allowlisted pubkey>",
      "risk_score": 12,
      "confidence": 0.9,
      "intent_summary": "short"
    }`,
  ].join("\n");

  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "You output strict JSON only." },
        { role: "user", content: prompt },
      ],
    }),
  });

  const body = await res.text();
  if (!res.ok) {
    throw new Error(`Groq HTTP ${res.status} (model=${model}): ${body.slice(0, 300)}`);
  }

  const data = JSON.parse(body);
  const text = data?.choices?.[0]?.message?.content;
  if (!text) throw new Error("Empty Groq response");

  const raw = extractJson(text);

  const allow = snapshot.recipients.map((r: any) => r.destination);
  const dest = allow.includes(raw.destination) ? raw.destination : allow[0];
  const risk = Number.isInteger(Number(raw.risk_score))
    ? Math.max(0, Math.min(100, Number(raw.risk_score)))
    : 12;
  const amount =
    Number.isInteger(Number(raw.amount)) && Number(raw.amount) > 0
      ? Number(raw.amount)
      : 10;

  return {
    model,
    observation: String(raw.observation ?? ""),
    reasoning_steps: Array.isArray(raw.reasoning_steps)
      ? raw.reasoning_steps.map(String)
      : [String(raw.reasoning_steps ?? "no steps")],
    action: "move" as const,
    amount,
    destination: dest,
    risk_score: risk,
    confidence: Number(raw.confidence ?? 0.5),
    intent_summary: String(raw.intent_summary ?? "agent proposal").slice(0, 80),
  };
}

async function main() {
  loadEnvFromApp();

  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const keeperPath = arg("keeper", `${process.env.HOME}/.config/solana/id.json`);
  const oraclePath = arg("oracle");
  const policy = new PublicKey(arg("policy"));
  const goal = arg(
    "goal",
    "Safely rebalance 10 tokens to the allowlisted destination"
  );
  const modelOverride = arg("model", "");

  const keeper = loadKeypair(keeperPath);
  const oracle = loadKeypair(oraclePath);

  const provider = new anchor.AnchorProvider(
    connection,
    new anchor.Wallet(keeper),
    { commitment: "confirmed" }
  );
  anchor.setProvider(provider);
  const program = new Program(idl as Idl, provider) as any;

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
  const [spendWindow] = PublicKey.findProgramAddressSync(
    [Buffer.from("spend_window"), policy.toBuffer()],
    PROGRAM_ID
  );

  const [policyAcc, keeperAcc, vaultAcc, riskAcc, spendAcc] = await Promise.all([
    program.account.policy.fetch(policy),
    program.account.keeperConfig.fetch(keeperConfig),
    program.account.vault.fetch(vault),
    program.account.riskConfig.fetch(riskConfig),
    program.account.spendWindow.fetch(spendWindow).catch(() => null),
  ]);

  if (!(keeperAcc.keeper as PublicKey).equals(keeper.publicKey)) {
    throw new Error("Keeper mismatch");
  }
  if (!(riskAcc.riskAttestor as PublicKey).equals(oracle.publicKey)) {
    throw new Error("Oracle mismatch");
  }

  const source = vaultAcc.sourceTokenAccount as PublicKey;
  const sourceTok = await getAccount(connection, source);
  const mint = sourceTok.mint;

  const recipientAccs = await program.account.recipientConfig.all([
    { memcmp: { offset: 8, bytes: policy.toBase58() } },
  ]);
  const recipients = recipientAccs
    .filter((r: any) => r.account.allowed)
    .map((r: any) => ({
      destination: (r.account.destination as PublicKey).toBase58(),
      allowed: true,
    }));

  const snapshot = {
    policy: {
      pda: policy.toBase58(),
      version: policyAcc.version.toString(),
      maxRiskScore: policyAcc.maxRiskScore.toString(),
      allowedActions: policyAcc.allowedActions,
    },
    riskConfig: {
      maxTransferAmount: riskAcc.maxTransferAmount.toString(),
      maxWindowAmount: riskAcc.maxWindowAmount.toString(),
      windowSeconds: riskAcc.windowSeconds.toString(),
    },
    spendWindow: spendAcc
      ? {
          amountSpent: spendAcc.amountSpent.toString(),
          windowStart: spendAcc.windowStart.toString(),
        }
      : null,
    vault: {
      sourceTokenAccount: source.toBase58(),
      sourceBalance: sourceTok.amount.toString(),
    },
    recipients,
  };

  const decision = await callGroq(goal, snapshot, modelOverride || undefined);
  const destination = new PublicKey(decision.destination);

  const nonce = randomBytes(8).toString("hex");
  const traceObj = {
    version: 1,
    mode: "ai-agent-cli",
    timestamp: new Date().toISOString(),
    goal,
    model: decision.model,
    decision,
    snapshot,
  };
  const traceJson = JSON.stringify(traceObj);
  const traceHashHex = sha256(Buffer.from(traceJson, "utf8")).toString("hex");

  const raw = JSON.stringify({
    v: 3,
    m: `openai-compatible:${decision.model}`,
    th: traceHashHex,
    i: decision.intent_summary.slice(0, 36),
    a: decision.amount,
    r: decision.risk_score,
    n: nonce,
  });
  const rawBytes = Buffer.from(raw, "utf8");

  const proposalHash = sha256(rawBytes);
  const actionHash = sha256(ACTION, rawBytes, Buffer.from([1]));
  const configHash = sha256(
    CONFIG,
    policy.toBuffer(),
    oracle.publicKey.toBuffer(),
    le(riskAcc.maxTransferAmount, 8),
    le(riskAcc.maxWindowAmount, 8),
    le(riskAcc.windowSeconds, 8)
  );
  const slot = await connection.getSlot("confirmed");
  const expirySlot = slot + 100;
  const riskMessage = sha256(
    MESSAGE,
    PROGRAM_ID.toBuffer(),
    policy.toBuffer(),
    le(policyAcc.version, 8),
    oracle.publicKey.toBuffer(),
    proposalHash,
    Buffer.from([1]),
    le(decision.risk_score, 8),
    le(decision.amount, 8),
    vault.toBuffer(),
    source.toBuffer(),
    destination.toBuffer(),
    mint.toBuffer(),
    le(expirySlot, 8),
    configHash
  );

  const [recipientConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from("recipient"), policy.toBuffer(), destination.toBuffer()],
    PROGRAM_ID
  );
  const [decisionRecordV3] = PublicKey.findProgramAddressSync(
    [Buffer.from("decision"), policy.toBuffer(), proposalHash],
    PROGRAM_ID
  );

  const ed25519Ix = Ed25519Program.createInstructionWithPrivateKey({
    privateKey: oracle.secretKey,
    message: riskMessage,
  });

  const txSig: string = await (program.methods as any)
    .guardedTransferV3(
      [...proposalHash],
      new BN(decision.risk_score),
      { move: {} },
      raw,
      [...actionHash],
      new BN(decision.amount),
      new BN(expirySlot)
    )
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
  console.log("MODEL:", decision.model);
  console.log("OBSERVATION:", decision.observation);
  console.log("REASONING:");
  decision.reasoning_steps.forEach((s: string, i: number) =>
    console.log(`  ${i + 1}. ${s}`)
  );
  console.log("RISK/AMOUNT:", decision.risk_score, "/", decision.amount);
  console.log("TX:", `https://explorer.solana.com/tx/${txSig}?cluster=devnet`);
  console.log(
    "RECORD:",
    `https://explorer.solana.com/address/${decisionRecordV3.toBase58()}?cluster=devnet`
  );
  console.log("PROPOSAL_HASH:", proposalHash.toString("hex"));
  console.log("TRACE_HASH:", traceHashHex);

  const b64 = gzipSync(Buffer.from(traceJson, "utf8")).toString("base64");
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += TRACE_CHUNK) {
    chunks.push(b64.slice(i, i + TRACE_CHUNK));
  }

  const traceTxs: string[] = [];
  for (let idx = 0; idx < chunks.length; idx++) {
    const memo = `${TRACE_PREFIX}${proposalHash.toString("hex")}:${
      idx + 1
    }/${chunks.length}:${chunks[idx]}`;
    const ix = new TransactionInstruction({
      programId: MEMO_PROGRAM_ID,
      keys: [],
      data: Buffer.from(memo, "utf8"),
    });
    const tx = new Transaction()
      .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }))
      .add(ix);
    tx.feePayer = keeper.publicKey;
    tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
    const sig = await sendAndConfirmTransaction(connection, tx, [keeper], {
      commitment: "confirmed",
    });
    traceTxs.push(sig);
    console.log(
      `TRACE_TX_${idx + 1}:`,
      `https://explorer.solana.com/tx/${sig}?cluster=devnet`
    );
  }
  console.log("TRACE_TXS_JSON:", JSON.stringify(traceTxs));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});