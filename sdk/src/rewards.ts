import {
  Address,
  Contract,
  SorobanRpc,
  TransactionBuilder,
  Networks,
  BASE_FEE,
  xdr,
  Keypair,
} from 'stellar-sdk';
import { NetworkConfig, RewardError } from './types';

// ─── New Types ─────────────────────────────────────────────────────────────────

export interface RewardStream {
  index: number;
  token: Address;
  ratePerSecond: bigint;
  totalDistributed: bigint;
  rewardPerShare: bigint;
  lastUpdate: number;
  decimals: number;          // 7 = classic SAC, 18 = pure Soroban token
  isActive: boolean;
}

export interface PendingReward {
  streamIndex: number;
  token: Address;
  amount: bigint;
  usdValue: number;          // Estimated USD value (requires price oracle)
}

export interface AutoCompoundSetting {
  token: Address;
  compoundBps: number;       // basis points to reinvest (0–10000)
  claimBps: number;          // basis points to claim directly (sum with compoundBps = 10000)
}

export interface ClaimRecord {
  user: Address;
  streamIndex: number;
  token: Address;
  amount: bigint;
  timestamp: number;
}

export interface RewardsClientConfig {
  contractAddress: Address;
  network: NetworkConfig;
  /** Optional price oracle function: token → USD price */
  priceOracle?: (token: Address) => Promise<number>;
}

// ─── Rewards Client ────────────────────────────────────────────────────────────

/**
 * SDK client for the MultiRewardDistributor contract.
 * Provides getPendingRewards, claimAndConvert, setAutoCompound, getRewardHistory.
 */
export class RewardsClient {
  private contract: Contract;
  private server: SorobanRpc.Server;
  private config: RewardsClientConfig;
  private readonly DUMMY_ACCOUNT =
    'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

  constructor(config: RewardsClientConfig) {
    this.config = config;
    this.contract = new Contract(config.contractAddress.toString());
    this.server = new SorobanRpc.Server(config.network.sorobanRpcUrl);
  }

  // ─── Read Functions ──────────────────────────────────────────────────────────

