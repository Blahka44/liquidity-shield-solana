import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { createHash } from "crypto";
import * as fs from "fs";
import idlJson from "@/idl/liquidity_shield_solana.json";

export const PROGRAM_ID = new PublicKey(
  process.env.NEXT_PUBLIC_PROGRAM_ID ?? "7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH"
);
export const POLICY_PDA = new PublicKey(
  process.env.NEXT_PUBLIC_POLICY_PDA ?? "13MXV8HGqqWun5Mb7k84ew6c2mCPGFkGBDPSVeeJ5ujk"
);

export const DOMAINS = {
  ACTION: Buffer.from("LIQUIDITY_SHIELD_ACTION_V1"),
  CONFIG: Buffer.from("LIQUIDITY_SHIELD_RISK_CONFIG_V1"),
  MESSAGE: Buffer.from("LIQUIDITY_SHIELD_RISK_MESSAGE_V1"),
};

export const IDL: any = idlJson as any;

export function sha256(...parts: Buffer[]): Buffer {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

export function le(value: any, bytes: number): Buffer {
  let n: bigint;
  if (typeof value === "bigint") n = value;
  else if (anchor.BN.isBN(value)) n = BigInt(value.toString());
  else n = BigInt(value.toString());
  const out = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) {
    out[i] = Number(n & BigInt(255));
    n >>= BigInt(8);
  }
  return out;
}

export function loadKeypair(pathEnv: string, jsonEnv: string): Keypair {
  if (process.env[jsonEnv]) {
    return Keypair.fromSecretKey(
      Uint8Array.from(JSON.parse(process.env[jsonEnv] as string))
    );
  }
  const p = process.env[pathEnv];
  if (!p) throw new Error(`Missing ${pathEnv} or ${jsonEnv}`);
  const raw = fs.readFileSync(p, "utf8");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}

export function getConnection(): Connection {
  return new Connection(
    process.env.SOLANA_RPC ?? "https://api.devnet.solana.com",
    "confirmed"
  );
}

export function makeProgram(wallet: Keypair): { program: any; connection: Connection } {
  const connection = getConnection();
  const provider = new anchor.AnchorProvider(
    connection,
    new anchor.Wallet(wallet),
    { commitment: "confirmed" }
  );
  const program = new anchor.Program(IDL, provider) as any;
  return { program, connection };
}

export function derivePdas(policy: PublicKey) {
  const [keeperConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from("keeper"), policy.toBuffer()],
    PROGRAM_ID
  );
  const [vault] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), policy.toBuffer()],
    PROGRAM_ID
  );
  const [vaultAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault_authority"), vault.toBuffer()],
    PROGRAM_ID
  );
  const [riskConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from("risk_config"), policy.toBuffer()],
    PROGRAM_ID
  );
  const [spendWindow] = PublicKey.findProgramAddressSync(
    [Buffer.from("spend_window"), policy.toBuffer()],
    PROGRAM_ID
  );
  return { keeperConfig, vault, vaultAuthority, riskConfig, spendWindow };
}
