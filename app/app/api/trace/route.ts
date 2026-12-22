import { NextRequest, NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";
import { getConnection, loadKeypair } from "@/lib/solana";
import { fetchTraceFromTxs, findTraceTxsByProposal, hashTrace } from "@/lib/trace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const proposalHashHex = url.searchParams.get("proposalHash");
    const txsParam = url.searchParams.get("txs");
    const keeperParam = url.searchParams.get("keeper");

    if (!proposalHashHex || !/^[0-9a-f]{64}$/i.test(proposalHashHex)) {
      return NextResponse.json({ error: "proposalHash (64 hex) required" }, { status: 400 });
    }

    const connection = getConnection();

    let keeperPubkey: PublicKey;
    if (keeperParam) {
      try {
        keeperPubkey = new PublicKey(keeperParam);
      } catch {
        return NextResponse.json({ error: "invalid keeper pubkey" }, { status: 400 });
      }
    } else {
      keeperPubkey = loadKeypair("KEEPER_KEYPAIR_PATH", "KEEPER_KEYPAIR_JSON").publicKey;
    }

    let traceTxs = txsParam ? txsParam.split(",").filter(Boolean) : [];
    if (traceTxs.length === 0) {
      traceTxs = await findTraceTxsByProposal({
        connection,
        keeper: keeperPubkey,
        proposalHashHex,
        limit: 25,
      });
    }
    if (traceTxs.length === 0) {
      return NextResponse.json(
        { error: "No trace Memo tx found. Pass ?txs=sig1,sig2 or ?keeper=<pubkey> from propose response." },
        { status: 404 }
      );
    }

    const { traceJson, traceHashHex, verified } = await fetchTraceFromTxs({
      connection,
      traceTxs,
      proposalHashHex,
    });

    const trace = JSON.parse(traceJson);
    return NextResponse.json({
      proposalHashHex,
      traceHashHex,
      verifiedOnHash: traceHashHex === hashTrace(traceJson),
      verified,
      traceTxs: traceTxs.map((sig) => ({
        signature: sig,
        explorer: `https://explorer.solana.com/tx/${sig}?cluster=devnet`,
      })),
      trace,
    });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? String(e) }, { status: 500 });
  }
}