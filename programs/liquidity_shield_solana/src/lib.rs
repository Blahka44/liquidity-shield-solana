use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};
use sha2::{Digest, Sha256};

declare_id!("7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH");

const POLICY_HASH_DOMAIN: &[u8] = b"LIQUIDITY_SHIELD_POLICY_V2";
const SECONDS_PER_DAY: i64 = 86_400;

#[program]
pub mod liquidity_shield_solana {
    use super::*;

    pub fn create_policy(
        ctx: Context<CreatePolicy>,
        max_risk_score: u64,
        allowed_actions: u16,
        max_transfer_amount: u64,
        daily_spending_limit: u64,
        authorized_agent: Pubkey,
        risk_oracle: Pubkey,
        allowed_mint: Pubkey,
        allowed_destination: Pubkey,
    ) -> Result<()> {
        validate_policy(
            max_risk_score,
            allowed_actions,
            max_transfer_amount,
            daily_spending_limit,
            authorized_agent,
            risk_oracle,
            allowed_mint,
            allowed_destination,
        )?;

        let policy = &mut ctx.accounts.policy;
        policy.authority = ctx.accounts.authority.key();
        policy.version = 1;
        policy.max_risk_score = max_risk_score;
        policy.allowed_actions = allowed_actions;
        policy.max_transfer_amount = max_transfer_amount;
        policy.daily_spending_limit = daily_spending_limit;
        policy.authorized_agent = authorized_agent;
        policy.risk_oracle = risk_oracle;
        policy.allowed_mint = allowed_mint;
        policy.allowed_destination = allowed_destination;
        policy.bump = ctx.bumps.policy;
        policy.policy_hash = hash_policy(policy);
        Ok(())
    }

    pub fn update_policy(
        ctx: Context<UpdatePolicy>,
        max_risk_score: u64,
        allowed_actions: u16,
        max_transfer_amount: u64,
        daily_spending_limit: u64,
        authorized_agent: Pubkey,
        risk_oracle: Pubkey,
        allowed_mint: Pubkey,
        allowed_destination: Pubkey,
    ) -> Result<()> {
        validate_policy(
            max_risk_score,
            allowed_actions,
            max_transfer_amount,
            daily_spending_limit,
            authorized_agent,
            risk_oracle,
            allowed_mint,
            allowed_destination,
        )?;

        let policy = &mut ctx.accounts.policy;
        policy.version = policy.version.checked_add(1)
            .ok_or(ErrorCode::PolicyVersionOverflow)?;
        policy.max_risk_score = max_risk_score;
        policy.allowed_actions = allowed_actions;
        policy.max_transfer_amount = max_transfer_amount;
        policy.daily_spending_limit = daily_spending_limit;
        policy.authorized_agent = authorized_agent;
        policy.risk_oracle = risk_oracle;
        policy.allowed_mint = allowed_mint;
        policy.allowed_destination = allowed_destination;
        policy.policy_hash = hash_policy(policy);
        Ok(())
    }

    pub fn create_vault(ctx: Context<CreateVault>) -> Result<()> {
        require_keys_eq!(
            ctx.accounts.source_token_account.owner,
            ctx.accounts.vault_authority.key(),
            ErrorCode::WrongVaultAuthority
        );
        require_keys_eq!(
            ctx.accounts.source_token_account.mint,
            ctx.accounts.policy.allowed_mint,
            ErrorCode::MintNotAllowed
        );

        let vault = &mut ctx.accounts.vault;
        vault.policy = ctx.accounts.policy.key();
        vault.source_token_account = ctx.accounts.source_token_account.key();
        vault.authority_bump = ctx.bumps.vault_authority;
        vault.daily_spent = 0;
        vault.daily_period = Clock::get()?.unix_timestamp.div_euclid(SECONDS_PER_DAY);
        Ok(())
    }

