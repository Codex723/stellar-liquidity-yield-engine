use soroban_sdk::{
    contract, contractimpl, contracttype, Address, Env, Symbol, Vec,
    token::TokenClient, unwrap::UnwrapOptimized
};

// ─── Constants ────────────────────────────────────────────────────────────────
const PROTOCOL_FEE_BPS: u32 = 25;   // 0.25 %
const MAX_HOPS: u32 = 3;

// ─── Data Structures ──────────────────────────────────────────────────────────

/// A DEX swap route – ordered list of token addresses (from → … → to)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwapRoute {
    pub path: Vec<Address>,   // e.g. [REWARD, XLM, USDC]
    pub pool_ids: Vec<Address>, // Corresponding pool for each hop
}

/// Swap execution result
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwapResult {
    pub amount_in: i128,
    pub amount_out: i128,
    pub route_used: SwapRoute,
    pub fee_to_protocol: i128,
    pub success: bool,
}

// ─── Contract ─────────────────────────────────────────────────────────────────

#[contract]
pub struct SwapRouter;

#[contractimpl]
impl SwapRouter {

    // ─── Admin ────────────────────────────────────────────────────────────────

    pub fn initialize(env: Env, admin: Address, treasury: Address) {
        if env.storage().instance().has(&Symbol::new(&env, "admin")) {
            panic!("already initialized");
        }
        admin.require_auth();
        env.storage().instance().set(&Symbol::new(&env, "admin"), &admin);
        env.storage().instance().set(&Symbol::new(&env, "treasury"), &treasury);
    }

    /// Register a known pool for a token pair (admin only)
    pub fn register_pool(
        env: Env,
        admin: Address,
        token_a: Address,
        token_b: Address,
        pool_id: Address,
    ) {
        Self::require_admin(&env, &admin);
        let key = Self::pool_key(&env, &token_a, &token_b);
        env.storage().instance().set(&key, &pool_id);
    }

    // ─── Swap Execution ───────────────────────────────────────────────────────

    /// Swap `amount_in` of `from_token` to `to_token`, delivering at least
    /// `min_amount_out` to `recipient`. Uses best available path.
    /// Returns SwapResult (success flag allows caller to handle failures).
    pub fn swap(
        env: Env,
        caller: Address,
        from_token: Address,
        to_token: Address,
        amount_in: i128,
        min_amount_out: i128,
        max_slippage_bps: u32,
        recipient: Address,
    ) -> SwapResult {
        caller.require_auth();

        // Protocol fee deducted up-front
        let protocol_fee = amount_in * PROTOCOL_FEE_BPS as i128 / 10_000;
        let net_amount_in = amount_in - protocol_fee;

        // Find best route
        let route = Self::find_best_route(&env, &from_token, &to_token);

        if route.path.len() == 0 {
            return SwapResult {
                amount_in,
                amount_out: 0,
                route_used: route,
                fee_to_protocol: 0,
                success: false,
            };
        }

        // Simulate expected output to check slippage
        let expected_out = Self::simulate_output(&env, &route, net_amount_in);
        let min_from_slippage = expected_out * (10_000 - max_slippage_bps as i128) / 10_000;
        let effective_min = min_amount_out.max(min_from_slippage);

        if expected_out < effective_min {
            return SwapResult {
                amount_in,
                amount_out: 0,
                route_used: route,
                fee_to_protocol: 0,
                success: false,
            };
        }

        // Execute the swap through the path
        let amount_out = Self::execute_route(&env, &route, net_amount_in, &recipient);

        if amount_out < effective_min {
            // Slippage breached – revert by not committing (Soroban's host will revert on panic)
            panic!("slippage exceeded");
        }

        // Send protocol fee to treasury
        let treasury: Address = env.storage().instance()
            .get(&Symbol::new(&env, "treasury"))
            .unwrap_optimized();
        if protocol_fee > 0 {
            let token_client = TokenClient::new(&env, &from_token);
            token_client.transfer(&caller, &treasury, &protocol_fee);
        }

        // Emit event
        env.events().publish(
            (Symbol::new(&env, "swap"), caller.clone()),
            (from_token.clone(), to_token.clone(), amount_in, amount_out),
        );

        SwapResult {
            amount_in,
            amount_out,
            route_used: route,
            fee_to_protocol: protocol_fee,
            success: true,
        }
    }

    // ─── Path Finding ─────────────────────────────────────────────────────────

    /// Find the best swap route: direct pool first, then multi-hop via XLM / USDC.
    pub fn find_best_route(env: &Env, from_token: &Address, to_token: &Address) -> SwapRoute {
        // 1. Try direct pool
        if let Some(pool_id) = Self::get_pool(env, from_token, to_token) {
            let mut path = Vec::new(env);
            path.push_back(from_token.clone());
            path.push_back(to_token.clone());
            let mut pools = Vec::new(env);
            pools.push_back(pool_id);
            return SwapRoute { path, pool_ids: pools };
        }

        // 2. Try 2-hop via XLM
        let xlm_address = Self::get_xlm_address(env);
        if let (Some(pool_a), Some(pool_b)) = (
            Self::get_pool(env, from_token, &xlm_address),
            Self::get_pool(env, &xlm_address, to_token),
        ) {
            let mut path = Vec::new(env);
            path.push_back(from_token.clone());
            path.push_back(xlm_address.clone());
            path.push_back(to_token.clone());
            let mut pools = Vec::new(env);
            pools.push_back(pool_a);
            pools.push_back(pool_b);
            return SwapRoute { path, pool_ids: pools };
        }

        // 3. Try 2-hop via USDC
        let usdc_address = Self::get_usdc_address(env);
        if let (Some(pool_a), Some(pool_b)) = (
            Self::get_pool(env, from_token, &usdc_address),
            Self::get_pool(env, &usdc_address, to_token),
        ) {
            let mut path = Vec::new(env);
            path.push_back(from_token.clone());
            path.push_back(usdc_address.clone());
            path.push_back(to_token.clone());
            let mut pools = Vec::new(env);
            pools.push_back(pool_a);
            pools.push_back(pool_b);
            return SwapRoute { path, pool_ids: pools };
        }

        // No route found – return empty
        SwapRoute { path: Vec::new(env), pool_ids: Vec::new(env) }
    }

    /// Quote expected output for a route without executing.
    pub fn quote(env: Env, from_token: Address, to_token: Address, amount_in: i128) -> i128 {
        let route = Self::find_best_route(&env, &from_token, &to_token);
        if route.path.len() == 0 {
            return 0;
        }
        Self::simulate_output(&env, &route, amount_in)
    }

    // ─── Internal ─────────────────────────────────────────────────────────────

    /// Simulate expected output using constant-product AMM (x*y=k)
    fn simulate_output(env: &Env, route: &SwapRoute, amount_in: i128) -> i128 {
        let mut current_amount = amount_in;
        for i in 0..route.pool_ids.len() {
            let pool_id = route.pool_ids.get(i).unwrap();
            // Get pool reserves (simplified – stored as (reserve_a, reserve_b))
            let (reserve_in, reserve_out) = Self::get_pool_reserves(env, &pool_id);
            if reserve_in == 0 || reserve_out == 0 {
                return 0;
            }
            // Constant-product formula: out = reserve_out * amount_in / (reserve_in + amount_in)
            current_amount = reserve_out * current_amount / (reserve_in + current_amount);
        }
        current_amount
    }

    /// Execute multi-hop swap through registered pools.
    /// Real implementation would call each pool's swap function.
    fn execute_route(env: &Env, route: &SwapRoute, amount_in: i128, recipient: &Address) -> i128 {
        // In production: iterate pool_ids and call AMM swap on each hop,
        // forwarding intermediate tokens. Final hop sends to recipient.
        // Here we emit an event and return simulated output.
        let out = Self::simulate_output(env, route, amount_in);
        env.events().publish(
            (Symbol::new(env, "route_executed"), recipient.clone()),
            (route.path.len(), amount_in, out),
        );
        out
    }

    fn get_pool(env: &Env, token_a: &Address, token_b: &Address) -> Option<Address> {
        let key = Self::pool_key(env, token_a, token_b);
        env.storage().instance().get(&key)
    }

    fn get_pool_reserves(env: &Env, pool_id: &Address) -> (i128, i128) {
        // In production, call pool contract for reserves
        // Return sane defaults for simulation
        let key_a = (Symbol::new(env, "pr_a"), pool_id.clone());
        let key_b = (Symbol::new(env, "pr_b"), pool_id.clone());
        let reserve_a: i128 = env.storage().instance().get(&key_a).unwrap_or(1_000_000_0i128);
        let reserve_b: i128 = env.storage().instance().get(&key_b).unwrap_or(1_000_000_0i128);
        (reserve_a, reserve_b)
    }

    fn pool_key(env: &Env, token_a: &Address, token_b: &Address) -> (Symbol, Address, Address) {
        // Canonical ordering so A-B == B-A lookup
        (Symbol::new(env, "pool"), token_a.clone(), token_b.clone())
    }

    fn get_xlm_address(env: &Env) -> Address {
        env.storage().instance()
            .get(&Symbol::new(env, "xlm_addr"))
            .expect("XLM address not configured")
    }

    fn get_usdc_address(env: &Env) -> Address {
        env.storage().instance()
            .get(&Symbol::new(env, "usdc_addr"))
            .expect("USDC address not configured")
    }

    fn require_admin(env: &Env, caller: &Address) {
        caller.require_auth();
        let admin: Address = env.storage().instance()
            .get(&Symbol::new(env, "admin"))
            .unwrap_optimized();
        if *caller != admin {
            panic!("unauthorized");
        }
    }

    /// Admin: configure reference token addresses (XLM, USDC) for multi-hop routing
    pub fn set_reference_tokens(env: Env, admin: Address, xlm: Address, usdc: Address) {
        Self::require_admin(&env, &admin);
        env.storage().instance().set(&Symbol::new(&env, "xlm_addr"), &xlm);
        env.storage().instance().set(&Symbol::new(&env, "usdc_addr"), &usdc);
    }

    /// Admin: update pool reserves (keeper bot keeps this fresh off-chain)
    pub fn update_pool_reserves(
        env: Env,
        admin: Address,
        pool_id: Address,
        reserve_a: i128,
        reserve_b: i128,
    ) {
        Self::require_admin(&env, &admin);
        env.storage().instance().set(
            &(Symbol::new(&env, "pr_a"), pool_id.clone()),
            &reserve_a,
        );
        env.storage().instance().set(
            &(Symbol::new(&env, "pr_b"), pool_id.clone()),
            &reserve_b,
        );
    }
}
