use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    sysvar::instructions::{load_current_index_checked, load_instruction_at_checked},
};
use anchor_spl::token::{self, Token, TokenAccount, Transfer};
use sha2::{Digest, Sha256};

declare_id!("7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH");

const POLICY_HASH_DOMAIN: &[u8] = b"LIQUIDITY_SHIELD_POLICY_V1";
const ACTION_HASH_DOMAIN: &[u8] = b"LIQUIDITY_SHIELD_ACTION_V1";
// Versioned separately from the policy and action commitments because this
// commitment binds the exact SPL Token transfer accounts and amount.
const DECISION_HASH_DOMAIN_V2: &[u8] = b"LIQUIDITY_SHIELD_DECISION_V2";
const RISK_CONFIG_HASH_DOMAIN: &[u8] = b"LIQUIDITY_SHIELD_RISK_CONFIG_V1";
const RISK_MESSAGE_DOMAIN: &[u8] = b"LIQUIDITY_SHIELD_RISK_MESSAGE_V1";
const DECISION_HASH_DOMAIN_V3: &[u8] = b"LIQUIDITY_SHIELD_DECISION_V3";
// Ed25519SigVerify111111111111111111111111111. Stored as bytes so this
// compiles against both the old and Solana-4 modular SDK re-exports.
const ED25519_PROGRAM_ID: [u8; 32] = [3, 125, 70, 214, 124, 147, 251, 190, 18, 249, 66, 143, 131, 141, 64, 255, 5, 112, 116, 73, 39, 244, 138, 100, 252, 202, 112, 68, 128, 0, 0, 0];

#[program]
pub mod liquidity_shield_solana {
    use super::*;

    pub fn create_policy(
        ctx: Context<CreatePolicy>,
        max_risk_score: u64,
        allowed_actions: u16,
        keeper: Pubkey,
    ) -> Result<()> {
        validate_policy(max_risk_score, allowed_actions)?;
        validate_keeper(keeper)?;

        let policy = &mut ctx.accounts.policy;
        policy.authority = ctx.accounts.authority.key();
        policy.version = 1;
        policy.max_risk_score = max_risk_score;
        policy.allowed_actions = allowed_actions;
        policy.bump = ctx.bumps.policy;
        policy.policy_hash = hash_policy(policy);

        let keeper_config = &mut ctx.accounts.keeper_config;
        keeper_config.policy = policy.key();
        keeper_config.keeper = keeper;
        keeper_config.bump = ctx.bumps.keeper_config;

        Ok(())
    }

    pub fn update_policy(
        ctx: Context<UpdatePolicy>,
        max_risk_score: u64,
        allowed_actions: u16,
    ) -> Result<()> {
        validate_policy(max_risk_score, allowed_actions)?;

        let policy = &mut ctx.accounts.policy;
        policy.version = policy
            .version
            .checked_add(1)
            .ok_or(ErrorCode::PolicyVersionOverflow)?;
        policy.max_risk_score = max_risk_score;
        policy.allowed_actions = allowed_actions;
        policy.policy_hash = hash_policy(policy);

        Ok(())
    }

    // Creates or rotates the account authorized to submit guarded decisions.
    pub fn set_keeper(ctx: Context<SetKeeper>, keeper: Pubkey) -> Result<()> {
        validate_keeper(keeper)?;

        let keeper_config = &mut ctx.accounts.keeper_config;
        keeper_config.policy = ctx.accounts.policy.key();
        keeper_config.keeper = keeper;
        keeper_config.bump = ctx.bumps.keeper_config;

        Ok(())
    }

    // Registers an SPL Token account owned by the vault-authority PDA.
    pub fn create_vault(ctx: Context<CreateVault>) -> Result<()> {
        require_keys_eq!(
            ctx.accounts.source_token_account.owner,
            ctx.accounts.vault_authority.key(),
            ErrorCode::WrongVaultAuthority
        );

        let vault = &mut ctx.accounts.vault;
        vault.policy = ctx.accounts.policy.key();
        vault.source_token_account = ctx.accounts.source_token_account.key();
        vault.authority_bump = ctx.bumps.vault_authority;

        Ok(())
    }

    // The policy authority chooses a distinct risk attestor and strict
    // mechanical limits. The attestor must sign every V3 transfer proposal.
    pub fn configure_risk_controls(
        ctx: Context<ConfigureRiskControls>,
        risk_attestor: Pubkey,
        max_transfer_amount: u64,
        max_window_amount: u64,
        window_seconds: i64,
    ) -> Result<()> {
        require!(risk_attestor != Pubkey::default(), ErrorCode::InvalidRiskAttestor);
        require!(max_transfer_amount > 0, ErrorCode::InvalidTransferLimit);
        require!(max_window_amount >= max_transfer_amount, ErrorCode::InvalidWindowLimit);
        require!(window_seconds > 0, ErrorCode::InvalidWindowDuration);

        let config = &mut ctx.accounts.risk_config;
        config.policy = ctx.accounts.policy.key();
        config.risk_attestor = risk_attestor;
        config.max_transfer_amount = max_transfer_amount;
        config.max_window_amount = max_window_amount;
        config.window_seconds = window_seconds;
        config.bump = ctx.bumps.risk_config;
        Ok(())
    }

