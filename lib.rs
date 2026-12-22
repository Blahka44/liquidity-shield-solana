use anchor_lang::prelude::*;
use solana_program::hash::hash;

declare_id!("11111111111111111111111111111111"); // We will update this later

#[program]
pub mod liquidity_shield_solana {
    use super::*;

    pub fn init_policy(ctx: Context<InitPolicy>, max_amount: u64) -> Result<()> {
        let policy = &mut ctx.accounts.policy;
        policy.authority = ctx.accounts.authority.key();
        policy.max_amount = max_amount;
        Ok(())
    }

    pub fn execute_guarded_action(
        ctx: Context<ExecuteAction>, 
        amount: u64, 
        agent_id: String, 
        action_data: String
    ) -> Result<()> {
        let policy = &ctx.accounts.policy;
        
        // 1. The Pre-Execution Guard (The Casper Port)
        if amount > policy.max_amount {
            // 2. Attestation: Write the REJECTED record to the PDA
            let record = &mut ctx.accounts.decision_record;
            record.agent_id = agent_id;
            record.action_type = "TRANSFER".to_string();
            record.outcome = "REJECTED".to_string();
            record.timestamp = Clock::get()?.unix_timestamp;
            
            // Hash the input data for the immutable record
            let input_hash = hash(action_data.as_bytes());
            record.decision_hash = input_hash.to_bytes();

            // Revert the transaction
            return err!(ErrorCode::PolicyViolation);
        }

        // If it passes, write EXECUTED attestation
        let record = &mut ctx.accounts.decision_record;
        record.agent_id = agent_id;
        record.action_type = "TRANSFER".to_string();
        record.outcome = "EXECUTED".to_string();
        record.timestamp = Clock::get()?.unix_timestamp;
        
        let input_hash = hash(action_data.as_bytes());
        record.decision_hash = input_hash.to_bytes();

        // Note: Actual Token Transfer CPI would go here in V2
        
        Ok(())
    }
}

#[derive(Accounts)]
pub struct InitPolicy<'info> {
    #[account(init, payer = authority, space = 8 + 32 + 8)]
    pub policy: Account<'info, Policy>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExecuteAction<'info> {
    #[account(mut)]
    pub policy: Account<'info, Policy>,
    
    // The DecisionRecord PDA that proves what happened
    #[account(
        init_if_needed, 
        payer = authority, 
        space = 8 + 32 + 16 + 16 + 32 + 8,
        seeds = [b"record", policy.key().as_ref()],
        bump
    )]
    pub decision_record: Account<'info, DecisionRecord>,
    
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[account]
pub struct Policy {
    pub authority: Pubkey,
    pub max_amount: u64,
}

#[account]
pub struct DecisionRecord {
    pub agent_id: String,
    pub action_type: String,
    pub outcome: String,
    pub decision_hash: [u8; 32],
    pub timestamp: i64,
}

#[error_code]
pub enum ErrorCode {
    #[msg("Policy Violation: Transaction exceeds max allowed amount.")]
    PolicyViolation,
}