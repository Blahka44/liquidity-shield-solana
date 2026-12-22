import { NextRequest, NextResponse } from "next/server";
import * as anchor from "@coral-xyz/anchor";
import { PublicKey, Keypair } from "@solana/web3.js";
import { getAccount, getMint } from "@solana/spl-token";
import {
  PROGRAM_ID,
  POLICY_PDA,
  IDL,
  getConnection,
  derivePdas,
} from "@/lib/solana";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Small in-memory cache shared across requests in the same serverless instance.
// Prevents browser polling / multiple tabs from hitting Solana RPC for every refresh.
const CACHE_TTL_MS = 20_000;
let cache: { key: string; at: number; data: any } | null = null;

function asStr(v: any): string {
  if (v == null) return "0";
  if (typeof v === "string") return v;
  if (typeof v === "bigint") return v.toString();
  try {
    return v.toString();
  } catch {
    return String(v);
  }
}

function friendlyRpcError(e: any): { status: number; error: string } {
  const msg = e?.message ?? String(e);
  if (msg.includes("429") || /too many requests/i.test(msg)) {
    return {
      status: 429,
      error:
        "Solana RPC rate limit hit (429). This is the public Devnet endpoint throttling requests. Retrying automatically; for reliable access use a dedicated Devnet RPC provider.",
    };
  }
  return { status: 500, error: msg };
}

async function computeState(policy: PublicKey) {
  const connection = getConnection();
  const dummy = Keypair.generate();
  const provider = new anchor.AnchorProvider(
    connection,
    new anchor.Wallet(dummy),
    { commitment: "confirmed" }
  );
  const program = new anchor.Program(IDL, provider) as any;

  const { keeperConfig, vault, vaultAuthority, riskConfig, spendWindow } =
    derivePdas(policy);

  const [policyAcc, keeperAcc, vaultAcc, riskAcc, spendAcc] = await Promise.all([
    program.account.policy.fetch(policy),
    program.account.keeperConfig.fetch(keeperConfig).catch(() => null),
    program.account.vault.fetch(vault),
    program.account.riskConfig.fetch(riskConfig),
    program.account.spendWindow.fetch(spendWindow).catch(() => null),
  ]);

  const source = vaultAcc.sourceTokenAccount as PublicKey;
  const sourceToken = await getAccount(connection, source);
  const mint = sourceToken.mint;
  const mintAcc = await getMint(connection, mint);

  const recipientAccs = await program.account.recipientConfig.all([
    { memcmp: { offset: 8, bytes: policy.toBase58() } },
  ]);

  const recipients = await Promise.all(
    recipientAccs.map(async (r: any) => {
      const dest = r.account.destination as PublicKey;
      const tok = await getAccount(connection, dest).catch(() => null);
      return {
        recipientConfig: r.publicKey.toBase58(),
        destination: dest.toBase58(),
        allowed: r.account.allowed,
        balance: tok ? tok.amount.toString() : "0",
        mint: tok ? tok.mint.toBase58() : null,
      };
    })
  );

  const recordAccs = await program.account.decisionRecordV3.all([
    { memcmp: { offset: 8, bytes: policy.toBase58() } },
  ]);

  const history = recordAccs
    .map((r: any) => {
      const a = r.account;
      return {
        pda: r.publicKey.toBase58(),
        outcome: "executed" in a.outcome ? "EXECUTED" : "REJECTED",
        riskScore: asStr(a.riskScore),
        amount: asStr(a.amount),
        agent: (a.agentId as PublicKey).toBase58(),
        vault: (a.vault as PublicKey).toBase58(),
        source: (a.sourceTokenAccount as PublicKey).toBase58(),
        destination: (a.destinationTokenAccount as PublicKey).toBase58(),
        mint: (a.mint as PublicKey).toBase58(),
        proposalIdHex: Buffer.from(a.proposalId).toString("hex"),
        timestamp: asStr(a.timestamp),
      };
    })
    .sort((a: any, b: any) => Number(b.timestamp) - Number(a.timestamp));

  return {
    programId: PROGRAM_ID.toBase58(),
    policy: {
      pda: policy.toBase58(),
      authority: (policyAcc.authority as PublicKey).toBase58(),
      version: asStr(policyAcc.version),
      maxRiskScore: asStr(policyAcc.maxRiskScore),
      allowedActions: policyAcc.allowedActions,
      policyHashHex: Buffer.from(policyAcc.policyHash).toString("hex"),
    },
    keeper: {
      pda: keeperConfig.toBase58(),
      keeper: keeperAcc ? (keeperAcc.keeper as PublicKey).toBase58() : null,
    },
    vault: {
      pda: vault.toBase58(),
      authority: vaultAuthority.toBase58(),
      sourceTokenAccount: source.toBase58(),
      sourceBalance: sourceToken.amount.toString(),
      mint: mint.toBase58(),
      mintDecimals: mintAcc.decimals,
    },
    riskConfig: {
      pda: riskConfig.toBase58(),
      riskAttestor: (riskAcc.riskAttestor as PublicKey).toBase58(),
      maxTransferAmount: asStr(riskAcc.maxTransferAmount),
      maxWindowAmount: asStr(riskAcc.maxWindowAmount),
      windowSeconds: asStr(riskAcc.windowSeconds),
    },
    spendWindow: spendAcc
      ? {
          pda: spendWindow.toBase58(),
          windowStart: asStr(spendAcc.windowStart),
          amountSpent: asStr(spendAcc.amountSpent),
        }
      : null,
    recipients,
    history,
    cachedAt: Date.now(),
  };
}

export async function GET(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const policyParam = url.searchParams.get("policy");
    let policy = POLICY_PDA;
    if (policyParam) {
      try {
        policy = new PublicKey(policyParam);
      } catch {
        return NextResponse.json({ error: "invalid policy pubkey" }, { status: 400 });
      }
    }

    const key = policy.toBase58();
    const force = url.searchParams.get("force") === "1";

    if (!force && cache && cache.key === key && Date.now() - cache.at < CACHE_TTL_MS) {
      return NextResponse.json({ ...cache.data, servedFromCache: true });
    }

    const data = await computeState(policy);
    cache = { key, at: Date.now(), data };

    return NextResponse.json({ ...data, servedFromCache: false });
  } catch (e: any) {
    // If we have a stale cache for this policy, serve it with a warning instead of failing hard.
    const url = new URL(req.url);
    const policyParam = url.searchParams.get("policy") || "";
    const key = policyParam || POLICY_PDA.toBase58();

    if (cache && cache.key === key) {
      const friendly = friendlyRpcError(e);
      return NextResponse.json(
        {
          ...cache.data,
          servedFromCache: true,
          stale: true,
          warning: friendly.error,
        },
        { status: 200 }
      );
    }

    const friendly = friendlyRpcError(e);
    return NextResponse.json(
      { error: friendly.error },
      { status: friendly.status }
    );
  }
}