    // Recipient configurations are explicit PDAs. Setting allowed=false is a
    // reversible deny entry; no historical account is closed or erased.
    pub fn set_recipient(
        ctx: Context<SetRecipient>,
        destination: Pubkey,
        allowed: bool,
    ) -> Result<()> {
        let recipient = &mut ctx.accounts.recipient_config;
        recipient.policy = ctx.accounts.policy.key();
        recipient.destination = destination;
        recipient.allowed = allowed;
        recipient.bump = ctx.bumps.recipient_config;
        Ok(())
    }

    // Sole guarded transfer path. Both agent and authorized keeper sign.
    // Policy rejection writes an immutable record and returns Ok, so the
    // rejection attestation is not rolled back.
    pub fn guarded_transfer(
        ctx: Context<GuardedTransfer>,
        proposal_hash: [u8; 32],
        risk_score: u64,
        action: ActionType,
        raw_input_json: String,
        provided_action_hash: [u8; 32],
        amount: u64,
    ) -> Result<()> {
        // V2 is deliberately disabled after the V3 upgrade. Leaving it live
        // would provide a bypass around oracle and mechanical controls.
        return err!(ErrorCode::LegacyGuardDisabled);

        require!(
            !raw_input_json.is_empty(),
            ErrorCode::EmptyRawInput
        );

        let policy = &ctx.accounts.policy;

        // A [u8; 32] cannot literally be empty. All-zero is invalid here.
        require!(
            policy.policy_hash.iter().any(|byte| *byte != 0),
            ErrorCode::InvalidPolicyHash
        );

        let raw_input_hash = sha256(&[raw_input_json.as_bytes()]);

        // Replay protection: the PDA is tied to the SHA-256 of the exact
        // submitted raw intent. The same proposal cannot create a second PDA.
        require!(
            proposal_hash == raw_input_hash,
            ErrorCode::ProposalHashMismatch
        );

        // Binds the declared action to the exact off-chain intent bytes.
        let expected_action_hash = hash_action(&raw_input_json, action);
        require!(
            provided_action_hash == expected_action_hash,
            ErrorCode::ActionHashMismatch
        );

        // Public, independently reproducible commitment to both the AI input
        // and the actual transfer requested by this instruction. Raw JSON is
        // opaque context; auditors must rely on these typed fields for the
        // transfer that the program was asked to execute.
        let decision_hash = hash_decision_v2(
            &raw_input_json,
            policy,
            action,
            risk_score,
            amount,
            ctx.accounts.vault.key(),
            ctx.accounts.source_token_account.key(),
            ctx.accounts.destination_token_account.key(),
            ctx.accounts.source_token_account.mint,
        );

        let approved = risk_score <= 100
            && risk_score <= policy.max_risk_score
            && policy.allows(action)?
            && action.supports_transfer()
            && amount > 0;

        if !approved {
            write_decision(
                &mut ctx.accounts.decision_record_v2,
                policy.key(),
                ctx.accounts.agent.key(),
                proposal_hash,
                risk_score,
                action,
                raw_input_hash,
                decision_hash,
                policy.policy_hash,
                policy.version,
                ctx.accounts.vault.key(),
                ctx.accounts.source_token_account.key(),
                ctx.accounts.destination_token_account.key(),
                ctx.accounts.source_token_account.mint,
                amount,
                Outcome::Rejected,
                ctx.bumps.decision_record_v2,
            )?;

            emit!(DecisionAttested {
                decision_record: ctx.accounts.decision_record_v2.key(),
                outcome: Outcome::Rejected,
                decision_hash,
            });

            return Ok(());
        }

        let vault_key = ctx.accounts.vault.key();
        let authority_bump = [ctx.accounts.vault.authority_bump];
        let signer_seeds: &[&[u8]] = &[
            b"vault_authority",
            vault_key.as_ref(),
            &authority_bump,
        ];

        let transfer_accounts = Transfer {
            from: ctx.accounts.source_token_account.to_account_info(),
            to: ctx.accounts.destination_token_account.to_account_info(),
            authority: ctx.accounts.vault_authority.to_account_info(),
        };

        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                transfer_accounts,
                &[signer_seeds],
            ),
            amount,
        )?;

        write_decision(
            &mut ctx.accounts.decision_record_v2,
            policy.key(),
            ctx.accounts.agent.key(),
            proposal_hash,
            risk_score,
            action,
            raw_input_hash,
            decision_hash,
            policy.policy_hash,
            policy.version,
            ctx.accounts.vault.key(),
            ctx.accounts.source_token_account.key(),
            ctx.accounts.destination_token_account.key(),
            ctx.accounts.source_token_account.mint,
            amount,
            Outcome::Executed,
            ctx.bumps.decision_record_v2,
        )?;

        emit!(DecisionAttested {
            decision_record: ctx.accounts.decision_record_v2.key(),
            outcome: Outcome::Executed,
            decision_hash,
        });

        Ok(())
    }

    // V3 is the sole live vault-transfer path. It requires a keeper, an
    // adjacent Ed25519 risk-attestor proof, an allowlisted destination, and
    // both per-transfer and rolling-window limits before its Token CPI.
    #[allow(clippy::too_many_arguments)]
    pub fn guarded_transfer_v3(
        ctx: Context<GuardedTransferV3>,
        proposal_hash: [u8; 32],
        risk_score: u64,
        action: ActionType,
        raw_input_json: String,
        provided_action_hash: [u8; 32],
        amount: u64,
        expiry_slot: u64,
    ) -> Result<()> {
        require!(!raw_input_json.is_empty(), ErrorCode::EmptyRawInput);
        let policy = &ctx.accounts.policy;
        let config = &ctx.accounts.risk_config;
        require!(policy.policy_hash.iter().any(|byte| *byte != 0), ErrorCode::InvalidPolicyHash);

        let raw_input_hash = sha256(&[raw_input_json.as_bytes()]);
        require!(proposal_hash == raw_input_hash, ErrorCode::ProposalHashMismatch);
        require!(provided_action_hash == hash_action(&raw_input_json, action), ErrorCode::ActionHashMismatch);

        let clock = Clock::get()?;
        require!(expiry_slot >= clock.slot, ErrorCode::RiskAttestationExpired);
        let risk_config_hash = hash_risk_config(config);
        let risk_message_hash = hash_risk_message(
            ctx.program_id,
            policy.key(),
            policy,
            config,
            proposal_hash,
            action,
            risk_score,
            amount,
            ctx.accounts.vault.key(),
            ctx.accounts.source_token_account.key(),
            ctx.accounts.destination_token_account.key(),
            ctx.accounts.source_token_account.mint,
            expiry_slot,
            risk_config_hash,
        );
        verify_preceding_ed25519(
            &ctx.accounts.instructions.to_account_info(),
            config.risk_attestor,
            &risk_message_hash,
        )?;

        let window = &mut ctx.accounts.spend_window;
        if window.policy == Pubkey::default() {
            window.policy = policy.key();
            window.window_start = clock.unix_timestamp;
            window.amount_spent = 0;
            window.bump = ctx.bumps.spend_window;
        }
        require_keys_eq!(window.policy, policy.key(), ErrorCode::SpendWindowPolicyMismatch);
        let window_end = window.window_start.checked_add(config.window_seconds).ok_or(ErrorCode::WindowTimestampOverflow)?;
        let current_spend = if clock.unix_timestamp >= window_end { 0 } else { window.amount_spent };
        let next_spend = current_spend.checked_add(amount).ok_or(ErrorCode::SpendLimitOverflow)?;

        let decision_hash = hash_decision_v3(
            &raw_input_json, policy, action, risk_score, amount,
            ctx.accounts.vault.key(), ctx.accounts.source_token_account.key(),
            ctx.accounts.destination_token_account.key(), ctx.accounts.source_token_account.mint,
            risk_config_hash, risk_message_hash, expiry_slot,
        );
        let approved = risk_score <= 100
            && risk_score <= policy.max_risk_score
            && policy.allows(action)?
            && action.supports_transfer()
            && amount > 0
            && amount <= config.max_transfer_amount
            && ctx.accounts.recipient_config.allowed
            && next_spend <= config.max_window_amount;

        if !approved {
            write_decision_v3(&mut ctx.accounts.decision_record_v3, policy.key(), policy, ctx.accounts.agent.key(), proposal_hash, risk_score, action, raw_input_hash, decision_hash, ctx.accounts.vault.key(), ctx.accounts.source_token_account.key(), ctx.accounts.destination_token_account.key(), ctx.accounts.source_token_account.mint, amount, risk_config_hash, risk_message_hash, expiry_slot, Outcome::Rejected, ctx.bumps.decision_record_v3)?;
            ctx.accounts.decision_record_v3.risk_attestor = config.risk_attestor;
            emit!(DecisionAttested { decision_record: ctx.accounts.decision_record_v3.key(), outcome: Outcome::Rejected, decision_hash });
            return Ok(());
        }

        let vault_key = ctx.accounts.vault.key();
        let authority_bump = [ctx.accounts.vault.authority_bump];
        let signer_seeds: &[&[u8]] = &[b"vault_authority", vault_key.as_ref(), &authority_bump];
        token::transfer(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Transfer { from: ctx.accounts.source_token_account.to_account_info(), to: ctx.accounts.destination_token_account.to_account_info(), authority: ctx.accounts.vault_authority.to_account_info() }, &[signer_seeds]), amount)?;

        if clock.unix_timestamp >= window_end { window.window_start = clock.unix_timestamp; }
        window.amount_spent = next_spend;
        write_decision_v3(&mut ctx.accounts.decision_record_v3, policy.key(), policy, ctx.accounts.agent.key(), proposal_hash, risk_score, action, raw_input_hash, decision_hash, ctx.accounts.vault.key(), ctx.accounts.source_token_account.key(), ctx.accounts.destination_token_account.key(), ctx.accounts.source_token_account.mint, amount, risk_config_hash, risk_message_hash, expiry_slot, Outcome::Executed, ctx.bumps.decision_record_v3)?;
        ctx.accounts.decision_record_v3.risk_attestor = config.risk_attestor;
        emit!(DecisionAttested { decision_record: ctx.accounts.decision_record_v3.key(), outcome: Outcome::Executed, decision_hash });
        Ok(())
    }
}

