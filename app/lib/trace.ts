import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  ComputeBudgetProgram,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { gzipSync, gunzipSync } from "zlib";
import { sha256 } from "@/lib/solana";

export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

const PREFIX = "LS_TRACE_GZ:";
// Solana Memo program supports up to 566 bytes per unsigned instruction.
// Keep chunk data small so prefix + 64-char proposal hash + chunk index stay < 566.
const CHUNK_SIZE = 420;
const MAX_MEMO_BYTES = 566;

export function hashTrace(traceJson: string): string {
  return sha256(Buffer.from(traceJson, "utf8")).toString("hex");
}

export async function storeTraceOnChain(params: {
  connection: Connection;
  payer: Keypair;
  proposalHashHex: string;
  traceJson: string;
}): Promise<{ traceTxs: { signature: string; explorer: string; chunk: string }[] }> {
  const { connection, payer, proposalHashHex, traceJson } = params;

  // Compress trace before base64; keeps number of Memo txs small.
  const gz = gzipSync(Buffer.from(traceJson, "utf8"));
  const b64 = gz.toString("base64");

  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += CHUNK_SIZE) {
    chunks.push(b64.slice(i, i + CHUNK_SIZE));
  }

  const traceTxs: { signature: string; explorer: string; chunk: string }[] = [];

  for (let idx = 0; idx < chunks.length; idx++) {
    const memo = `${PREFIX}${proposalHashHex}:${idx + 1}/${chunks.length}:${chunks[idx]}`;

    if (Buffer.byteLength(memo, "utf8") > MAX_MEMO_BYTES) {
      throw new Error(
        `Memo chunk too large: ${Buffer.byteLength(memo, "utf8")} bytes > ${MAX_MEMO_BYTES}`
      );
    }

    const memoIx = new TransactionInstruction({
      programId: MEMO_PROGRAM_ID,
      keys: [],
      data: Buffer.from(memo, "utf8"),
    });

    // Give the Memo program headroom above the default 200k CU.
    const tx = new Transaction()
      .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }))
      .add(memoIx);

    tx.feePayer = payer.publicKey;
    tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;

    const signature = await sendAndConfirmTransaction(connection, tx, [payer], {
      commitment: "confirmed",
    });

    traceTxs.push({
      signature,
      explorer: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
      chunk: `${idx + 1}/${chunks.length}`,
    });
  }

  return { traceTxs };
}

export async function fetchTraceFromTxs(params: {
  connection: Connection;
  traceTxs: string[];
  proposalHashHex: string;
}): Promise<{ traceJson: string; traceHashHex: string; verified: boolean }> {
  const { connection, traceTxs, proposalHashHex } = params;
  const parts: { idx: number; total: number; data: string }[] = [];
  const prefix = `${PREFIX}${proposalHashHex}:`;

  for (const sig of traceTxs) {
    const tx = await connection.getTransaction(sig, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (!tx) throw new Error(`Trace tx not found: ${sig}`);

    const msg = tx.transaction.message;
    const keys = msg.staticAccountKeys.map((k) => k.toBase58());

    for (const ci of msg.compiledInstructions) {
      if (keys[ci.programIdIndex] !== MEMO_PROGRAM_ID.toBase58()) continue;

      const data = Buffer.from(ci.data).toString("utf8");
      if (!data.startsWith(prefix)) continue;

      const rest = data.slice(prefix.length);
      const c = rest.indexOf(":");
      const idxTotal = rest.slice(0, c);
      const chunkData = rest.slice(c + 1);
      const [idxStr, totalStr] = idxTotal.split("/");

      parts.push({
        idx: Number(idxStr),
        total: Number(totalStr),
        data: chunkData,
      });
    }
  }

  if (parts.length === 0) {
    throw new Error("No trace Memo instructions found in provided txs");
  }

  parts.sort((a, b) => a.idx - b.idx);
  const b64 = parts.map((p) => p.data).join("");
  const gz = Buffer.from(b64, "base64");
  const traceJson = gunzipSync(gz).toString("utf8");
  const traceHashHex = hashTrace(traceJson);

  let verified = false;
  try {
    const parsed = JSON.parse(traceJson);
    verified = Boolean(parsed) && traceHashHex.length === 64;
  } catch {
    verified = false;
  }

  return { traceJson, traceHashHex, verified };
}

export async function findTraceTxsByProposal(params: {
  connection: Connection;
  keeper: PublicKey;
  proposalHashHex: string;
  limit?: number;
}): Promise<string[]> {
  const { connection, keeper, proposalHashHex, limit = 40 } = params;
  const sigs = await connection.getSignaturesForAddress(keeper, { limit });
  const prefix = `${PREFIX}${proposalHashHex}:`;
  const found: string[] = [];

  for (const s of sigs) {
    const tx = await connection
      .getTransaction(s.signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      })
      .catch(() => null);
    if (!tx) continue;

    const msg = tx.transaction.message;
    const keys = msg.staticAccountKeys.map((k) => k.toBase58());

    for (const ci of msg.compiledInstructions) {
      if (keys[ci.programIdIndex] !== MEMO_PROGRAM_ID.toBase58()) continue;

      const data = Buffer.from(ci.data).toString("utf8");
      if (data.startsWith(prefix)) found.push(s.signature);
    }
  }

  return found.reverse();
}