    // The risk oracle co-signs the Solana transaction. Its signature therefore
    // covers this instruction's complete message, including proposal, amount,
    // destination, mint, raw input and risk score.
    pub fn guarded_transfer(
        ctx: Context<GuardedTransfer>,
        proposal_id: [u8; 32],
        risk_score: u64,
        action: ActionType,
        raw_input_json: String,
        amount: u64,
    ) -> Result<()> {
        let policy = &ctx.accounts.policy;
        let now = Clock::get()?.unix_timestamp;
        let current_period = now.div_euclid(SECONDS_PER_DAY);
        let raw_input_hash = sha256(&[raw_input_json.as_bytes()]);

        // Hash the real execution arguments, not merely a caller-provided JSON
        // description. This binds the attestation to what the program executes.
        let decision_hash = hash_decision(
            &raw_input_hash,
            &policy.policy_hash,
            &proposal_id,
            risk_score,
            action,
            amount,
            &ctx.accounts.destination_token_account.key(),
            &ctx.accounts.source_token_account.mint,
            policy.version,
            &ctx.accounts.agent.key(),
            &ctx.accounts.risk_oracle.key(),
        );

        let period_spent = if current_period == ctx.accounts.vault.daily_period {
            ctx.accounts.vault.daily_spent
        } else if current_period > ctx.accounts.vault.daily_period {
            0
        } else {
            u64::MAX
        };
        let next_daily_spent = period_spent.checked_add(amount);

        let rejection_code = if ctx.accounts.agent.key() != policy.authorized_agent {
            Some(RejectionCode::UnauthorizedAgent)
        } else if ctx.accounts.risk_oracle.key() != policy.risk_oracle {
            Some(RejectionCode::UntrustedRiskOracle)
        } else if risk_score > 100 || risk_score > policy.max_risk_score {
            Some(RejectionCode::RiskThresholdExceeded)
        } else if !policy.allows(action) || !action.supports_transfer() {
            Some(RejectionCode::ActionNotAllowed)
        } else if amount == 0 || amount > policy.max_transfer_amount {
            Some(RejectionCode::TransferLimitExceeded)
        } else if ctx.accounts.destination_token_account.key() != policy.allowed_destination {
            Some(RejectionCode::DestinationNotAllowed)
        } else if ctx.accounts.source_token_account.mint != policy.allowed_mint
            || ctx.accounts.destination_token_account.mint != policy.allowed_mint {
            Some(RejectionCode::MintNotAllowed)
        } else if current_period < ctx.accounts.vault.daily_period
            || next_daily_spent.is_none()
            || next_daily_spent.unwrap_or(u64::MAX) > policy.daily_spending_limit {
            Some(RejectionCode::DailyLimitExceeded)
        } else {
            None
        };

        if let Some(reason) = rejection_code {
            write_decision(
                &mut ctx.accounts.decision_record,
                policy.key(),
                ctx.accounts.agent.key(),
                proposal_id,
                risk_score,
                action,
                raw_input_hash,
                decision_hash,
                policy.policy_hash,
                policy.version,
                amount,
                ctx.accounts.destination_token_account.key(),
                ctx.accounts.source_token_account.mint,
                ctx.accounts.risk_oracle.key(),
                Outcome::Rejected,
                reason,
                ctx.bumps.decision_record,
            )?;
            emit!(DecisionAttested {
                decision_record: ctx.accounts.decision_record.key(),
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

        // Update spend accounting only after the CPI succeeds. If any later
        // instruction step fails, Solana transaction atomicity rolls it back.
        if current_period > ctx.accounts.vault.daily_period {
            ctx.accounts.vault.daily_period = current_period;
            ctx.accounts.vault.daily_spent = 0;
        }
        ctx.accounts.vault.daily_spent = ctx.accounts.vault.daily_spent
            .checked_add(amount)
            .ok_or(ErrorCode::DailySpendOverflow)?;

        write_decision(
            &mut ctx.accounts.decision_record,
            policy.key(),
            ctx.accounts.agent.key(),
            proposal_id,
            risk_score,
            action,
            raw_input_hash,
            decision_hash,
            policy.policy_hash,
            policy.version,
            amount,
            ctx.accounts.destination_token_account.key(),
            ctx.accounts.source_token_account.mint,
            ctx.accounts.risk_oracle.key(),
            Outcome::Executed,
            RejectionCode::None,
            ctx.bumps.decision_record,
        )?;
        emit!(DecisionAttested {
            decision_record: ctx.accounts.decision_record.key(),
            outcome: Outcome::Executed,
            decision_hash,
        });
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
    #[account(seeds = [b"vault_authority", vault.key().as_ref()], bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(
        mut,
        constraint = source_token_account.owner == vault_authority.key()
            @ ErrorCode::WrongVaultAuthority,
        constraint = source_token_account.mint == policy.allowed_mint
            @ ErrorCode::MintNotAllowed
    )]
    pub source_token_account: Account<'info, TokenAccount>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(proposal_id: [u8; 32])]
pub struct GuardedTransfer<'info> {
    #[account(mut)]
    pub agent: Signer<'info>,
    /// The configured oracle must co-sign the transaction being attested.
    pub risk_oracle: Signer<'info>,
    #[account(
        seeds = [b"policy", policy.authority.as_ref()],
        bump = policy.bump
    )]
    pub policy: Account<'info, Policy>,
    #[account(
        mut,
        has_one = policy,
        seeds = [b"vault", policy.key().as_ref()],
        bump
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: PDA constrained and used only as the Token CPI signer.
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
    #[account(mut)]
    pub destination_token_account: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = agent,
        space = 8 + DecisionRecord::INIT_SPACE,
        seeds = [b"decision", policy.key().as_ref(), proposal_id.as_ref()],
        bump
    )]
    pub decision_record: Account<'info, DecisionRecord>,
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
    pub max_transfer_amount: u64,
    pub daily_spending_limit: u64,
    pub authorized_agent: Pubkey,
    pub risk_oracle: Pubkey,
    pub allowed_mint: Pubkey,
    pub allowed_destination: Pubkey,
    pub policy_hash: [u8; 32],
    pub bump: u8,
}
impl Policy {
    fn allows(&self, action: ActionType) -> bool {
        (self.allowed_actions & action.bit()) != 0
    }
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub policy: Pubkey,
    pub source_token_account: Pubkey,
    pub authority_bump: u8,
    pub daily_spent: u64,
    pub daily_period: i64,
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
    pub policy_version: u64,
    pub amount: u64,
    pub destination: Pubkey,
    pub mint: Pubkey,
    pub risk_oracle: Pubkey,
    pub outcome: Outcome,
    pub rejection_reason: RejectionCode,
    pub timestamp: i64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum ActionType { Pause, Move, Rebalance, Hold }
impl ActionType {
    fn tag(self) -> u8 {
        match self { Self::Pause => 0, Self::Move => 1, Self::Rebalance => 2, Self::Hold => 3 }
    }
    fn bit(self) -> u16 { 1 << self.tag() }
    fn supports_transfer(self) -> bool { matches!(self, Self::Move | Self::Rebalance) }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum Outcome { Executed, Rejected }

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum RejectionCode {
    None,
    UnauthorizedAgent,
    UntrustedRiskOracle,
    RiskThresholdExceeded,
    ActionNotAllowed,
    TransferLimitExceeded,
    DestinationNotAllowed,
    MintNotAllowed,
    DailyLimitExceeded,
}

#[event]
pub struct DecisionAttested {
    pub decision_record: Pubkey,
    pub outcome: Outcome,
    pub decision_hash: [u8; 32],
}

#[error_code]
pub enum ErrorCode {
    #[msg("Risk threshold must be between 0 and 100.")] InvalidRiskThreshold,
    #[msg("At least one action must be enabled.")] EmptyActionSet,
    #[msg("Policy version overflowed.")] PolicyVersionOverflow,
    #[msg("The vault source token account is not owned by the vault authority PDA.")] WrongVaultAuthority,
    #[msg("The token account is not the vault's registered source account.")] WrongSourceTokenAccount,
    #[msg("The source or destination token mint is not allowed.")] MintNotAllowed,
    #[msg("Daily spending counter overflowed.")] DailySpendOverflow,
}

fn validate_policy(
    max_risk_score: u64,
    allowed_actions: u16,
    max_transfer_amount: u64,
    daily_spending_limit: u64,
    authorized_agent: Pubkey,
    risk_oracle: Pubkey,
    allowed_mint: Pubkey,
    allowed_destination: Pubkey,
) -> Result<()> {
    require!(max_risk_score <= 100, ErrorCode::InvalidRiskThreshold);
    require!(allowed_actions != 0, ErrorCode::EmptyActionSet);
    require!(max_transfer_amount > 0, ErrorCode::InvalidRiskThreshold);
    require!(daily_spending_limit >= max_transfer_amount, ErrorCode::InvalidRiskThreshold);
    require!(authorized_agent != Pubkey::default(), ErrorCode::InvalidRiskThreshold);
    require!(risk_oracle != Pubkey::default(), ErrorCode::InvalidRiskThreshold);
    require!(allowed_mint != Pubkey::default(), ErrorCode::InvalidRiskThreshold);
    require!(allowed_destination != Pubkey::default(), ErrorCode::InvalidRiskThreshold);
    Ok(())
}

fn hash_policy(policy: &Policy) -> [u8; 32] {
    sha256(&[
        POLICY_HASH_DOMAIN,
        policy.authority.as_ref(),
        &policy.version.to_le_bytes(),
        &policy.max_risk_score.to_le_bytes(),
        &policy.allowed_actions.to_le_bytes(),
        &policy.max_transfer_amount.to_le_bytes(),
        &policy.daily_spending_limit.to_le_bytes(),
        policy.authorized_agent.as_ref(),
        policy.risk_oracle.as_ref(),
        policy.allowed_mint.as_ref(),
        policy.allowed_destination.as_ref(),
    ])
}

fn hash_decision(
    raw_input_hash: &[u8; 32],
    policy_hash: &[u8; 32],
    proposal_id: &[u8; 32],
    risk_score: u64,
    action: ActionType,
    amount: u64,
    destination: &Pubkey,
    mint: &Pubkey,
    policy_version: u64,
    agent: &Pubkey,
    oracle: &Pubkey,
) -> [u8; 32] {
    sha256(&[
        b"LIQUIDITY_SHIELD_DECISION_V2",
        raw_input_hash,
        policy_hash,
        proposal_id,
        &risk_score.to_le_bytes(),
        &[action.tag()],
        &amount.to_le_bytes(),
        destination.as_ref(),
        mint.as_ref(),
        &policy_version.to_le_bytes(),
        agent.as_ref(),
        oracle.as_ref(),
    ])
}

fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in parts { hasher.update(part); }
    hasher.finalize().into()
}

#[allow(clippy::too_many_arguments)]
fn write_decision(
    record: &mut Account<DecisionRecord>,
    policy: Pubkey,
    agent_id: Pubkey,
    proposal_id: [u8; 32],
    risk_score: u64,
    action: ActionType,
    raw_input_hash: [u8; 32],
    decision_hash: [u8; 32],
    policy_hash: [u8; 32],
    policy_version: u64,
    amount: u64,
    destination: Pubkey,
    mint: Pubkey,
    risk_oracle: Pubkey,
    outcome: Outcome,
    rejection_reason: RejectionCode,
    bump: u8,
) -> Result<()> {
    record.policy = policy;
    record.agent_id = agent_id;
    record.proposal_id = proposal_id;
    record.risk_score = risk_score;
    record.action = action;
    record.raw_input_hash = raw_input_hash;
    record.decision_hash = decision_hash;
    record.policy_hash = policy_hash;
    record.policy_version = policy_version;
    record.amount = amount;
    record.destination = destination;
    record.mint = mint;
    record.risk_oracle = risk_oracle;
    record.outcome = outcome;
    record.rejection_reason = rejection_reason;
    record.timestamp = Clock::get()?.unix_timestamp;
    record.bump = bump;
    Ok(())
}