#[derive(Accounts)]
pub struct CreatePolicy<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        init,
        payer = authority,
        space = 8 + Policy::INIT_SPACE,
        seeds = [b"policy", authority.key().as_ref()],
        bump
    )]
    pub policy: Account<'info, Policy>,

    #[account(
        init,
        payer = authority,
        space = 8 + KeeperConfig::INIT_SPACE,
        seeds = [b"keeper", policy.key().as_ref()],
        bump
    )]
    pub keeper_config: Account<'info, KeeperConfig>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdatePolicy<'info> {
    pub authority: Signer<'info>,

    #[account(
        mut,
        has_one = authority,
        seeds = [b"policy", authority.key().as_ref()],
        bump = policy.bump
    )]
    pub policy: Account<'info, Policy>,
}

#[derive(Accounts)]
pub struct SetKeeper<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        has_one = authority,
        seeds = [b"policy", authority.key().as_ref()],
        bump = policy.bump
    )]
    pub policy: Account<'info, Policy>,

    #[account(
        init_if_needed,
        payer = authority,
        space = 8 + KeeperConfig::INIT_SPACE,
        seeds = [b"keeper", policy.key().as_ref()],
        bump
    )]
    pub keeper_config: Account<'info, KeeperConfig>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateVault<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        has_one = authority,
        seeds = [b"policy", authority.key().as_ref()],
        bump = policy.bump
    )]
    pub policy: Account<'info, Policy>,

    #[account(
        init,
        payer = authority,
        space = 8 + Vault::INIT_SPACE,
        seeds = [b"vault", policy.key().as_ref()],
        bump
    )]
    pub vault: Account<'info, Vault>,

    /// CHECK: PDA signs only the protected SPL Token CPI.
    #[account(
        seeds = [b"vault_authority", vault.key().as_ref()],
        bump
    )]
    pub vault_authority: UncheckedAccount<'info>,

    #[account(
        mut,
        constraint = source_token_account.owner == vault_authority.key()
            @ ErrorCode::WrongVaultAuthority
    )]
    pub source_token_account: Account<'info, TokenAccount>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ConfigureRiskControls<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(has_one = authority, seeds = [b"policy", authority.key().as_ref()], bump = policy.bump)]
    pub policy: Account<'info, Policy>,
    #[account(init_if_needed, payer = authority, space = 8 + RiskConfig::INIT_SPACE, seeds = [b"risk_config", policy.key().as_ref()], bump)]
    pub risk_config: Account<'info, RiskConfig>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(destination: Pubkey)]
