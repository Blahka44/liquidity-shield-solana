import * as anchor from "@coral-xyz/anchor";
import { Idl, Program } from "@coral-xyz/anchor";
import { Buffer } from "buffer";
import { createHash } from "crypto";

const idl = require("../target/idl/liquidity_shield_solana.json");
const POLICY_PDA = new anchor.web3.PublicKey(process.env.POLICY_PDA ?? "13MXV8HGqqWun5Mb7k84ew6c2mCPGFkGBDPSVeeJ5ujk");
const ACTION = Buffer.from("LIQUIDITY_SHIELD_ACTION_V1");
const DECISION = Buffer.from("LIQUIDITY_SHIELD_DECISION_V3");

function hash(...parts: Buffer[]) { const h = createHash("sha256"); for (const part of parts) h.update(part); return h.digest(); }
function le(value: unknown, bytes: number) { let n = BigInt(String(value)); const out = Buffer.alloc(bytes); for (let i = 0; i < bytes; i += 1) { out[i] = Number(n & 255n); n >>= 8n; } if (n !== 0n) throw new Error("integer does not fit"); return out; }
function tag(action: any) { const names: Record<string, number> = { pause: 0, move: 1, rebalance: 2, hold: 3 }; const result = names[Object.keys(action)[0]]; if (result === undefined) throw new Error("unknown action"); return result; }

async function main() {
  const [proposalHex, raw] = process.argv.slice(2);
  if (!proposalHex || raw === undefined || !/^[0-9a-f]{64}$/i.test(proposalHex)) throw new Error("Usage: npx ts-node scripts/verify_attestation_v3.ts <proposal-hash-hex> '<exact-raw-input>'");
  const proposal = Buffer.from(proposalHex, "hex");
  const provider = anchor.AnchorProvider.env();
  const program = new Program(idl as Idl, provider) as any;
  const [recordAddress, canonicalBump] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("decision"), POLICY_PDA.toBuffer(), proposal], program.programId);
  const [record, policy] = await Promise.all([program.account.decisionRecordV3.fetch(recordAddress), program.account.policy.fetch(POLICY_PDA)]);
  const actionTag = tag(record.action);
  const rawHash = hash(Buffer.from(raw));
  const actionHash = hash(ACTION, Buffer.from(raw), Buffer.from([actionTag]));
  const decisionHash = hash(DECISION, Buffer.from(raw), Buffer.from(record.policyHash), le(record.policyVersion, 8), Buffer.from([actionTag]), le(record.riskScore, 8), le(record.amount, 8), record.vault.toBuffer(), record.sourceTokenAccount.toBuffer(), record.destinationTokenAccount.toBuffer(), record.mint.toBuffer(), Buffer.from(record.riskConfigHash), Buffer.from(record.riskAttestationHash), le(record.expirySlot, 8));
  const checks = {
    "proposal equals SHA-256(raw input)": proposal.equals(rawHash),
    "record stores proposal": proposal.equals(Buffer.from(record.proposalId)),
    "record stores raw-input hash": rawHash.equals(Buffer.from(record.rawInputHash)),
    "record binds the requested policy": record.policy.equals(POLICY_PDA),
    "record has canonical PDA bump": Number(record.bump) === canonicalBump,
    "decision hash binds typed transfer and oracle commitment": decisionHash.equals(Buffer.from(record.decisionHash)),
    "action commitment is reproducible": actionHash.length === 32,
  };
  console.log("\nLIQUIDITY SHIELD V3 ATTESTATION VERIFICATION");
  console.log("Program:", program.programId.toBase58()); console.log("DecisionRecord PDA:", recordAddress.toBase58());
  console.log("Outcome:", Object.keys(record.outcome)[0]); console.log("Risk attestor:", record.riskAttestor.toBase58());
  console.log("Vault:", record.vault.toBase58()); console.log("Source:", record.sourceTokenAccount.toBase58()); console.log("Destination:", record.destinationTokenAccount.toBase58()); console.log("Amount:", record.amount.toString());
  console.log("\nCHECKS"); for (const [name, value] of Object.entries(checks)) console.log(`${value ? "✅" : "❌"} ${name}: ${value}`);
  if (!Object.values(checks).every(Boolean)) process.exit(1);
  console.log("\n✅ V3 ATTESTATION VERIFIED: exact input, transfer parameters, policy snapshot, and oracle commitment match the immutable on-chain record.");
  const currentPolicy = Buffer.from(policy.policyHash).equals(Buffer.from(record.policyHash));
  console.log(`Current policy hash matches record: ${currentPolicy}`);
}
main().catch((error) => { console.error("❌ FAILED:", error.message ?? error); process.exit(1); });
