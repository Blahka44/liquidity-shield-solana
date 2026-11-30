import * as anchor from "@coral-xyz/anchor";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import { assert } from "chai";
import { Buffer } from "buffer";
import {
  createMint,
  getAccount,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";

const idl = require("../target/idl/liquidity_shield_solana.json");

describe("liquidity_shield_solana policy controls", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = new Program(idl as Idl, provider) as any;
  const payer = (provider.wallet as any).payer as anchor.web3.Keypair;
  const oracle = anchor.web3.Keypair.generate();

  const [policy] = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("policy"), provider.wallet.publicKey.toBuffer()],
    program.programId,
  );
  const [vault] = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), policy.toBuffer()],
    program.programId,
  );
  const [vaultAuthority] = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("vault_authority"), vault.toBuffer()],
    program.programId,
  );

  let mint: anchor.web3.PublicKey;
  let source: anchor.web3.PublicKey;
  let destination: anchor.web3.PublicKey;

  const accounts = (decisionRecord: anchor.web3.PublicKey) => ({
    agent: provider.wallet.publicKey,
    riskOracle: oracle.publicKey,
    policy,
    vault,
    vaultAuthority,
    sourceTokenAccount: source,
    destinationTokenAccount: destination,
    decisionRecord,
    tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
    systemProgram: anchor.web3.SystemProgram.programId,
  });

  const recordPda = (n: number) => {
    const proposalId = Buffer.alloc(32, n);
    const [record] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("decision"), policy.toBuffer(), proposalId],
      program.programId,
    );
    return { proposalId, record };
  };

  const submit = async (
    n: number,
    risk: number,
    amount: number,
    destinationOverride?: anchor.web3.PublicKey,
    oracleSigner: anchor.web3.Keypair = oracle,
  ) => {
    const { proposalId, record } = recordPda(n);
    await program.methods
      .guardedTransfer(
        [...proposalId],
        new BN(risk),
        { move: {} },
        JSON.stringify({ intent: "test transfer", amount }),
        new BN(amount),
      )
      .accounts({
        ...accounts(record),
        destinationTokenAccount: destinationOverride ?? destination,
        riskOracle: oracleSigner.publicKey,
      })
      .signers([oracleSigner])
      .rpc();
    return record;
  };

  before(async () => {
    const sig = await provider.connection.requestAirdrop(
      oracle.publicKey,
      2 * anchor.web3.LAMPORTS_PER_SOL,
    );
    await provider.connection.confirmTransaction(sig, "confirmed");

    mint = await createMint(
      provider.connection, payer, provider.wallet.publicKey, null, 6,
    );
    source = (await getOrCreateAssociatedTokenAccount(
      provider.connection, payer, mint, vaultAuthority, true,
    )).address;
    destination = (await getOrCreateAssociatedTokenAccount(
      provider.connection, payer, mint, provider.wallet.publicKey,
    )).address;
    await mintTo(provider.connection, payer, mint, source, payer, 1_000n);
  });

  it("creates a vault and policy with a designated agent, oracle, mint and recipient", async () => {
    await program.methods
      .createPolicy(
        new BN(50), 0xffff, new BN(300), new BN(500),
        provider.wallet.publicKey, oracle.publicKey, mint, destination,
      )
      .accounts({
        authority: provider.wallet.publicKey,
        policy,
        systemProgram: anchor.web3.SystemProgram.programId,
      })
      .rpc();

    await program.methods.createVault().accounts({
      authority: provider.wallet.publicKey,
      policy,
      vault,
      vaultAuthority,
      sourceTokenAccount: source,
      systemProgram: anchor.web3.SystemProgram.programId,
    }).rpc();
  });

  it("rejects high-risk proposals without moving tokens", async () => {
    const record = await submit(1, 51, 10);
    const decision = await program.account.decisionRecord.fetch(record);
    const src = await getAccount(provider.connection, source);
    const dst = await getAccount(provider.connection, destination);
    assert.deepEqual(decision.outcome, { rejected: {} });
    assert.deepEqual(decision.rejectionReason, { riskThresholdExceeded: {} });
    assert.equal(src.amount.toString(), "1000");
    assert.equal(dst.amount.toString(), "0");
  });

  it("executes an approved transfer and records its actual parameters", async () => {
    const record = await submit(2, 25, 100);
    const decision = await program.account.decisionRecord.fetch(record);
    const src = await getAccount(provider.connection, source);
    const dst = await getAccount(provider.connection, destination);
    assert.deepEqual(decision.outcome, { executed: {} });
    assert.equal(decision.amount.toString(), "100");
    assert.equal(decision.destination.toBase58(), destination.toBase58());
    assert.equal(decision.mint.toBase58(), mint.toBase58());
    assert.equal(decision.riskOracle.toBase58(), oracle.publicKey.toBase58());
    assert.equal(src.amount.toString(), "900");
    assert.equal(dst.amount.toString(), "100");
  });

  it("rejects a transfer above the per-transaction cap", async () => {
    const record = await submit(3, 10, 301);
    const decision = await program.account.decisionRecord.fetch(record);
    assert.deepEqual(decision.outcome, { rejected: {} });
    assert.deepEqual(decision.rejectionReason, { transferLimitExceeded: {} });
  });

  it("rejects a destination that is not allowlisted", async () => {
    const other = (await getOrCreateAssociatedTokenAccount(
      provider.connection, payer, mint, payer.publicKey,
    )).address;
    const record = await submit(4, 10, 10, other);
    const decision = await program.account.decisionRecord.fetch(record);
    assert.deepEqual(decision.outcome, { rejected: {} });
    assert.deepEqual(decision.rejectionReason, { destinationNotAllowed: {} });
  });

  it("rejects a transaction co-signed by an untrusted oracle", async () => {
    const untrusted = anchor.web3.Keypair.generate();
    const sig = await provider.connection.requestAirdrop(
      untrusted.publicKey, anchor.web3.LAMPORTS_PER_SOL,
    );
    await provider.connection.confirmTransaction(sig, "confirmed");
    const record = await submit(5, 10, 10, undefined, untrusted);
    const decision = await program.account.decisionRecord.fetch(record);
    assert.deepEqual(decision.outcome, { rejected: {} });
    assert.deepEqual(decision.rejectionReason, { untrustedRiskOracle: {} });
  });

  it("rejects a transfer that exceeds the remaining daily budget", async () => {
    // 100 already spent above; the policy daily cap is 500.
    const record = await submit(6, 10, 401);
    const decision = await program.account.decisionRecord.fetch(record);
    assert.deepEqual(decision.outcome, { rejected: {} });
    assert.deepEqual(decision.rejectionReason, { dailyLimitExceeded: {} });
  });

  it("prevents replay of an already-used proposal id", async () => {
    let failed = false;
    try {
      await submit(2, 10, 10);
    } catch {
      failed = true;
    }
    assert.isTrue(failed);
  });
});