pub struct SetRecipient<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(has_one = authority, seeds = [b"policy", authority.key().as_ref()], bump = policy.bump)]
    pub policy: Account<'info, Policy>,
    #[account(init_if_needed, payer = authority, space = 8 + RecipientConfig::INIT_SPACE, seeds = [b"recipient", policy.key().as_ref(), destination.as_ref()], bump)]
    pub recipient_config: Account<'info, RecipientConfig>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(proposal_hash: [u8; 32])]
pub struct GuardedTransfer<'info> {
    // The AI/agent whose identity will be recorded.
    #[account(mut)]
    pub agent: Signer<'info>,

    // The authorized operational signer. This prevents arbitrary callers
    // from writing DecisionRecords or triggering vault transfers.
    pub keeper: Signer<'info>,

    #[account(
        seeds = [b"policy", policy.authority.as_ref()],
        bump = policy.bump
    )]
    pub policy: Account<'info, Policy>,

    #[account(
        has_one = policy @ ErrorCode::KeeperPolicyMismatch,
        seeds = [b"keeper", policy.key().as_ref()],
        bump = keeper_config.bump,
        constraint = keeper.key() == keeper_config.keeper @ ErrorCode::UnauthorizedKeeper
    )]
    pub keeper_config: Account<'info, KeeperConfig>,

    #[account(
        has_one = policy,
        seeds = [b"vault", policy.key().as_ref()],
        bump
    )]
    pub vault: Account<'info, Vault>,

    /// CHECK: Constrained PDA used only as the Token CPI signer.
    #[account(
        seeds = [b"vault_authority", vault.key().as_ref()],
        bump = vault.authority_bump
    )]
    pub vault_authority: UncheckedAccount<'info>,

    #[account(
        mut,
        address = vault.source_token_account @ ErrorCode::WrongSourceTokenAccount,
        constraint = source_token_account.owner == vault_authority.key()
            @ ErrorCode::WrongVaultAuthority
    )]
    pub source_token_account: Account<'info, TokenAccount>,

    #[account(
        mut,
        constraint = destination_token_account.mint == source_token_account.mint
            @ ErrorCode::MintMismatch
    )]
    pub destination_token_account: Account<'info, TokenAccount>,

    #[account(
        init,
        payer = agent,
        space = 8 + DecisionRecordV2::INIT_SPACE,
        seeds = [b"decision", policy.key().as_ref(), proposal_hash.as_ref()],
        bump
    )]
    // V2 uses the existing PDA address. Therefore a legacy DecisionRecord at
    // this proposal PDA still blocks an exact replay, while its old account
    // layout remains decodable as DecisionRecord.
    pub decision_record_v2: Account<'info, DecisionRecordV2>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(proposal_hash: [u8; 32])]