  /**
   * Fetch all active reward streams.
   */
  async getStreams(): Promise<RewardStream[]> {
    try {
      const result = await this.simulate('get_streams', []);
      return this.parseStreams(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RewardError(`getStreams failed: ${msg}`, 'GET_STREAMS_ERROR');
    }
  }

  /**
   * Get pending reward amounts for a user, broken down by token with USD valuation.
   * @param user          - Stellar Address of the user
   * @param vault         - Vault contract address (used to read user shares)
   * @param userShares    - User's current vault shares
   * @param totalShares   - Vault's total shares
   */
  async getPendingRewards(
    user: Address,
    vault: Address,
    userShares: bigint,
    totalShares: bigint,
  ): Promise<PendingReward[]> {
    try {
      const args = [
        this.addressToScVal(user),
        xdr.ScVal.scvI128(new xdr.Int128Parts({
          hi: xdr.Int64.fromString('0'),
          lo: xdr.Uint64.fromString(userShares.toString()),
        })),
        xdr.ScVal.scvI128(new xdr.Int128Parts({
          hi: xdr.Int64.fromString('0'),
          lo: xdr.Uint64.fromString(totalShares.toString()),
        })),
      ];

      const result = await this.simulate('get_pending_rewards', args);
      const rawEntries = this.parseVec(result); // Vec<(u32, Address, i128)>

      const pending: PendingReward[] = [];
      for (const entry of rawEntries) {
        const [streamIndex, tokenAddr, amount] = this.parseTuple3(entry);
        const usdValue = this.config.priceOracle
          ? await this.config.priceOracle(new Address(tokenAddr)).catch(() => 0)
          : 0;
        pending.push({
          streamIndex: Number(streamIndex),
          token: new Address(tokenAddr),
          amount: BigInt(amount),
          usdValue: usdValue * Number(BigInt(amount)) / 1e7,
        });
      }
      return pending;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RewardError(`getPendingRewards failed: ${msg}`, 'PENDING_REWARDS_ERROR');
    }
  }

  /**
   * Get auto-compound settings for a user.
   */
  async getAutoCompoundConfig(user: Address): Promise<AutoCompoundSetting[]> {
    try {
      const result = await this.simulate('get_auto_compound_config', [
        this.addressToScVal(user),
      ]);
      return this.parseAutoCompoundConfigs(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RewardError(`getAutoCompoundConfig failed: ${msg}`, 'AC_CONFIG_ERROR');
    }
  }

  /**
   * Get reward claim history for a user (most recent `limit` records).
   */
  async getRewardHistory(user: Address, limit = 50): Promise<ClaimRecord[]> {
    try {
      const result = await this.simulate('get_reward_history', [
        this.addressToScVal(user),
        xdr.ScVal.scvU32(limit),
      ]);
      return this.parseClaimHistory(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RewardError(`getRewardHistory failed: ${msg}`, 'HISTORY_ERROR');
    }
  }

  // ─── Write Functions ─────────────────────────────────────────────────────────

  /**
   * Claim rewards from specific streams, optionally swapping everything to a
   * single preferred token in one transaction.
   * @param keyPair       - Signer keypair
   * @param userShares    - Current user vault shares
   * @param totalShares   - Current vault total shares
   * @param streamIndices - Which streams to claim (empty = all)
   * @param convertTo     - Optional target token address for conversion
   */
  async claimAndConvert(
    keyPair: Keypair,
    userShares: bigint,
    totalShares: bigint,
    streamIndices: number[],
    convertTo?: Address,
  ): Promise<{ hash: string; success: boolean; error?: string }> {
    try {
      const account = await this.server.getAccount(keyPair.publicKey());

      const indicesVal = xdr.ScVal.scvVec(
        streamIndices.map((i) => xdr.ScVal.scvU32(i)),
      );
      const convertToVal = convertTo
        ? xdr.ScVal.scvVec([this.addressToScVal(convertTo)])   // Some(address)
        : xdr.ScVal.scvVec([]);                                 // None

      const tx = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: this.getNetworkPassphrase(),
      })
        .addOperation(
          this.contract.call(
            'claim_rewards',
            this.addressToScVal(new Address(keyPair.publicKey())),
            xdr.ScVal.scvI128(new xdr.Int128Parts({
              hi: xdr.Int64.fromString('0'),
              lo: xdr.Uint64.fromString(userShares.toString()),
            })),
            xdr.ScVal.scvI128(new xdr.Int128Parts({
              hi: xdr.Int64.fromString('0'),
              lo: xdr.Uint64.fromString(totalShares.toString()),
            })),
            indicesVal,
            convertToVal,
          ),
        )
        .setTimeout(30)
        .build();

      const prepared = await this.server.prepareTransaction(tx);
      prepared.sign(keyPair);
      const result = await this.server.sendTransaction(prepared);

      const isError = result.status === 'ERROR';
      return {
        hash: result.hash,
        success: !isError,
        error: isError ? result.errorResult?.toXDR('base64') : undefined,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RewardError(`claimAndConvert failed: ${msg}`, 'CLAIM_ERROR');
    }
  }

  /**
   * Configure auto-compound preferences for a token.
   * @param keyPair       - User's keypair
   * @param settings      - Array of token/compound percent pairs
   */
  async setAutoCompound(
    keyPair: Keypair,
    settings: Array<{ token: Address; compoundPct: number }>,
  ): Promise<{ hash: string; success: boolean }> {
    try {
      const account = await this.server.getAccount(keyPair.publicKey());

      const configVec = xdr.ScVal.scvVec(
        settings.map(({ token, compoundPct }) => {
          const compoundBps = Math.round(compoundPct * 100);
          const claimBps = 10_000 - compoundBps;
          return xdr.ScVal.scvMap([
            new xdr.ScMapEntry({
              key: xdr.ScVal.scvSymbol('token'),
              val: this.addressToScVal(token),
            }),
            new xdr.ScMapEntry({
              key: xdr.ScVal.scvSymbol('compound_bps'),
              val: xdr.ScVal.scvU32(compoundBps),
            }),
            new xdr.ScMapEntry({
              key: xdr.ScVal.scvSymbol('claim_bps'),
              val: xdr.ScVal.scvU32(claimBps),
            }),
          ]);
        }),
      );

      const tx = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: this.getNetworkPassphrase(),
      })
        .addOperation(
          this.contract.call(
            'set_auto_compound_config',
            this.addressToScVal(new Address(keyPair.publicKey())),
            configVec,
          ),
        )
        .setTimeout(30)
        .build();

      const prepared = await this.server.prepareTransaction(tx);
      prepared.sign(keyPair);
      const result = await this.server.sendTransaction(prepared);

      return {
        hash: result.hash,
        success: result.status !== 'ERROR',
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RewardError(`setAutoCompound failed: ${msg}`, 'AUTO_COMPOUND_ERROR');
    }
  }

  /**
   * Emergency exit: withdraw all pending rewards even if reward contracts are paused.
   */
  async emergencyClaim(
    keyPair: Keypair,
    userShares: bigint,
  ): Promise<{ hash: string; success: boolean }> {
    try {
      const account = await this.server.getAccount(keyPair.publicKey());

      const tx = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: this.getNetworkPassphrase(),
      })
        .addOperation(
          this.contract.call(
            'emergency_claim',
            this.addressToScVal(new Address(keyPair.publicKey())),
            xdr.ScVal.scvI128(new xdr.Int128Parts({
              hi: xdr.Int64.fromString('0'),
              lo: xdr.Uint64.fromString(userShares.toString()),
            })),
          ),
        )
        .setTimeout(30)
        .build();

      const prepared = await this.server.prepareTransaction(tx);
      prepared.sign(keyPair);
      const result = await this.server.sendTransaction(prepared);

      return {
        hash: result.hash,
        success: result.status !== 'ERROR',
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RewardError(`emergencyClaim failed: ${msg}`, 'EMERGENCY_CLAIM_ERROR');
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────────

  private async simulate(method: string, args: xdr.ScVal[]): Promise<xdr.ScVal> {
    const account = await this.server.getAccount(this.DUMMY_ACCOUNT);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.getNetworkPassphrase(),
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (SorobanRpc.Api.isSimulationError(sim)) {
      throw new Error(sim.error);
    }
    const success = sim as SorobanRpc.Api.SimulateTransactionSuccessResponse;
    if (!success.result) throw new Error('No simulation result');
    return success.result.retval;
  }

  private getNetworkPassphrase(): string {
    switch (this.config.network.network) {
      case 'mainnet':  return Networks.PUBLIC;
      case 'testnet':  return Networks.TESTNET;
      case 'futurenet': return Networks.FUTURENET;
      default: throw new RewardError('Invalid network', 'INVALID_NETWORK');
    }
  }

  private addressToScVal(address: Address): xdr.ScVal {
    return xdr.ScVal.scvAddress(address.toScAddress());
  }

  /** Parse an ScVal address back to a Stellar address string. */
  private scValToAddressStr(val: xdr.ScVal): string {
    try {
      const scAddress = val.address();
      if (!scAddress) return '';
      return Address.fromScAddress(scAddress).toString();
    } catch {
      return '';
    }
  }

  private parseVec(val: xdr.ScVal): xdr.ScVal[] {
    return val.vec()?.map((v: xdr.ScVal) => v) ?? [];
  }

  private parseTuple3(val: xdr.ScVal): [string, string, string] {
    const items = val.vec() ?? [];
    return [
      items[0]?.u32()?.toString() ?? '0',
      this.scValToAddressStr(items[1] ?? xdr.ScVal.scvVoid()),
      items[2]?.i128()?.lo()?.toString() ?? '0',
    ];
  }

  /** Extract a map from an ScVal into a plain object keyed by symbol name. */
  private scMapToRecord(val: xdr.ScVal): Record<string, xdr.ScVal> {
    const entries = val.map() ?? [];
    const record: Record<string, xdr.ScVal> = {};
    for (const entry of entries) {
      const key = entry.key().sym();
      if (key !== undefined) {
        record[key.toString()] = entry.val();
      }
    }
    return record;
  }

  private parseStreams(val: xdr.ScVal): RewardStream[] {
    return this.parseVec(val).map((entry, idx) => {
      const fields = this.scMapToRecord(entry);
      return {
        index: idx,
        token: new Address(
          this.scValToAddressStr(fields['token'] ?? xdr.ScVal.scvVoid()),
        ),
        ratePerSecond: BigInt(fields['rate_per_second']?.i128()?.lo()?.toString() ?? '0'),
        totalDistributed: BigInt(fields['total_distributed']?.i128()?.lo()?.toString() ?? '0'),
        rewardPerShare: BigInt(fields['reward_per_share']?.i128()?.lo()?.toString() ?? '0'),
        lastUpdate: Number(fields['last_update']?.u64()?.toString() ?? '0'),
        decimals: fields['decimals']?.u32() ?? 7,
        isActive: (fields['is_active']?.value() as boolean | undefined) ?? false,
      };
    });
  }

  private parseAutoCompoundConfigs(val: xdr.ScVal): AutoCompoundSetting[] {
    return this.parseVec(val).map((entry) => {
      const fields = this.scMapToRecord(entry);
      return {
        token: new Address(
          this.scValToAddressStr(fields['token'] ?? xdr.ScVal.scvVoid()),
        ),
        compoundBps: fields['compound_bps']?.u32() ?? 0,
        claimBps: fields['claim_bps']?.u32() ?? 10000,
      };
    });
  }

  private parseClaimHistory(val: xdr.ScVal): ClaimRecord[] {
    return this.parseVec(val).map((entry) => {
      const fields = this.scMapToRecord(entry);
      return {
        user: new Address(
          this.scValToAddressStr(fields['user'] ?? xdr.ScVal.scvVoid()),
        ),
        streamIndex: fields['stream_index']?.u32() ?? 0,
        token: new Address(
          this.scValToAddressStr(fields['token'] ?? xdr.ScVal.scvVoid()),
        ),
        amount: BigInt(fields['amount']?.i128()?.lo()?.toString() ?? '0'),
        timestamp: Number(fields['timestamp']?.u64()?.toString() ?? '0'),
      };
    });
  }
}
