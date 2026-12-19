import * as anchor from "@coral-xyz/anchor";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import { Buffer } from "buffer";
import { createHash, randomBytes } from "crypto";
import { readFileSync } from "fs";
import { getAccount, getOrCreateAssociatedTokenAccount, TOKEN_PROGRAM_ID } from "@solana/spl-token";

const idl = require("../target/idl/liquidity_shield_solana.json");
const PROGRAM = new anchor.web3.PublicKey("7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH");
const ACTION = Buffer.from("LIQUIDITY_SHIELD_ACTION_V1");
const CONFIG = Buffer.from("LIQUIDITY_SHIELD_RISK_CONFIG_V1");
const MESSAGE = Buffer.from("LIQUIDITY_SHIELD_RISK_MESSAGE_V1");
function hash(...parts: Buffer[]) { const h = createHash("sha256"); for (const p of parts) h.update(p); return h.digest(); }
function le(value: BN | number, bytes: number) { let n = BigInt(value.toString()); const out = Buffer.alloc(bytes); for (let i = 0; i < bytes; i += 1) { out[i] = Number(n & 255n); n >>= 8n; } return out; }
function explorer(value: string | anchor.web3.PublicKey) { return `https://explorer.solana.com/address/${value.toString()}?cluster=devnet`; }
function tx(value: string) { return `https://explorer.solana.com/tx/${value}?cluster=devnet`; }

async function main() {
  const provider = anchor.AnchorProvider.env(); anchor.setProvider(provider);
  const program = new Program(idl as Idl, provider) as any;
  if (!program.programId.equals(PROGRAM)) throw new Error("IDL program ID does not match Liquidity Shield Devnet program.");
  const payer = (provider.wallet as any).payer as anchor.web3.Keypair;
  const oraclePath = process.env.RISK_ORACLE_KEYPAIR ?? `${process.env.HOME}/.config/solana/liquidity-shield-risk-oracle.json`;
  const oracle = anchor.web3.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(oraclePath, "utf8"))));
  const [policy] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("policy"), provider.wallet.publicKey.toBuffer()], program.programId);
  const [keeperConfig] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("keeper"), policy.toBuffer()], program.programId);
  const [vault] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("vault"), policy.toBuffer()], program.programId);
  const [vaultAuthority] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("vault_authority"), vault.toBuffer()], program.programId);
  const [riskConfig] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("risk_config"), policy.toBuffer()], program.programId);
  const [spendWindow] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("spend_window"), policy.toBuffer()], program.programId);
  const vaultState = await program.account.vault.fetch(vault);
  const source = vaultState.sourceTokenAccount as anchor.web3.PublicKey;
  const mint = (await getAccount(provider.connection, source)).mint;
  const destination = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, provider.wallet.publicKey)).address;
  const [recipientConfig] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("recipient"), policy.toBuffer(), destination.toBuffer()], program.programId);
  const controlTx = await program.methods.configureRiskControls(oracle.publicKey, new BN(20), new BN(30), new BN(3600)).accounts({ authority: provider.wallet.publicKey, policy, riskConfig, systemProgram: anchor.web3.SystemProgram.programId }).rpc();
  const allowTx = await program.methods.setRecipient(destination, true).accounts({ authority: provider.wallet.publicKey, policy, recipientConfig, systemProgram: anchor.web3.SystemProgram.programId }).rpc();

  async function submit(intent: string, risk: number) {
    const raw = JSON.stringify({ demo: "liquidity-shield-v3", nonce: randomBytes(16).toString("hex"), intent, amount: 10, riskScore: risk });
    const proposal = hash(Buffer.from(raw)); const policyState = await program.account.policy.fetch(policy); const config = await program.account.riskConfig.fetch(riskConfig);
    const configHash = hash(CONFIG, policy.toBuffer(), oracle.publicKey.toBuffer(), le(config.maxTransferAmount, 8), le(config.maxWindowAmount, 8), le(config.windowSeconds, 8));
    const expiry = (await provider.connection.getSlot()) + 100;
    const message = hash(MESSAGE, program.programId.toBuffer(), policy.toBuffer(), le(policyState.version, 8), oracle.publicKey.toBuffer(), proposal, Buffer.from([1]), le(risk, 8), le(10, 8), vault.toBuffer(), source.toBuffer(), destination.toBuffer(), mint.toBuffer(), le(expiry, 8), configHash);
    const [record] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("decision"), policy.toBuffer(), proposal], program.programId);
    const signature = await program.methods.guardedTransferV3([...proposal], new BN(risk), { move: {} }, raw, [...hash(ACTION, Buffer.from(raw), Buffer.from([1]))], new BN(10), new BN(expiry)).accounts({ agent: provider.wallet.publicKey, keeper: provider.wallet.publicKey, policy, keeperConfig, vault, vaultAuthority, sourceTokenAccount: source, destinationTokenAccount: destination, riskConfig, recipientConfig, spendWindow, decisionRecordV3: record, instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: anchor.web3.SystemProgram.programId }).preInstructions([anchor.web3.Ed25519Program.createInstructionWithPrivateKey({ privateKey: oracle.secretKey, message })]).rpc();
    return { raw, proposal, record, signature };
  }
  const rejected = await submit("blocked move", 51); const executed = await submit("approved move", 25);
  const [sourceState, destinationState] = await Promise.all([getAccount(provider.connection, source), getAccount(provider.connection, destination)]);
  console.log("Program:", explorer(program.programId)); console.log("Policy:", explorer(policy)); console.log("Risk attestor:", oracle.publicKey.toBase58());
  console.log("Configured risk controls:", tx(controlTx)); console.log("Allowlisted recipient:", tx(allowTx));
  console.log("REJECTED record:", explorer(rejected.record)); console.log("REJECTED transaction:", tx(rejected.signature)); console.log("REJECTED proposal hash:", rejected.proposal.toString("hex")); console.log("REJECTED raw input:", rejected.raw);
  console.log("EXECUTED record:", explorer(executed.record)); console.log("EXECUTED transaction:", tx(executed.signature)); console.log("EXECUTED proposal hash:", executed.proposal.toString("hex")); console.log("EXECUTED raw input:", executed.raw);
  console.log("Balances — vault:", sourceState.amount.toString(), "destination:", destinationState.amount.toString());
}
main().catch((error) => { console.error(error); process.exit(1); });
