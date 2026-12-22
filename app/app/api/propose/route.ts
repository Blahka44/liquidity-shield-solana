import { NextRequest, NextResponse } from "next/server";
import { PublicKey, Keypair } from "@solana/web3.js";
import { randomBytes } from "crypto";
import { POLICY_PDA, getConnection, loadKeypair } from "@/lib/solana";
import { submitGuardedTransfer } from "@/lib/guard-submit";
import { hashTrace, storeTraceOnChain } from "@/lib/trace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const RATE_LIMIT: Map<string, number[]> = new Map();
function allow(ip: string): boolean {
  const now = Date.now();
  const arr = (RATE_LIMIT.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (arr.length >= 8) return false;
  arr.push(now);
  RATE_LIMIT.set(ip, arr);
  return true;
}

function resolveKeypairs(body: any, policy: PublicKey): { keeper: Keypair; oracle: Keypair } {
  if (policy.equals(POLICY_PDA)) {
    return {
      keeper: loadKeypair("KEEPER_KEYPAIR_PATH", "KEEPER_KEYPAIR_JSON"),
      oracle: loadKeypair("RISK_ORACLE_KEYPAIR_PATH", "RISK_ORACLE_KEYPAIR_JSON"),
    };
  }
  if (Array.isArray(body.keeperSecret) && Array.isArray(body.oracleSecret)) {
    return {
      keeper: Keypair.fromSecretKey(Uint8Array.from(body.keeperSecret)),
      oracle: Keypair.fromSecretKey(Uint8Array.from(body.oracleSecret)),
    };
  }
  throw new Error(
    "Custom policy requires keeperSecret and oracleSecret from your browser's My Policy session."
  );
}

export async function POST(req: NextRequest) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (!allow(ip)) {
    return NextResponse.json(
      { error: "rate limit: 8 proposals/min per IP" },
      { status: 429 }
    );
  }

  try {
    const body = await req.json();
    const riskScore = Number(body.riskScore);
    const amount = Number(body.amount);
    const intent = String(body.intent ?? "").slice(0, 1000);
    const destinationAddr = String(body.destination ?? "");

    if (!Number.isInteger(riskScore) || riskScore < 0 || riskScore > 100) {
      return NextResponse.json(
        { error: "riskScore must be integer 0..100" },
        { status: 400 }
      );
    }
    if (!Number.isInteger(amount) || amount <= 0 || amount > 1_000_000_000) {
      return NextResponse.json(
        { error: "amount must be a positive integer" },
        { status: 400 }
      );
    }
    if (Buffer.byteLength(intent, "utf8") > 280) {
      return NextResponse.json(
        { error: "intent must be <= 280 UTF-8 bytes" },
        { status: 400 }
      );
    }

    let destination: PublicKey;
    try {
      destination = new PublicKey(destinationAddr);
    } catch {
      return NextResponse.json({ error: "invalid destination pubkey" }, { status: 400 });
    }

    let policy: PublicKey;
    try {
      policy = body.policy ? new PublicKey(body.policy) : POLICY_PDA;
    } catch {
      return NextResponse.json({ error: "invalid policy pubkey" }, { status: 400 });
    }

    const { keeper, oracle } = resolveKeypairs(body, policy);
    const connection = getConnection();

    const nonce = randomBytes(8).toString("hex");
    const traceObject = {
      version: 1,
      mode: "manual",
      timestamp: new Date().toISOString(),
      intent,
      amount,
      riskScore,
      destination: destination.toBase58(),
      policy: policy.toBase58(),
      nonce,
    };
    const traceJson = JSON.stringify(traceObject);
    const traceHashHex = hashTrace(traceJson);

    const compactRaw = JSON.stringify({
      v: 3,
      m: "manual",
      th: traceHashHex,
      i: intent.slice(0, 36),
      a: amount,
      r: riskScore,
      n: nonce,
    });

    const submitRes = await submitGuardedTransfer({
      keeper,
      oracle,
      policy,
      destination,
      rawInputJson: compactRaw,
      riskScore,
      amount,
    });

    const { traceTxs } = await storeTraceOnChain({
      connection,
      payer: keeper,
      proposalHashHex: submitRes.proposalHashHex,
      traceJson,
    });

    return NextResponse.json({
      ...submitRes,
      keeperPubkey: keeper.publicKey.toBase58(),
      traceHashHex,
      traceTxs,
      trace: traceObject,
    });
  } catch (e: any) {
    const msg = e?.message ?? String(e);
    const isUserError =
      /not allowlisted|invalid|too large|must be|not found|requires/i.test(msg);
    return NextResponse.json(
      { error: msg },
      { status: isUserError ? 400 : 500 }
    );
  }
}