pub struct GuardedTransferV3<'info> {
    #[account(mut)] pub agent: Signer<'info>,
    pub keeper: Signer<'info>,
    #[account(seeds = [b"policy", policy.authority.as_ref()], bump = policy.bump)]
    pub policy: Account<'info, Policy>,
    #[account(has_one = policy @ ErrorCode::KeeperPolicyMismatch, seeds = [b"keeper", policy.key().as_ref()], bump = keeper_config.bump, constraint = keeper.key() == keeper_config.keeper @ ErrorCode::UnauthorizedKeeper)]
    pub keeper_config: Account<'info, KeeperConfig>,
    #[account(has_one = policy, seeds = [b"vault", policy.key().as_ref()], bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: constrained PDA used only as the SPL Token CPI signer.
    #[account(seeds = [b"vault_authority", vault.key().as_ref()], bump = vault.authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(mut, address = vault.source_token_account @ ErrorCode::WrongSourceTokenAccount, constraint = source_token_account.owner == vault_authority.key() @ ErrorCode::WrongVaultAuthority)]
    pub source_token_account: Account<'info, TokenAccount>,
    #[account(mut, constraint = destination_token_account.mint == source_token_account.mint @ ErrorCode::MintMismatch)]
    pub destination_token_account: Account<'info, TokenAccount>,
    #[account(has_one = policy @ ErrorCode::RiskConfigPolicyMismatch, seeds = [b"risk_config", policy.key().as_ref()], bump = risk_config.bump)]
    pub risk_config: Account<'info, RiskConfig>,
    #[account(has_one = policy @ ErrorCode::RecipientPolicyMismatch, constraint = recipient_config.destination == destination_token_account.key() @ ErrorCode::RecipientMismatch, seeds = [b"recipient", policy.key().as_ref(), destination_token_account.key().as_ref()], bump = recipient_config.bump)]
    pub recipient_config: Account<'info, RecipientConfig>,
    #[account(init_if_needed, payer = agent, space = 8 + SpendWindow::INIT_SPACE, seeds = [b"spend_window", policy.key().as_ref()], bump)]
    pub spend_window: Account<'info, SpendWindow>,
    #[account(init, payer = agent, space = 8 + DecisionRecordV3::INIT_SPACE, seeds = [b"decision", policy.key().as_ref(), proposal_hash.as_ref()], bump)]
    pub decision_record_v3: Account<'info, DecisionRecordV3>,
    /// CHECK: address constraint ensures the instructions sysvar is supplied.
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[account]
#[derive(InitSpace)]
pub struct Policy {
    pub authority: Pubkey,
    pub version: u64,
    pub max_risk_score: u64,
    pub allowed_actions: u16,
    pub policy_hash: [u8; 32],
    pub bump: u8,
}

// Separate PDA preserves compatibility with existing Policy accounts.
#[account]
#[derive(InitSpace)]
pub struct KeeperConfig {
    pub policy: Pubkey,
    pub keeper: Pubkey,
    pub bump: u8,
}

