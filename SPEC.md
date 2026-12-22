# SPEC.md — Live Devnet Relayer + Frontend

## Program
- Program ID: 7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH
- Network: devnet
- IDL: target/idl/liquidity_shield_solana.json
- Reference client: scripts/devnet_demo.ts (mirror exactly)
- Method: guardedTransferV3 (Rust: guarded_transfer_v3)

## Live Devnet state
- Wallet / authority / keeper / agent: 5nHPz555oxFxPt4TeoJW8ya8V8WzU8NqAiX9dM6M8qBJ
- Policy PDA: 13MXV8HGqqWun5Mb7k84ew6c2mCPGFkGBDPSVeeJ5ujk
- KeeperConfig: 6e8pdvAb7MBe98hAmewnzuuLnCry5f9M3oVNViFNmehK
- Vault: BWq1GUxauBupxCfEYJ3Gua6Qp3HSXLP9pxmAXJaVzT8h
- Vault authority: Br54sHCtFaca9mJzYxf4HhKMX49HnxwmNVGEJ49obtg9
- Source token account: CQaC5K5YR6q6sP7rwE5gKstx3mi3fHiUrysf6Bhq6Crc (balance 340)
- Mint: HA9v8VR81qPt7myo2nFMFTd7LSADnhCKB1r4vFUsq6hc
- Destination ATA: 5Goyg1D7uhGuvZUXBWnYm4zVaoV7XAkGvoS1XG6y48Ky (balance 60)
- RecipientConfig: 4LG83fi1evJuyzQ2ot2jKoxa6yuXmWCHair7Dn7L6mSi (allowed = true)
- RiskConfig: 99Ln4wvrQNbcsqQnzaLk2ERLH4VBNYVqiESMBjgJe9Mt
- Risk attestor: DYhyRw1tNhs2nj1PCN4phezazqTNfnc8nHVc4iBnaos5
- SpendWindow: CWL9ySZd6xkQ9WA91onzA3EdXe6qAJgU2ssmRCt8PUqU

## Live limits
- policy.version = 2
- policy.maxRiskScore = 50
- allowedActions = 65535 (all)
- maxTransferAmount = 20
- maxWindowAmount = 30
- windowSeconds = 3600
- spendWindow.amountSpent = 10

## Keypairs (local)
- Keeper / agent: ~/.config/solana/id.json
- Risk oracle: ~/.config/solana/liquidity-shield-risk-oracle.json
- Oracle pubkey must equal DYhyRw1tNhs2nj1PCN4phezazqTNfnc8nHVc4iBnaos5

## Relayer rules
- Build proposalHash = sha256(rawInputJson)
- Build actionHash = sha256("LIQUIDITY_SHIELD_ACTION_V1" || raw || [1]) for Move
- Build riskConfigHash exactly as scripts/devnet_demo.ts
- Build riskMessageHash exactly as scripts/devnet_demo.ts
- expirySlot = currentSlot + 100
- Pre-instruction: Ed25519Program.createInstructionWithPrivateKey(oracle, riskMessageHash)
- Call guardedTransferV3 with:
  proposalHash, riskScore, { move: {} }, rawInputJson, actionHash, amount, expirySlot
- Accounts: agent, keeper, policy, keeperConfig, vault, vaultAuthority,
  sourceTokenAccount, destinationTokenAccount, riskConfig, recipientConfig,
  spendWindow, decisionRecordV3, instructions, tokenProgram, systemProgram
- decisionRecordV3 PDA: [b"decision", policy, proposalHash]
- Outcome: program returns Ok for both Executed and Rejected.
  Rejected still writes a real DecisionRecordV3 with outcome Rejected.

## Env
- SOLANA_RPC=https://api.devnet.solana.com
- KEEPER_KEYPAIR_PATH=/home/abuchi/.config/solana/id.json
- RISK_ORACLE_KEYPAIR_PATH=/home/abuchi/.config/solana/liquidity-shield-risk-oracle.json
- NEXT_PUBLIC_POLICY_PDA=13MXV8HGqqWun5Mb7k84ew6c2mCPGFkGBDPSVeeJ5ujk
- NEXT_PUBLIC_PROGRAM_ID=7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH
