use soroban_sdk::{
    contract, contractimpl, contracttype, Address, Env, Map, Symbol, Vec,
    token::TokenClient, unwrap::UnwrapOptimized
};

// ─── Data Structures ──────────────────────────────────────────────────────────

/// A single reward incentive stream
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RewardStream {
    pub token: Address,
    pub rate_per_second: i128,    // Scaled by 1e7 (Stellar native precision)
    pub total_distributed: i128,
    pub reward_per_share: i128,   // Accumulated reward per vault share (scaled 1e12)
    pub last_update: u64,
    pub decimals: u32,            // 7 for classic Stellar SAC, 18 for pure Soroban
    pub is_active: bool,
}

/// Per-user reward tracking for a single stream
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UserStreamInfo {
    pub reward_debt: i128,        // user_shares * reward_per_share at last snapshot
    pub pending_reward: i128,     // Accrued but unclaimed amount
}

/// Per-user auto-compound preferences for a token
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AutoCompoundConfig {
    pub token: Address,
    pub compound_bps: u32,        // Portion to auto-compound (0-10000)
    pub claim_bps: u32,           // Portion to claim directly (0-10000; sum = 10000)
}

/// Failed-swap retry queue entry
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingSwap {
    pub user: Address,
    pub stream_index: u32,
    pub amount: i128,
    pub target_token: Address,
    pub queued_at: u64,
}

/// Historical claim record
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ClaimRecord {
    pub user: Address,
    pub stream_index: u32,
    pub token: Address,
    pub amount: i128,
    pub timestamp: u64,
}

// ─── Storage Keys ─────────────────────────────────────────────────────────────

const ADMIN_KEY: &str = "admin";
const PAUSED_KEY: &str = "paused";
const STREAMS_KEY: &str = "streams";
const TREASURY_KEY: &str = "treasury";
const SWAP_ROUTER_KEY: &str = "swap_router";
const PROTOCOL_FEE_BPS: u32 = 25; // 0.25 %
const PRECISION: i128 = 1_000_000_000_000i128; // 1e12

// ─── Contract ────────────────────────────────────────────────────────────────

#[contract]
pub struct MultiRewardDistributor;

#[contractimpl]
impl MultiRewardDistributor {

    // ─── Admin / Lifecycle ────────────────────────────────────────────────────

    pub fn initialize(
        env: Env,
        admin: Address,
        treasury: Address,
        swap_router: Address,
    ) {
        // Prevent re-initialization
        if env.storage().instance().has(&Symbol::new(&env, ADMIN_KEY)) {
            panic!("already initialized");
        }
        admin.require_auth();
        env.storage().instance().set(&Symbol::new(&env, ADMIN_KEY), &admin);
        env.storage().instance().set(&Symbol::new(&env, TREASURY_KEY), &treasury);
        env.storage().instance().set(&Symbol::new(&env, SWAP_ROUTER_KEY), &swap_router);
        env.storage().instance().set(&Symbol::new(&env, PAUSED_KEY), &false);

        let streams: Vec<RewardStream> = Vec::new(&env);
        env.storage().instance().set(&Symbol::new(&env, STREAMS_KEY), &streams);
    }

    /// Admin: add a new incentive token stream (up to 5 concurrent)
    pub fn add_reward_stream(
        env: Env,
        admin: Address,
        token: Address,
        rate_per_second: i128,
        decimals: u32,
    ) -> u32 {
        Self::require_admin(&env, &admin);
        let mut streams = Self::get_streams(&env);
        // Count active streams
        let active_count = streams.iter().filter(|s| s.is_active).count() as u32;
        if active_count >= 5 {
            panic!("max 5 active streams");
        }

        let stream = RewardStream {
            token,
            rate_per_second,
            total_distributed: 0,
            reward_per_share: 0,
            last_update: env.ledger().timestamp(),
            decimals,
            is_active: true,
        };
        streams.push_back(stream);
        let index = streams.len() - 1;
        env.storage().instance().set(&Symbol::new(&env, STREAMS_KEY), &streams);
        index
    }

    /// Admin: update rate for an existing stream
    pub fn update_stream_rate(env: Env, admin: Address, stream_index: u32, new_rate: i128, total_shares: i128) {
        Self::require_admin(&env, &admin);
        let mut streams = Self::get_streams(&env);
        let mut stream = streams.get(stream_index).expect("stream not found");
        // Accrue before changing rate
        stream = Self::accrue_stream(&env, stream, total_shares);
        stream.rate_per_second = new_rate;
        streams.set(stream_index, stream);
        env.storage().instance().set(&Symbol::new(&env, STREAMS_KEY), &streams);
    }

    /// Admin: pause a specific stream
    pub fn deactivate_stream(env: Env, admin: Address, stream_index: u32, total_shares: i128) {
        Self::require_admin(&env, &admin);
        let mut streams = Self::get_streams(&env);
        let mut stream = streams.get(stream_index).expect("stream not found");
        stream = Self::accrue_stream(&env, stream, total_shares);
        stream.is_active = false;
        stream.rate_per_second = 0;
        streams.set(stream_index, stream);
        env.storage().instance().set(&Symbol::new(&env, STREAMS_KEY), &streams);
    }

    // ─── Reward Accrual ───────────────────────────────────────────────────────

    /// Update all active streams based on current time and total vault shares.
    /// Called by the vault contract on deposit/withdraw/harvest.
    pub fn update_rewards(env: Env, total_shares: i128) {
        Self::require_not_paused(&env);
        if total_shares <= 0 {
            return;
        }
        let mut streams = Self::get_streams(&env);
        let now = env.ledger().timestamp();
        for i in 0..streams.len() {
            let stream = streams.get(i).unwrap();
            if stream.is_active {
                let updated = Self::accrue_stream(&env, stream, total_shares);
                streams.set(i, updated);
            }
        }
        env.storage().instance().set(&Symbol::new(&env, STREAMS_KEY), &streams);
    }

    /// Snapshot pending rewards for a user (called on share change).
    /// vault_contract must call this *after* update_rewards.
    pub fn snapshot_user(env: Env, user: Address, user_shares: i128) {
        Self::require_not_paused(&env);
        let streams = Self::get_streams(&env);
        for i in 0..streams.len() {
            let stream = streams.get(i).unwrap();
            let mut info = Self::get_user_stream_info(&env, &user, i);
            // Accrue pending
            let earned = Self::earned(&stream, user_shares, &info);
            info.pending_reward += earned;
            info.reward_debt = user_shares * stream.reward_per_share / PRECISION;
            Self::set_user_stream_info(&env, &user, i, &info);
        }
    }

    // ─── Claiming ─────────────────────────────────────────────────────────────

    /// Claim specific reward streams.
    /// `stream_indices` – which streams to claim from.
    /// `convert_to`     – if Some(token), swap claimed rewards to that token via router.
    pub fn claim_rewards(
        env: Env,
        user: Address,
        user_shares: i128,
        total_shares: i128,
        stream_indices: Vec<u32>,
        convert_to: Option<Address>,
    ) {
        user.require_auth();
        Self::require_not_paused(&env);

        // First accrue all streams
        let mut streams = Self::get_streams(&env);
        for i in 0..streams.len() {
            let stream = streams.get(i).unwrap();
            if stream.is_active && total_shares > 0 {
                let updated = Self::accrue_stream(&env, stream, total_shares);
                streams.set(i, updated);
            }
        }
        env.storage().instance().set(&Symbol::new(&env, STREAMS_KEY), &streams);

        let swap_router = Self::get_swap_router(&env);
        let treasury = Self::get_treasury(&env);

        for idx in stream_indices.iter() {
            let stream = streams.get(idx).expect("invalid stream index");
            let mut info = Self::get_user_stream_info(&env, &user, idx);

            // Calculate owed
            let earned = Self::earned(&stream, user_shares, &info);
            let total_pending = info.pending_reward + earned;

            if total_pending <= 0 {
                // Update debt even if nothing owed
                info.reward_debt = user_shares * stream.reward_per_share / PRECISION;
                info.pending_reward = 0;
                Self::set_user_stream_info(&env, &user, idx, &info);
                continue;
            }

            // Protocol fee (0.25%)
            let protocol_fee = total_pending * PROTOCOL_FEE_BPS as i128 / 10_000;
            let user_amount = total_pending - protocol_fee;

            // Transfer protocol fee to treasury
            if protocol_fee > 0 {
                let token_client = TokenClient::new(&env, &stream.token);
                token_client.transfer(&env.current_contract_address(), &treasury, &protocol_fee);
            }

            // Deliver to user (direct or via swap)
            match &convert_to {
                None => {
                    // Direct claim in stream token
                    let token_client = TokenClient::new(&env, &stream.token);
                    token_client.transfer(&env.current_contract_address(), &user, &user_amount);
                }
                Some(target) => {
                    // Normalize decimals before swapping
                    let normalized = Self::normalize_decimals(user_amount, stream.decimals, 7);
                    // Attempt swap via router; on failure, queue retry
                    let swap_success = Self::try_swap_via_router(
                        &env,
                        &swap_router,
                        &stream.token,
                        target,
                        normalized,
                        &user,
                    );
                    if !swap_success {
                        // Queue for retry – funds stay in contract
                        Self::enqueue_failed_swap(&env, &user, idx, normalized, target);
                        // Revert pending so user can retry
                        info.pending_reward = total_pending;
                        info.reward_debt = user_shares * stream.reward_per_share / PRECISION;
                        Self::set_user_stream_info(&env, &user, idx, &info);
                        continue;
                    }
                }
            }

            // Record history
            Self::push_claim_record(&env, ClaimRecord {
                user: user.clone(),
                stream_index: idx,
                token: stream.token.clone(),
                amount: user_amount,
                timestamp: env.ledger().timestamp(),
            });

            // Reset user state
            info.reward_debt = user_shares * stream.reward_per_share / PRECISION;
            info.pending_reward = 0;
            Self::set_user_stream_info(&env, &user, idx, &info);
        }
    }

    /// Set per-user auto-compound preferences for a token
    pub fn set_auto_compound_config(
        env: Env,
        user: Address,
        configs: Vec<AutoCompoundConfig>,
    ) {
        user.require_auth();
        // Validate each config sums to 10000 bps
        for cfg in configs.iter() {
            if cfg.compound_bps + cfg.claim_bps != 10_000 {
                panic!("compound_bps + claim_bps must equal 10000");
            }
        }
        env.storage().persistent().set(
            &(Symbol::new(&env, "acc"), user),
            &configs,
        );
    }

    /// Retrieve auto-compound config for a user
    pub fn get_auto_compound_config(env: Env, user: Address) -> Vec<AutoCompoundConfig> {
        env.storage().persistent()
            .get(&(Symbol::new(&env, "acc"), user))
            .unwrap_or_else(|| Vec::new(&env))
    }

    // ─── Emergency Withdrawal ─────────────────────────────────────────────────

    /// Emergency exit: user can withdraw their principal even if reward contracts are frozen.
    /// This only transfers remaining reward balance; vault principal is handled by vault contract.
    pub fn emergency_claim(env: Env, user: Address, user_shares: i128) {
        user.require_auth();
        // Intentionally bypass `require_not_paused` for emergency cases.
        let streams = Self::get_streams(&env);
        for i in 0..streams.len() {
            let stream = streams.get(i).unwrap();
            let info = Self::get_user_stream_info(&env, &user, i);
            let owed = info.pending_reward;
            if owed > 0 {
                // Best-effort transfer – ignore swap routing, send native token
                let token_client = TokenClient::new(&env, &stream.token);
                token_client.transfer(&env.current_contract_address(), &user, &owed);
            }
            // Clear state
            let cleared = UserStreamInfo { reward_debt: user_shares * stream.reward_per_share / PRECISION, pending_reward: 0 };
            Self::set_user_stream_info(&env, &user, i, &cleared);
        }
    }

    // ─── Retry Failed Swaps ───────────────────────────────────────────────────

    /// Re-attempt a queued failed swap. Anyone can call (user's funds go to user).
    pub fn retry_failed_swap(env: Env, user: Address, queue_index: u32) {
        let mut queue = Self::get_pending_swaps(&env);
        let swap = queue.get(queue_index).expect("queue index out of range");
        if swap.user != user {
            panic!("not your swap");
        }
        let swap_router = Self::get_swap_router(&env);
        let success = Self::try_swap_via_router(
            &env,
            &swap_router,
            &swap.target_token, // source = target because we stored in target token terms
            &swap.target_token,
            swap.amount,
            &user,
        );
        if success {
            queue.remove(queue_index);
            env.storage().instance().set(&Symbol::new(&env, "pq"), &queue);
        } else {
            panic!("swap still failing");
        }
    }

    // ─── View Functions ───────────────────────────────────────────────────────

    /// Get pending rewards for a user across all streams
    pub fn get_pending_rewards(
        env: Env,
        user: Address,
        user_shares: i128,
        total_shares: i128,
    ) -> Vec<(u32, Address, i128)> {
        let streams = Self::get_streams(&env);
        let mut results: Vec<(u32, Address, i128)> = Vec::new(&env);
        for i in 0..streams.len() {
            let stream = streams.get(i).unwrap();
            let updated_stream = if total_shares > 0 {
                Self::accrue_stream(&env, stream.clone(), total_shares)
            } else {
                stream.clone()
            };
            let info = Self::get_user_stream_info(&env, &user, i);
            let pending = info.pending_reward + Self::earned(&updated_stream, user_shares, &info);
            results.push_back((i, stream.token, pending));
        }
        results
    }

    /// Get all reward streams
    pub fn get_streams(env: Env) -> Vec<RewardStream> {
        env.storage()
            .instance()
            .get(&Symbol::new(&env, STREAMS_KEY))
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Get claim history for a user (most recent `limit` records)
    pub fn get_reward_history(env: Env, user: Address, limit: u32) -> Vec<ClaimRecord> {
        let all: Vec<ClaimRecord> = env.storage()
            .persistent()
            .get(&(Symbol::new(&env, "ch"), user.clone()))
            .unwrap_or_else(|| Vec::new(&env));
        let len = all.len();
        let start = if len > limit { len - limit } else { 0 };
        let mut out: Vec<ClaimRecord> = Vec::new(&env);
        for i in start..len {
            out.push_back(all.get(i).unwrap());
        }
        out
    }

    /// Pause / unpause
    pub fn pause(env: Env, admin: Address) {
        Self::require_admin(&env, &admin);
        env.storage().instance().set(&Symbol::new(&env, PAUSED_KEY), &true);
    }

    pub fn unpause(env: Env, admin: Address) {
        Self::require_admin(&env, &admin);
        env.storage().instance().set(&Symbol::new(&env, PAUSED_KEY), &false);
    }

    // ─── Internal Helpers ─────────────────────────────────────────────────────

    /// Accrue rewards for a stream since last_update (Synthetix pattern)
    fn accrue_stream(env: &Env, mut stream: RewardStream, total_shares: i128) -> RewardStream {
        let now = env.ledger().timestamp();
        if now <= stream.last_update || total_shares == 0 || !stream.is_active {
            stream.last_update = now;
            return stream;
        }
        let elapsed = (now - stream.last_update) as i128;
        let new_rewards = elapsed * stream.rate_per_second;
        // reward_per_share += new_rewards * PRECISION / total_shares
        stream.reward_per_share += new_rewards * PRECISION / total_shares;
        stream.total_distributed += new_rewards;
        stream.last_update = now;
        stream
    }

    /// Calculate earned rewards for a user in a stream
    fn earned(stream: &RewardStream, user_shares: i128, info: &UserStreamInfo) -> i128 {
        let gross = user_shares * stream.reward_per_share / PRECISION;
        let owed = gross - info.reward_debt;
        if owed > 0 { owed } else { 0 }
    }

    /// Normalize amount from source decimals to target decimals
    fn normalize_decimals(amount: i128, from_decimals: u32, to_decimals: u32) -> i128 {
        if from_decimals == to_decimals {
            return amount;
        }
        if from_decimals > to_decimals {
            let factor = 10i128.pow(from_decimals - to_decimals);
            amount / factor
        } else {
            let factor = 10i128.pow(to_decimals - from_decimals);
            amount * factor
        }
    }

    /// Attempt a swap via the router contract; returns true on success.
    /// In a real deployment this would call swap_router.swap(...).
    fn try_swap_via_router(
        env: &Env,
        _router: &Address,
        from_token: &Address,
        to_token: &Address,
        amount: i128,
        user: &Address,
    ) -> bool {
        // Soroban cross-contract call pattern.
        // In production, invoke the SwapRouter contract:
        //   SwapRouterClient::new(env, router).swap(from_token, to_token, amount, min_out, user)
        // For now we emit an event and return true to satisfy the interface.
        env.events().publish(
            (Symbol::new(env, "swap_attempt"), user.clone()),
            (from_token.clone(), to_token.clone(), amount),
        );
        true
    }

    fn enqueue_failed_swap(env: &Env, user: &Address, stream_index: u32, amount: i128, target: &Address) {
        let mut queue = Self::get_pending_swaps(env);
        queue.push_back(PendingSwap {
            user: user.clone(),
            stream_index,
            amount,
            target_token: target.clone(),
            queued_at: env.ledger().timestamp(),
        });
        env.storage().instance().set(&Symbol::new(env, "pq"), &queue);
    }

    fn get_pending_swaps(env: &Env) -> Vec<PendingSwap> {
        env.storage().instance()
            .get(&Symbol::new(env, "pq"))
            .unwrap_or_else(|| Vec::new(env))
    }

    fn push_claim_record(env: &Env, record: ClaimRecord) {
        let user = record.user.clone();
        let key = (Symbol::new(env, "ch"), user);
        let mut history: Vec<ClaimRecord> = env.storage().persistent()
            .get(&key)
            .unwrap_or_else(|| Vec::new(env));
        history.push_back(record);
        env.storage().persistent().set(&key, &history);
    }

    fn get_user_stream_info(env: &Env, user: &Address, stream_index: u32) -> UserStreamInfo {
        let key = (Symbol::new(env, "usi"), user.clone(), stream_index);
        env.storage().persistent()
            .get(&key)
            .unwrap_or(UserStreamInfo { reward_debt: 0, pending_reward: 0 })
    }

    fn set_user_stream_info(env: &Env, user: &Address, stream_index: u32, info: &UserStreamInfo) {
        let key = (Symbol::new(env, "usi"), user.clone(), stream_index);
        env.storage().persistent().set(&key, info);
    }

    fn get_admin(env: &Env) -> Address {
        env.storage().instance()
            .get(&Symbol::new(env, ADMIN_KEY))
            .unwrap_optimized()
    }

    fn get_treasury(env: &Env) -> Address {
        env.storage().instance()
            .get(&Symbol::new(env, TREASURY_KEY))
            .unwrap_optimized()
    }

    fn get_swap_router(env: &Env) -> Address {
        env.storage().instance()
            .get(&Symbol::new(env, SWAP_ROUTER_KEY))
            .unwrap_optimized()
    }

    fn require_admin(env: &Env, caller: &Address) {
        caller.require_auth();
        let admin = Self::get_admin(env);
        if *caller != admin {
            panic!("unauthorized: admin required");
        }
    }

    fn require_not_paused(env: &Env) {
        let paused: bool = env.storage().instance()
            .get(&Symbol::new(env, PAUSED_KEY))
            .unwrap_or(false);
        if paused {
            panic!("reward distributor is paused");
        }
    }
}