impl Policy {
    fn allows(&self, action: ActionType) -> Result<bool> {
        Ok((self.allowed_actions & action.bit()?) != 0)
    }
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub policy: Pubkey,
    pub source_token_account: Pubkey,
    pub authority_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct RiskConfig {
    pub policy: Pubkey,
    pub risk_attestor: Pubkey,
    pub max_transfer_amount: u64,
    pub max_window_amount: u64,
    pub window_seconds: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct RecipientConfig {
    pub policy: Pubkey,
    pub destination: Pubkey,
    pub allowed: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct SpendWindow {
    pub policy: Pubkey,
    pub window_start: i64,
    pub amount_spent: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct DecisionRecord {
    pub policy: Pubkey,
    pub agent_id: Pubkey,
    pub proposal_id: [u8; 32],
    pub risk_score: u64,
    pub action: ActionType,
    pub raw_input_hash: [u8; 32],
    pub decision_hash: [u8; 32],
    pub policy_hash: [u8; 32],
    pub outcome: Outcome,
    pub timestamp: i64,
    // Canonical PDA bump, retained for deterministic verification.
    pub bump: u8,
}

// V2 is a new account discriminator so historical DecisionRecords retain
// their original layout. Its PDA seeds intentionally match V1, preserving
// replay protection across the schema upgrade.
#[account]
#[derive(InitSpace)]
pub struct DecisionRecordV2 {
    pub policy: Pubkey,
    pub agent_id: Pubkey,
    pub proposal_id: [u8; 32],
    // Snapshot of the policy version used when this decision was evaluated.
    pub policy_version: u64,
    pub risk_score: u64,
    pub action: ActionType,
    // Typed transfer parameters bound into decision_hash. These are the
    // authoritative execution values, unlike the opaque raw input JSON.
    pub vault: Pubkey,
    pub source_token_account: Pubkey,
    pub destination_token_account: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub raw_input_hash: [u8; 32],
    pub decision_hash: [u8; 32],
    pub policy_hash: [u8; 32],
    pub outcome: Outcome,
    pub timestamp: i64,
    // Canonical PDA bump, retained for deterministic verification.
    pub bump: u8,
}

// V3 extends V2 with the risk-attestor commitment and the risk-control
// snapshot. The PDA seeds stay identical across versions, so an old proposal
// remains permanently replay-protected after an upgrade.
#[account]
#[derive(InitSpace)]
pub struct DecisionRecordV3 {
    pub policy: Pubkey,
    pub agent_id: Pubkey,
    pub proposal_id: [u8; 32],
    pub policy_version: u64,
    pub risk_score: u64,
    pub action: ActionType,
    pub vault: Pubkey,
    pub source_token_account: Pubkey,
    pub destination_token_account: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub raw_input_hash: [u8; 32],
    pub decision_hash: [u8; 32],
    pub policy_hash: [u8; 32],
    pub risk_config_hash: [u8; 32],
    pub risk_attestation_hash: [u8; 32],
    pub risk_attestor: Pubkey,
    pub expiry_slot: u64,
    pub outcome: Outcome,
    pub timestamp: i64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum ActionType {
    Pause,
    Move,
    Rebalance,
    Hold,
}

impl ActionType {
    fn tag(self) -> u8 {
        match self {
            Self::Pause => 0,
            Self::Move => 1,
            Self::Rebalance => 2,
            Self::Hold => 3,
        }
    }

    fn bit(self) -> Result<u16> {
        1u16
            .checked_shl(u32::from(self.tag()))
            .ok_or_else(|| error!(ErrorCode::InvalidAction))
    }

    fn supports_transfer(self) -> bool {
        matches!(self, Self::Move | Self::Rebalance)
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum Outcome {
    Executed,
    Rejected,
}

#[event]
pub struct DecisionAttested {
    pub decision_record: Pubkey,
    pub outcome: Outcome,
    pub decision_hash: [u8; 32],
}

#[error_code]
pub enum ErrorCode {
    #[msg("Risk threshold must be between 0 and 100.")]
    InvalidRiskThreshold,
    #[msg("At least one action must be enabled.")]
    EmptyActionSet,
    #[msg("Keeper cannot be the default public key.")]
    InvalidKeeper,
    #[msg("Only the configured keeper can submit a guarded decision.")]
    UnauthorizedKeeper,
    #[msg("Keeper configuration does not belong to this policy.")]
    KeeperPolicyMismatch,
    #[msg("Policy version overflowed.")]
    PolicyVersionOverflow,
    #[msg("The vault source token account is not owned by the vault authority PDA.")]
    WrongVaultAuthority,
    #[msg("The token account is not the vault's registered source account.")]
    WrongSourceTokenAccount,
    #[msg("Source and destination token mints differ.")]
    MintMismatch,
    #[msg("Raw proposal input cannot be empty.")]
    EmptyRawInput,
    #[msg("Proposal hash must equal SHA-256 of the exact raw proposal input.")]
    ProposalHashMismatch,
    #[msg("Policy hash cannot be all zero bytes.")]
    InvalidPolicyHash,
    #[msg("Action hash does not match the exact raw intent and declared action.")]
    ActionHashMismatch,
    #[msg("Action type is invalid.")]
    InvalidAction,
    #[msg("Legacy V2 guarded transfer is disabled; use guarded_transfer_v3.")]
    LegacyGuardDisabled,
    #[msg("Risk attestor cannot be the default public key.")]
    InvalidRiskAttestor,
    #[msg("Maximum transfer amount must be positive.")]
    InvalidTransferLimit,
    #[msg("Rolling spend limit must be at least the per-transfer limit.")]
    InvalidWindowLimit,
    #[msg("Rolling spend window duration must be positive.")]
    InvalidWindowDuration,
    #[msg("Risk configuration does not belong to this policy.")]
    RiskConfigPolicyMismatch,
    #[msg("Recipient configuration does not belong to this policy.")]
    RecipientPolicyMismatch,
    #[msg("Recipient configuration does not match the destination token account.")]
    RecipientMismatch,
    #[msg("Spend window does not belong to this policy.")]
    SpendWindowPolicyMismatch,
    #[msg("Risk attestation has expired.")]
    RiskAttestationExpired,
    #[msg("Risk attestation is missing or is not the immediately preceding Ed25519 instruction.")]
    MissingRiskAttestation,
    #[msg("Risk attestation Ed25519 instruction is malformed.")]
    MalformedRiskAttestation,
    #[msg("Risk attestor public key or signed message does not match this transfer.")]
    RiskAttestationMismatch,
    #[msg("Spend window timestamp overflowed.")]
    WindowTimestampOverflow,
    #[msg("Rolling spend arithmetic overflowed.")]
    SpendLimitOverflow,
}

fn validate_policy(max_risk_score: u64, allowed_actions: u16) -> Result<()> {
    require!(max_risk_score <= 100, ErrorCode::InvalidRiskThreshold);
    require!(allowed_actions != 0, ErrorCode::EmptyActionSet);
    Ok(())
}

fn validate_keeper(keeper: Pubkey) -> Result<()> {
    require!(keeper != Pubkey::default(), ErrorCode::InvalidKeeper);
    Ok(())
}

fn hash_policy(policy: &Policy) -> [u8; 32] {
    sha256(&[
        POLICY_HASH_DOMAIN,
        policy.authority.as_ref(),
        &policy.version.to_le_bytes(),
        &policy.max_risk_score.to_le_bytes(),
        &policy.allowed_actions.to_le_bytes(),
    ])
}

// SHA-256(domain || exact raw UTF-8 intent || action tag).
fn hash_action(raw_input_json: &str, action: ActionType) -> [u8; 32] {
    sha256(&[
        ACTION_HASH_DOMAIN,
        raw_input_json.as_bytes(),
        &[action.tag()],
    ])
}

// SHA-256(
//   decision domain || raw input || policy hash || policy version || action tag
//   || risk score || amount || vault || source token account
//   || destination token account || mint
// )
//
// Every transfer-relevant field is encoded in a fixed-width form. This lets an
// independent verifier reproduce the exact commitment from the DecisionRecord.
fn hash_decision_v2(
    raw_input_json: &str,
    policy: &Policy,
    action: ActionType,
    risk_score: u64,
    amount: u64,
    vault: Pubkey,
    source_token_account: Pubkey,
    destination_token_account: Pubkey,
    mint: Pubkey,
) -> [u8; 32] {
    sha256(&[
        DECISION_HASH_DOMAIN_V2,
        raw_input_json.as_bytes(),
        &policy.policy_hash,
        &policy.version.to_le_bytes(),
        &[action.tag()],
        &risk_score.to_le_bytes(),
        &amount.to_le_bytes(),
        vault.as_ref(),
        source_token_account.as_ref(),
        destination_token_account.as_ref(),
        mint.as_ref(),
    ])
}

fn hash_risk_config(config: &RiskConfig) -> [u8; 32] {
    sha256(&[
        RISK_CONFIG_HASH_DOMAIN,
        config.policy.as_ref(),
        config.risk_attestor.as_ref(),
        &config.max_transfer_amount.to_le_bytes(),
        &config.max_window_amount.to_le_bytes(),
        &config.window_seconds.to_le_bytes(),
    ])
}

#[allow(clippy::too_many_arguments)]
fn hash_risk_message(
    program_id: &Pubkey,
    policy_key: Pubkey,
    policy: &Policy,
    config: &RiskConfig,
    proposal_hash: [u8; 32],
    action: ActionType,
    risk_score: u64,
    amount: u64,
    vault: Pubkey,
    source: Pubkey,
    destination: Pubkey,
    mint: Pubkey,
    expiry_slot: u64,
    risk_config_hash: [u8; 32],
) -> [u8; 32] {
    sha256(&[
        RISK_MESSAGE_DOMAIN,
        program_id.as_ref(),
        policy_key.as_ref(),
        &policy.version.to_le_bytes(),
        config.risk_attestor.as_ref(),
        &proposal_hash,
        &[action.tag()],
        &risk_score.to_le_bytes(),
        &amount.to_le_bytes(),
        vault.as_ref(), source.as_ref(), destination.as_ref(), mint.as_ref(),
        &expiry_slot.to_le_bytes(),
        &risk_config_hash,
    ])
}

#[allow(clippy::too_many_arguments)]
fn hash_decision_v3(
    raw: &str, policy: &Policy, action: ActionType, risk_score: u64, amount: u64,
    vault: Pubkey, source: Pubkey, destination: Pubkey, mint: Pubkey,
    risk_config_hash: [u8; 32], risk_attestation_hash: [u8; 32], expiry_slot: u64,
) -> [u8; 32] {
    sha256(&[
        DECISION_HASH_DOMAIN_V3, raw.as_bytes(), &policy.policy_hash,
        &policy.version.to_le_bytes(), &[action.tag()], &risk_score.to_le_bytes(),
        &amount.to_le_bytes(), vault.as_ref(), source.as_ref(), destination.as_ref(),
        mint.as_ref(), &risk_config_hash, &risk_attestation_hash, &expiry_slot.to_le_bytes(),
    ])
}

// The Ed25519 precompile only succeeds if the signature is valid. Requiring it
// immediately before this instruction prevents a valid proof from another
// instruction being substituted for this exact guarded-transfer call.
fn verify_preceding_ed25519(
    instructions: &AccountInfo,
    expected_attestor: Pubkey,
    expected_message: &[u8; 32],
) -> Result<()> {
    let current = load_current_index_checked(instructions)?;
    require!(current > 0, ErrorCode::MissingRiskAttestation);
    let ix = load_instruction_at_checked(usize::from(current - 1), instructions)?;
    require!(ix.program_id.to_bytes() == ED25519_PROGRAM_ID, ErrorCode::MissingRiskAttestation);
    let data = ix.data;
    require!(data.len() >= 16 && data[0] == 1 && data[1] == 0, ErrorCode::MalformedRiskAttestation);
    let signature_ix = u16::from_le_bytes([data[4], data[5]]);
    let pubkey_offset = usize::from(u16::from_le_bytes([data[6], data[7]]));
    let pubkey_ix = u16::from_le_bytes([data[8], data[9]]);
    let message_offset = usize::from(u16::from_le_bytes([data[10], data[11]]));
    let message_size = usize::from(u16::from_le_bytes([data[12], data[13]]));
    let message_ix = u16::from_le_bytes([data[14], data[15]]);
    require!(signature_ix == u16::MAX && pubkey_ix == u16::MAX && message_ix == u16::MAX, ErrorCode::MalformedRiskAttestation);
    let pubkey_end = pubkey_offset.checked_add(32).ok_or(ErrorCode::MalformedRiskAttestation)?;
    let message_end = message_offset.checked_add(message_size).ok_or(ErrorCode::MalformedRiskAttestation)?;
    require!(pubkey_end <= data.len() && message_end <= data.len(), ErrorCode::MalformedRiskAttestation);
    require!(message_size == expected_message.len(), ErrorCode::RiskAttestationMismatch);
    require!(data[pubkey_offset..pubkey_end] == *expected_attestor.as_ref(), ErrorCode::RiskAttestationMismatch);
    require!(data[message_offset..message_end] == expected_message[..], ErrorCode::RiskAttestationMismatch);
    Ok(())
}

// SHA-256(parts concatenated in the supplied order).
fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();

    for part in parts {
        hasher.update(part);
    }

    hasher.finalize().into()
}

#[allow(clippy::too_many_arguments)]
fn write_decision(
    record: &mut Account<DecisionRecordV2>,
    policy: Pubkey,
    agent_id: Pubkey,
    proposal_hash: [u8; 32],
    risk_score: u64,
    action: ActionType,
    raw_input_hash: [u8; 32],
    decision_hash: [u8; 32],
    policy_hash: [u8; 32],
    policy_version: u64,
    vault: Pubkey,
    source_token_account: Pubkey,
    destination_token_account: Pubkey,
    mint: Pubkey,
    amount: u64,
    outcome: Outcome,
    bump: u8,
) -> Result<()> {
    record.policy = policy;
    record.agent_id = agent_id;
    record.proposal_id = proposal_hash;
    record.policy_version = policy_version;
    record.risk_score = risk_score;
    record.action = action;
    record.vault = vault;
    record.source_token_account = source_token_account;
    record.destination_token_account = destination_token_account;
    record.mint = mint;
    record.amount = amount;
    record.raw_input_hash = raw_input_hash;
    record.decision_hash = decision_hash;
    record.policy_hash = policy_hash;
    record.outcome = outcome;
    record.timestamp = Clock::get()?.unix_timestamp;
    record.bump = bump;

    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn write_decision_v3(
    record: &mut Account<DecisionRecordV3>, policy_key: Pubkey, policy: &Policy, agent: Pubkey,
    proposal: [u8; 32], risk_score: u64, action: ActionType, raw_input_hash: [u8; 32],
    decision_hash: [u8; 32], vault: Pubkey, source: Pubkey, destination: Pubkey, mint: Pubkey,
    amount: u64, risk_config_hash: [u8; 32], risk_attestation_hash: [u8; 32],
    expiry_slot: u64, outcome: Outcome, bump: u8,
) -> Result<()> {
    record.policy = policy_key; record.agent_id = agent; record.proposal_id = proposal;
    record.policy_version = policy.version; record.risk_score = risk_score; record.action = action;
    record.vault = vault; record.source_token_account = source; record.destination_token_account = destination;
    record.mint = mint; record.amount = amount; record.raw_input_hash = raw_input_hash;
    record.decision_hash = decision_hash; record.policy_hash = policy.policy_hash;
    record.risk_config_hash = risk_config_hash; record.risk_attestation_hash = risk_attestation_hash;
    // Caller fills this from the constrained RiskConfig immediately after this
    // shared writer returns, avoiding a second untrusted instruction argument.
    record.risk_attestor = Pubkey::default();
    record.expiry_slot = expiry_slot; record.outcome = outcome; record.timestamp = Clock::get()?.unix_timestamp;
    record.bump = bump; Ok(())
}
