import * as anchor from "@coral-xyz/anchor";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import { assert } from "chai";
import { Buffer } from "buffer";
import { createHash } from "crypto";
import { createMint, getAccount, getOrCreateAssociatedTokenAccount, mintTo, TOKEN_PROGRAM_ID } from "@solana/spl-token";

const idl = require("../target/idl/liquidity_shield_solana.json");
const ACTION_DOMAIN = Buffer.from("LIQUIDITY_SHIELD_ACTION_V1");
const CONFIG_DOMAIN = Buffer.from("LIQUIDITY_SHIELD_RISK_CONFIG_V1");
const MESSAGE_DOMAIN = Buffer.from("LIQUIDITY_SHIELD_RISK_MESSAGE_V1");

function sha256(...parts: Buffer[]) { const h = createHash("sha256"); for (const p of parts) h.update(p); return h.digest(); }
function le(value: BN | number, bytes: number) { let n = BigInt(value.toString()); const out = Buffer.alloc(bytes); for (let i = 0; i < bytes; i += 1) { out[i] = Number(n & 255n); n >>= 8n; } return out; }
function moveActionHash(raw: string) { return sha256(ACTION_DOMAIN, Buffer.from(raw), Buffer.from([1])); }

describe("liquidity_shield_solana V3", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = new Program(idl as Idl, provider) as any;
  const payer = (provider.wallet as any).payer as anchor.web3.Keypair;
  const oracle = anchor.web3.Keypair.generate();
  const [policy] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("policy"), provider.wallet.publicKey.toBuffer()], program.programId);
  const [keeperConfig] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("keeper"), policy.toBuffer()], program.programId);
  const [vault] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("vault"), policy.toBuffer()], program.programId);
  const [vaultAuthority] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("vault_authority"), vault.toBuffer()], program.programId);
  const [riskConfig] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("risk_config"), policy.toBuffer()], program.programId);
  const [spendWindow] = anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("spend_window"), policy.toBuffer()], program.programId);
  let mint: anchor.web3.PublicKey;
  let source: anchor.web3.PublicKey;
  let destination: anchor.web3.PublicKey;

  const decisionPda = (proposal: Buffer) => anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("decision"), policy.toBuffer(), proposal], program.programId)[0];
  const recipientPda = (destinationAddress: anchor.web3.PublicKey) => anchor.web3.PublicKey.findProgramAddressSync([Buffer.from("recipient"), policy.toBuffer(), destinationAddress.toBuffer()], program.programId)[0];

  async function riskProof(raw: string, risk: number, amount: number) {
    const proposal = sha256(Buffer.from(raw));
    const policyState = await program.account.policy.fetch(policy);
    const config = await program.account.riskConfig.fetch(riskConfig);
    const configHash = sha256(CONFIG_DOMAIN, policy.toBuffer(), oracle.publicKey.toBuffer(), le(config.maxTransferAmount, 8), le(config.maxWindowAmount, 8), le(config.windowSeconds, 8));
    const expiry = (await provider.connection.getSlot()) + 100;
    const message = sha256(MESSAGE_DOMAIN, program.programId.toBuffer(), policy.toBuffer(), le(policyState.version, 8), oracle.publicKey.toBuffer(), proposal, Buffer.from([1]), le(risk, 8), le(amount, 8), vault.toBuffer(), source.toBuffer(), destination.toBuffer(), mint.toBuffer(), le(expiry, 8), configHash);
    const ed25519 = anchor.web3.Ed25519Program.createInstructionWithPrivateKey({ privateKey: oracle.secretKey, message });
    return { proposal, expiry, ed25519 };
  }

  async function submit(raw: string, risk: number, amount: number, attachProof = true) {
    const proof = await riskProof(raw, risk, amount);
    const call = program.methods.guardedTransferV3([...proof.proposal], new BN(risk), { move: {} }, raw, [...moveActionHash(raw)], new BN(amount), new BN(proof.expiry)).accounts({
      agent: provider.wallet.publicKey, keeper: provider.wallet.publicKey, policy, keeperConfig, vault, vaultAuthority,
      sourceTokenAccount: source, destinationTokenAccount: destination, riskConfig, recipientConfig: recipientPda(destination),
      spendWindow, decisionRecordV3: decisionPda(proof.proposal), instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      tokenProgram: TOKEN_PROGRAM_ID, systemProgram: anchor.web3.SystemProgram.programId,
    });
    if (attachProof) call.preInstructions([proof.ed25519]);
    return call.rpc();
  }

  it("creates the V3 vault controls", async () => {
    await program.methods.createPolicy(new BN(50), 0xffff, provider.wallet.publicKey).accounts({ authority: provider.wallet.publicKey, policy, keeperConfig, systemProgram: anchor.web3.SystemProgram.programId }).rpc();
    mint = await createMint(provider.connection, payer, provider.wallet.publicKey, null, 6);
    source = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, vaultAuthority, true)).address;
    destination = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, provider.wallet.publicKey)).address;
    await mintTo(provider.connection, payer, mint, source, payer, 100n);
    await program.methods.createVault().accounts({ authority: provider.wallet.publicKey, policy, vault, vaultAuthority, sourceTokenAccount: source, systemProgram: anchor.web3.SystemProgram.programId }).rpc();
    await program.methods.configureRiskControls(oracle.publicKey, new BN(20), new BN(30), new BN(3600)).accounts({ authority: provider.wallet.publicKey, policy, riskConfig, systemProgram: anchor.web3.SystemProgram.programId }).rpc();
    await program.methods.setRecipient(destination, true).accounts({ authority: provider.wallet.publicKey, policy, recipientConfig: recipientPda(destination), systemProgram: anchor.web3.SystemProgram.programId }).rpc();
  });

  it("records a policy rejection and moves no tokens", async () => {
    await submit('{"intent":"blocked","riskScore":51}', 51, 10);
    const sourceState = await getAccount(provider.connection, source);
    const destinationState = await getAccount(provider.connection, destination);
    assert.equal(sourceState.amount.toString(), "100");
    assert.equal(destinationState.amount.toString(), "0");
  });

  it("rejects an unsigned proposal before it writes a record", async () => {
    try { await submit('{"intent":"unsigned","riskScore":25}', 25, 10, false); assert.fail("unsigned proposal accepted"); }
    catch (error) { assert.match(String(error), /MissingRiskAttestation|custom program error/i); }
  });

  it("executes only an oracle-attested capped transfer", async () => {
    const raw = '{"intent":"approved","riskScore":25}';
    await submit(raw, 25, 10);
    const sourceState = await getAccount(provider.connection, source);
    const destinationState = await getAccount(provider.connection, destination);
    assert.equal(sourceState.amount.toString(), "90");
    assert.equal(destinationState.amount.toString(), "10");
    const decision = await program.account.decisionRecordV3.fetch(decisionPda(sha256(Buffer.from(raw))));
    assert.deepEqual(decision.outcome, { executed: {} });
    assert.equal(decision.riskAttestor.toBase58(), oracle.publicKey.toBase58());
    assert.equal(decision.amount.toString(), "10");
  });

  it("records a rejection above the per-transfer cap", async () => {
    await submit('{"intent":"over transfer cap","riskScore":25}', 25, 21);
    const sourceState = await getAccount(provider.connection, source);
    const destinationState = await getAccount(provider.connection, destination);
    assert.equal(sourceState.amount.toString(), "90");
    assert.equal(destinationState.amount.toString(), "10");
  });

  it("records a rejection for a destination removed from the allowlist", async () => {
    await program.methods.setRecipient(destination, false).accounts({ authority: provider.wallet.publicKey, policy, recipientConfig: recipientPda(destination), systemProgram: anchor.web3.SystemProgram.programId }).rpc();
    await submit('{"intent":"unallowlisted recipient","riskScore":25}', 25, 10);
    await program.methods.setRecipient(destination, true).accounts({ authority: provider.wallet.publicKey, policy, recipientConfig: recipientPda(destination), systemProgram: anchor.web3.SystemProgram.programId }).rpc();
    const sourceState = await getAccount(provider.connection, source);
    const destinationState = await getAccount(provider.connection, destination);
    assert.equal(sourceState.amount.toString(), "90");
    assert.equal(destinationState.amount.toString(), "10");
  });

  it("enforces the rolling spend cap after an approved transfer", async () => {
    await submit('{"intent":"fills rolling allowance","riskScore":25}', 25, 20);
    await submit('{"intent":"exceeds rolling allowance","riskScore":25}', 25, 1);
    const sourceState = await getAccount(provider.connection, source);
    const destinationState = await getAccount(provider.connection, destination);
    assert.equal(sourceState.amount.toString(), "70");
    assert.equal(destinationState.amount.toString(), "30");
  });
});
