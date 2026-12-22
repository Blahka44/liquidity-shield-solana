import { NextRequest, NextResponse } from "next/server";
import * as anchor from "@coral-xyz/anchor";
import { PublicKey, Keypair } from "@solana/web3.js";
import { getAccount } from "@solana/spl-token";
import { randomBytes } from "crypto";
import {
  PROGRAM_ID,
  POLICY_PDA,
  IDL,
  getConnection,
  derivePdas,
  loadKeypair,
} from "@/lib/solana";
import { runAgentLlm } from "@/lib/llm";
import { submitGuardedTransfer } from "@/lib/guard-submit";
import { hashTrace, storeTraceOnChain } from "@/lib/trace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const RATE_LIMIT: Map<string, number[]> = new Map();
function allow(ip: string): boolean {
  const now = Date.now();
  const arr = (RATE_LIMIT.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (arr.length >= 10) return false;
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
      { error: "rate limit: 10 agent proposals/min per IP" },
      { status: 429 }
    );
  }

  try {
    const body = await req.json();

    // External customer agent decision OR built-in goal mode
    const ext = body.externalDecision ?? body.agentOutput ?? null;
    const goal = String(body.goal ?? "").trim();

    if (!ext && (!goal || goal.length > 500)) {
      return NextResponse.json(
        { error: "Provide either goal (<=500 chars) or externalDecision object." },
        { status: 400 }
      );
    }

    const policy = body.policy ? new PublicKey(body.policy) : POLICY_PDA;
    const { keeper, oracle } = resolveKeypairs(body, policy);
    const connection = getConnection();

    const dummy = Keypair.generate();
    const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(dummy), {
      commitment: "confirmed",
    });
    const program = new anchor.Program(IDL, provider) as any;

    const { keeperConfig, vault, riskConfig, spendWindow } = derivePdas(policy);

    const [policyAcc, keeperAcc, vaultAcc, riskAcc, spendAcc] = await Promise.all([
      program.account.policy.fetch(policy),
      program.account.keeperConfig.fetch(keeperConfig).catch(() => null),
      program.account.vault.fetch(vault),
      program.account.riskConfig.fetch(riskConfig),
      program.account.spendWindow.fetch(spendWindow).catch(() => null),
    ]);

    if (!keeperAcc) {
      return NextResponse.json({ error: "Policy has no keeperConfig" }, { status: 400 });
    }

    const canRelay =
      (keeperAcc.keeper as PublicKey).equals(keeper.publicKey) &&
      (riskAcc.riskAttestor as PublicKey).equals(oracle.publicKey);

    if (!canRelay) {
      return NextResponse.json(
        {
          error:
            "Keeper/oracle keys do not match this policy's keeperConfig.keeper / riskConfig.riskAttestor.",
        },
        { status: 403 }
      );
    }

    const source = vaultAcc.sourceTokenAccount as PublicKey;
    const sourceToken = await getAccount(connection, source);
    const mint = sourceToken.mint;

    const recipientAccs = await program.account.recipientConfig.all([
      { memcmp: { offset: 8, bytes: policy.toBase58() } },
    ]);
    const recipients = await Promise.all(
      recipientAccs.map(async (r: any) => {
        const dest = r.account.destination as PublicKey;
        const tok = await getAccount(connection, dest).catch(() => null);
        return {
          destination: dest.toBase58(),
          allowed: r.account.allowed,
          balance: tok ? tok.amount.toString() : "0",
        };
      })
    );

    const allowlisted = recipients.filter((r: any) => r.allowed).map((r: any) => r.destination);

    const snapshot = {
      programId: PROGRAM_ID.toBase58(),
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
            windowStart: spendAcc.windowStart.toString(),
            amountSpent: spendAcc.amountSpent.toString(),
          }
        : null,
      vault: {
        pda: vault.toBase58(),
        sourceTokenAccount: source.toBase58(),
        sourceBalance: sourceToken.amount.toString(),
        mint: mint.toBase58(),
      },
      recipients,
    };

    let llm: {
      provider: string;
      model: string;
      rawResponse: string;
      decision: {
        observation: string;
        reasoning_steps: string[];
        action: "move";
        amount: number;
        destination: string;
        risk_score: number;
        confidence: number;
        intent_summary: string;
      };
    };

    if (ext) {
      const riskScore = Number(ext.risk_score ?? ext.riskScore ?? ext.r);
      const amount = Number(ext.amount ?? ext.a);
      const dest = String(ext.destination ?? ext.d ?? "").trim();
      const stepsRaw = ext.reasoning_steps ?? ext.reasoningSteps ?? ext.steps;
      const steps = Array.isArray(stepsRaw)
        ? stepsRaw.map(String)
        : String(stepsRaw ?? "external agent decision").split(/\n+/).filter(Boolean);

      if (!Number.isInteger(riskScore) || riskScore < 0 || riskScore > 100) {
        return NextResponse.json({ error: "externalDecision.risk_score must be integer 0..100" }, { status: 400 });
      }
      if (!Number.isInteger(amount) || amount <= 0) {
        return NextResponse.json({ error: "externalDecision.amount must be positive integer" }, { status: 400 });
      }
      if (!dest) {
        return NextResponse.json({ error: "externalDecision.destination required" }, { status: 400 });
      }
      if (!allowlisted.includes(dest) && !recipients.some((r: any) => r.destination === dest)) {
        return NextResponse.json(
          { error: `Destination ${dest} has no recipientConfig on this policy` },
          { status: 400 }
        );
      }

      llm = {
        provider: String(ext.provider ?? "external-agent"),
        model: String(ext.model ?? "customer-ai-agent"),
        rawResponse: JSON.stringify(ext),
        decision: {
          observation: String(ext.observation ?? "External AI agent proposed this transfer."),
          reasoning_steps: steps.length ? steps : ["external agent decision"],
          action: "move",
          amount,
          destination: dest,
          risk_score: riskScore,
          confidence: Number(ext.confidence ?? 0.8),
          intent_summary: String(ext.intent_summary ?? ext.intent ?? "external agent proposal").slice(0, 80),
        },
      };
    } else {
      llm = await runAgentLlm({ goal, snapshot });
    }

    const traceObject = {
      version: 1,
      mode: ext ? "external-ai-agent" : "ai-agent",
      timestamp: new Date().toISOString(),
      goal: goal || llm.decision.intent_summary,
      provider: llm.provider,
      model: llm.model,
      decision: llm.decision,
      rawResponse: llm.rawResponse,
      snapshot,
    };
    const traceJson = JSON.stringify(traceObject);
    const traceHashHex = hashTrace(traceJson);

    const nonce = randomBytes(8).toString("hex");
    const compactRaw = JSON.stringify({
      v: 3,
      m: `${llm.provider}:${llm.model}`,
      th: traceHashHex,
      i: llm.decision.intent_summary.slice(0, 36),
      a: llm.decision.amount,
      r: llm.decision.risk_score,
      n: nonce,
    });

    const submitRes = await submitGuardedTransfer({
      keeper,
      oracle,
      policy,
      destination: new PublicKey(llm.decision.destination),
      rawInputJson: compactRaw,
      riskScore: llm.decision.risk_score,
      amount: llm.decision.amount,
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
      agent: {
        provider: llm.provider,
        model: llm.model,
        decision: llm.decision,
        traceHashHex,
        traceTxs,
        trace: traceObject,
      },
    });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? String(e) }, { status: 500 });
  }
}