import { BN } from "@coral-xyz/anchor";
import {
  Keypair,
  PublicKey,
  Ed25519Program,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAccount } from "@solana/spl-token";
import { PROGRAM_ID, DOMAINS, sha256, le, makeProgram, derivePdas } from "@/lib/solana";

export async function submitGuardedTransfer(params: {
  keeper: Keypair;
  oracle: Keypair;
  policy: PublicKey;
  destination: PublicKey;
  rawInputJson: string;
  riskScore: number;
  amount: number;
}) {
  const { keeper, oracle, policy, destination, rawInputJson, riskScore, amount } = params;

  const rawBytes = Buffer.from(rawInputJson, "utf8");
  if (rawBytes.length > 260) {
    throw new Error(`rawInputJson too large: ${rawBytes.length} bytes > 260`);
  }

  const { program, connection } = makeProgram(keeper);
  const { keeperConfig, vault, vaultAuthority, riskConfig, spendWindow } = derivePdas(policy);

  const [policyAcc, vaultAcc, riskAcc] = await Promise.all([
    program.account.policy.fetch(policy),
    program.account.vault.fetch(vault),
    program.account.riskConfig.fetch(riskConfig),
  ]);

  if (!(riskAcc.riskAttestor as PublicKey).equals(oracle.publicKey)) {
    throw new Error(
      `Oracle pubkey ${oracle.publicKey.toBase58()} != on-chain riskAttestor ${(riskAcc.riskAttestor as PublicKey).toBase58()}`
    );
  }

  const [recipientConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from("recipient"), policy.toBuffer(), destination.toBuffer()],
    PROGRAM_ID
  );
  const recipientAcc = await program.account.recipientConfig
    .fetch(recipientConfig)
    .catch(() => null);
  if (!recipientAcc) {
    throw new Error(`Destination ${destination.toBase58()} is not allowlisted`);
  }

  const source = vaultAcc.sourceTokenAccount as PublicKey;
  const sourceToken = await getAccount(connection, source);
  const mint = sourceToken.mint;

  const proposalHash = sha256(rawBytes);
  const actionTag = 1;
  const actionHash = sha256(DOMAINS.ACTION, rawBytes, Buffer.from([actionTag]));

  const configHash = sha256(
    DOMAINS.CONFIG,
    policy.toBuffer(),
    oracle.publicKey.toBuffer(),
    le(riskAcc.maxTransferAmount, 8),
    le(riskAcc.maxWindowAmount, 8),
    le(riskAcc.windowSeconds, 8)
  );

  const slot = await connection.getSlot("confirmed");
  const expirySlot = slot + 100;

  const riskMessage = sha256(
    DOMAINS.MESSAGE,
    PROGRAM_ID.toBuffer(),
    policy.toBuffer(),
    le(policyAcc.version, 8),
    oracle.publicKey.toBuffer(),
    proposalHash,
    Buffer.from([actionTag]),
    le(riskScore, 8),
    le(amount, 8),
    vault.toBuffer(),
    source.toBuffer(),
    destination.toBuffer(),
    mint.toBuffer(),
    le(expirySlot, 8),
    configHash
  );

  const [decisionRecordV3] = PublicKey.findProgramAddressSync(
    [Buffer.from("decision"), policy.toBuffer(), proposalHash],
    PROGRAM_ID
  );

  const ed25519Ix = Ed25519Program.createInstructionWithPrivateKey({
    privateKey: oracle.secretKey,
    message: riskMessage,
  });

  const call = (program.methods as any)
    .guardedTransferV3(
      [...proposalHash],
      new BN(riskScore),
      { move: {} },
      rawInputJson,
      [...actionHash],
      new BN(amount),
      new BN(expirySlot)
    )
    .accounts({
      agent: keeper.publicKey,
      keeper: keeper.publicKey,
      policy,
      keeperConfig,
      vault,
      vaultAuthority,
      sourceTokenAccount: source,
      destinationTokenAccount: destination,
      riskConfig,
      recipientConfig,
      spendWindow,
      decisionRecordV3,
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .preInstructions([ed25519Ix]);

  const txSignature: string = await call.rpc();

  const record = await program.account.decisionRecordV3.fetch(decisionRecordV3);
  const outcome = "executed" in record.outcome ? "EXECUTED" : "REJECTED";

  // NOTE: do NOT return `connection` — it contains circular WebSocket refs
  // and would break NextResponse.json().
  return {
    txSignature,
    explorer: `https://explorer.solana.com/tx/${txSignature}?cluster=devnet`,
    recordExplorer: `https://explorer.solana.com/address/${decisionRecordV3.toBase58()}?cluster=devnet`,
    decisionRecord: decisionRecordV3.toBase58(),
    outcome,
    proposalHashHex: proposalHash.toString("hex"),
    raw: rawInputJson,
    riskScore,
    amount,
    destination: destination.toBase58(),
    expirySlot,
  };
}