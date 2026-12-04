import * as anchor from "@coral-xyz/anchor";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import { assert } from "chai";
import { Buffer } from "buffer";
import { createHash } from "crypto";
import {
  createMint,
  getAccount,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";

const idl = require("../target/idl/liquidity_shield_solana.json");

const ACTION_HASH_DOMAIN = Buffer.from("LIQUIDITY_SHIELD_ACTION_V1");
const DECISION_HASH_DOMAIN_V2 = Buffer.from("LIQUIDITY_SHIELD_DECISION_V2");

function sha256(...parts: Buffer[]): Buffer {
  const hash = createHash("sha256");

  for (const part of parts) {
    hash.update(part);
  }

  return hash.digest();
}

// Must exactly match Rust:
// SHA-256("LIQUIDITY_SHIELD_ACTION_V1" || raw_input_json || action_tag)
function moveActionHash(rawInputJson: string): Buffer {
  return sha256(
    ACTION_HASH_DOMAIN,
    Buffer.from(rawInputJson, "utf8"),
    Buffer.from([1]), // ActionType::Move
  );
}

function littleEndian(value: BN | number, bytes: number): Buffer {
  let remaining = BigInt(value.toString());
  const output = Buffer.alloc(bytes);

  for (let index = 0; index < bytes; index += 1) {
    output[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }

  return output;
}

function moveDecisionHashV2(
  rawInputJson: string,
  policyState: any,
  riskScore: BN,
  amount: BN,
  vaultAddress: anchor.web3.PublicKey,
  source: anchor.web3.PublicKey,
  destination: anchor.web3.PublicKey,
  mint: anchor.web3.PublicKey,
): Buffer {
  return sha256(
    DECISION_HASH_DOMAIN_V2,
    Buffer.from(rawInputJson, "utf8"),
    Buffer.from(policyState.policyHash),
    littleEndian(policyState.version, 8),
    Buffer.from([1]), // ActionType::Move
    littleEndian(riskScore, 8),
    littleEndian(amount, 8),
    vaultAddress.toBuffer(),
    source.toBuffer(),
    destination.toBuffer(),
    mint.toBuffer(),
  );
}

describe("liquidity_shield_solana", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = new Program(idl as Idl, provider) as any;
  const payer = (provider.wallet as any).payer as anchor.web3.Keypair;

  const [policy] = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("policy"), provider.wallet.publicKey.toBuffer()],
    program.programId,
  );

  const [keeperConfig] = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("keeper"), policy.toBuffer()],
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

  let sourceTokenAccount: anchor.web3.PublicKey;
  let destinationTokenAccount: anchor.web3.PublicKey;
  let mint: anchor.web3.PublicKey;

  function decisionPda(proposalHash: Buffer): anchor.web3.PublicKey {
    return anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("decision"), policy.toBuffer(), proposalHash],
      program.programId,
    )[0];
  }

  it("creates a policy, keeper configuration, and vault path", async () => {
    await program.methods
      .createPolicy(
        new BN(50),
        0xffff,
        provider.wallet.publicKey,
      )
      .accounts({
        authority: provider.wallet.publicKey,
        policy,
        keeperConfig,
        systemProgram: anchor.web3.SystemProgram.programId,
      })
      .rpc();

    mint = await createMint(
      provider.connection,
      payer,
      provider.wallet.publicKey,
      null,
      6,
    );

    sourceTokenAccount = (
      await getOrCreateAssociatedTokenAccount(
        provider.connection,
        payer,
        mint,
        vaultAuthority,
        true,
      )
    ).address;

    destinationTokenAccount = (
      await getOrCreateAssociatedTokenAccount(
        provider.connection,
        payer,
        mint,
        provider.wallet.publicKey,
      )
    ).address;

    await mintTo(
      provider.connection,
      payer,
      mint,
      sourceTokenAccount,
      payer,
      100n,
    );

    await program.methods
      .createVault()
      .accounts({
        authority: provider.wallet.publicKey,
        policy,
        vault,
        vaultAuthority,
        sourceTokenAccount,
        systemProgram: anchor.web3.SystemProgram.programId,
      })
      .rpc();
  });

  it("blocks a non-keeper before it can write a decision", async () => {
    const rawInputJson =
      '{"intent":"unauthorized move","amount":10,"riskScore":25}';
    const proposalHash = sha256(Buffer.from(rawInputJson, "utf8"));
    const unauthorizedKeeper = anchor.web3.Keypair.generate();

    try {
      await program.methods
        .guardedTransfer(
          [...proposalHash],
          new BN(25),
          { move: {} },
          rawInputJson,
          [...moveActionHash(rawInputJson)],
          new BN(10),
        )
        .accounts({
          agent: provider.wallet.publicKey,
          keeper: unauthorizedKeeper.publicKey,
          policy,
          keeperConfig,
          vault,
          vaultAuthority,
          sourceTokenAccount,
          destinationTokenAccount,
        decisionRecordV2: decisionPda(proposalHash),
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: anchor.web3.SystemProgram.programId,
        })
        .signers([unauthorizedKeeper])
        .rpc();

      assert.fail("Expected UnauthorizedKeeper failure");
    } catch (error) {
      assert.include(error.toString(), "UnauthorizedKeeper");
    }
  });

  it("records REJECTED and moves no tokens when policy rejects", async () => {
    const rawInputJson =
      '{"intent":"blocked move","amount":10,"riskScore":51}';
    const proposalHash = sha256(Buffer.from(rawInputJson, "utf8"));
    const decisionRecord = decisionPda(proposalHash);

    await program.methods
      .guardedTransfer(
        [...proposalHash],
        new BN(51),
        { move: {} },
        rawInputJson,
        [...moveActionHash(rawInputJson)],
        new BN(10),
      )
      .accounts({
        agent: provider.wallet.publicKey,
        keeper: provider.wallet.publicKey,
        policy,
        keeperConfig,
        vault,
        vaultAuthority,
        sourceTokenAccount,
        destinationTokenAccount,
        decisionRecordV2: decisionRecord,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: anchor.web3.SystemProgram.programId,
      })
      .rpc();

    const decision = await program.account.decisionRecordV2.fetch(decisionRecord);
    const source = await getAccount(provider.connection, sourceTokenAccount);
    const destination = await getAccount(
      provider.connection,
      destinationTokenAccount,
    );

    assert.deepEqual(decision.outcome, { rejected: {} });
    assert.equal(decision.riskScore.toString(), "51");
    assert.equal(decision.policyVersion.toString(), "1");
    assert.equal(decision.vault.toBase58(), vault.toBase58());
    assert.equal(
      decision.sourceTokenAccount.toBase58(),
      sourceTokenAccount.toBase58(),
    );
    assert.equal(
      decision.destinationTokenAccount.toBase58(),
      destinationTokenAccount.toBase58(),
    );
    assert.equal(decision.mint.toBase58(), mint.toBase58());
    assert.equal(decision.amount.toString(), "10");
    assert.deepEqual(
      Buffer.from(decision.proposalId),
      proposalHash,
      "DecisionRecord must store the canonical proposal hash",
    );
    assert.equal(source.amount.toString(), "100");
    assert.equal(destination.amount.toString(), "0");
  });

  it("records EXECUTED only after a keeper-authorized transfer", async () => {
    const rawInputJson =
      '{"intent":"approved move","amount":10,"riskScore":25}';
    const proposalHash = sha256(Buffer.from(rawInputJson, "utf8"));
    const decisionRecord = decisionPda(proposalHash);

    await program.methods
      .guardedTransfer(
        [...proposalHash],
        new BN(25),
        { move: {} },
        rawInputJson,
        [...moveActionHash(rawInputJson)],
        new BN(10),
      )
      .accounts({
        agent: provider.wallet.publicKey,
        keeper: provider.wallet.publicKey,
        policy,
        keeperConfig,
        vault,
        vaultAuthority,
        sourceTokenAccount,
        destinationTokenAccount,
        decisionRecordV2: decisionRecord,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: anchor.web3.SystemProgram.programId,
      })
      .rpc();

    const decision = await program.account.decisionRecordV2.fetch(decisionRecord);
    const source = await getAccount(provider.connection, sourceTokenAccount);
    const destination = await getAccount(
      provider.connection,
      destinationTokenAccount,
    );

    assert.deepEqual(decision.outcome, { executed: {} });
    assert.equal(decision.riskScore.toString(), "25");
    assert.equal(decision.policyVersion.toString(), "1");
    assert.equal(decision.vault.toBase58(), vault.toBase58());
    assert.equal(
      decision.sourceTokenAccount.toBase58(),
      sourceTokenAccount.toBase58(),
    );
    assert.equal(
      decision.destinationTokenAccount.toBase58(),
      destinationTokenAccount.toBase58(),
    );
    assert.equal(decision.mint.toBase58(), mint.toBase58());
    assert.equal(decision.amount.toString(), "10");

    const policyState = await program.account.policy.fetch(policy);
    const committedHash = moveDecisionHashV2(
      rawInputJson,
      policyState,
      new BN(25),
      new BN(10),
      vault,
      sourceTokenAccount,
      destinationTokenAccount,
      mint,
    );
    const tamperedAmountHash = moveDecisionHashV2(
      rawInputJson,
      policyState,
      new BN(25),
      new BN(11),
      vault,
      sourceTokenAccount,
      destinationTokenAccount,
      mint,
    );

    assert.deepEqual(Buffer.from(decision.decisionHash), committedHash);
    assert.notDeepEqual(
      Buffer.from(decision.decisionHash),
      tamperedAmountHash,
      "decision hash must change if the actual transfer amount changes",
    );
    assert.equal(source.amount.toString(), "90");
    assert.equal(destination.amount.toString(), "10");
  });

  it("prevents replay of the exact same proposal hash", async () => {
    const rawInputJson =
      '{"intent":"approved move","amount":10,"riskScore":25}';
    const proposalHash = sha256(Buffer.from(rawInputJson, "utf8"));

    try {
      await program.methods
        .guardedTransfer(
          [...proposalHash],
          new BN(25),
          { move: {} },
          rawInputJson,
          [...moveActionHash(rawInputJson)],
          new BN(10),
        )
        .accounts({
          agent: provider.wallet.publicKey,
          keeper: provider.wallet.publicKey,
          policy,
          keeperConfig,
          vault,
          vaultAuthority,
          sourceTokenAccount,
          destinationTokenAccount,
          decisionRecordV2: decisionPda(proposalHash),
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: anchor.web3.SystemProgram.programId,
        })
        .rpc();

      assert.fail("Expected replay attempt to fail");
    } catch (error) {
      assert.match(
        error.toString(),
        /already in use|AccountAlreadyInitialized|custom program error/i,
      );
    }
  });
});
