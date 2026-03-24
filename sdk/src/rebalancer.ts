import { 
  Address, 
  Contract, 
  SorobanRpc, 
  TransactionBuilder, 
  Networks,
  BASE_FEE,
  xdr
} from 'stellar-sdk';
import {
  RebalanceStrategy,
  RebalanceProposal,
  RebalanceHistory,
  PoolAllocation,
  TransactionOptions,
  TransactionResult,
  RebalanceError,
  NetworkConfig
} from './types';

export class RebalancerClient {
  private contract: Contract;
  private server: SorobanRpc.Server;
  private networkConfig: NetworkConfig;

  constructor(networkConfig: NetworkConfig) {
    this.contract = new Contract(networkConfig.contracts.rebalanceEngine.toString());
    this.server = new SorobanRpc.Server(networkConfig.sorobanRpcUrl);
    this.networkConfig = networkConfig;
  }

  /**
   * Create a new rebalance strategy
   */
  async createStrategy(
    adminKeyPair: any,
    name: string,
    riskLevel: number,
    minApyThreshold: number,
    maxIlRisk: number,
    rebalanceFrequency: number,
    allocations: PoolAllocation[],
    options?: TransactionOptions
  ): Promise<TransactionResult & { strategyId: number }> {
    try {
      const account = await this.server.getAccount(adminKeyPair.publicKey());
      
      const tx = new TransactionBuilder(account, {
        fee: options?.gasLimit ? `${options.gasLimit}` : BASE_FEE,
        networkPassphrase: this.getNetworkPassphrase()
      })
        .addOperation(
          this.contract.call(
            'create_strategy',
            xdr.ScVal.scvString(name),
            xdr.ScVal.scvU32(riskLevel),
            xdr.ScVal.scvU32(minApyThreshold),
            xdr.ScVal.scvU32(maxIlRisk),
            xdr.ScVal.scvU32(rebalanceFrequency),
            this.formatAllocations(allocations)
          )
        )
        .setTimeout(options?.timeout || 30)
        .build();

      const signedTx = adminKeyPair.sign(tx);
      const result = await this.server.sendTransaction(signedTx);
      const isError = result.status === 'ERROR';
      
      if (!isError) {
        const txResult = await this.server.getTransaction(result.hash);
        if (txResult.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
          const retval = (txResult as SorobanRpc.Api.GetSuccessfulTransactionResponse).returnValue;
          const strategyId = retval?.u32() ?? 0;
          return {
            hash: result.hash,
            success: true,
            gasUsed: 0,
            strategyId
          };
        }
      }

      return {
        hash: result.hash,
        success: false,
        gasUsed: 0,
        error: result.errorResult?.toXDR('base64'),
        strategyId: 0
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`Create strategy failed: ${msg}`, 'CREATE_STRATEGY_ERROR');
    }
  }

  /**
   * Update an existing strategy
   */
  async updateStrategy(
    adminKeyPair: any,
    strategyId: number,
    name: string,
    riskLevel: number,
    minApyThreshold: number,
    maxIlRisk: number,
    rebalanceFrequency: number,
    allocations: PoolAllocation[],
    options?: TransactionOptions
  ): Promise<TransactionResult> {
    try {
      const account = await this.server.getAccount(adminKeyPair.publicKey());
      
      const tx = new TransactionBuilder(account, {
        fee: options?.gasLimit ? `${options.gasLimit}` : BASE_FEE,
        networkPassphrase: this.getNetworkPassphrase()
      })
        .addOperation(
          this.contract.call(
            'update_strategy',
            xdr.ScVal.scvU32(strategyId),
            xdr.ScVal.scvString(name),
            xdr.ScVal.scvU32(riskLevel),
            xdr.ScVal.scvU32(minApyThreshold),
            xdr.ScVal.scvU32(maxIlRisk),
            xdr.ScVal.scvU32(rebalanceFrequency),
            this.formatAllocations(allocations)
          )
        )
        .setTimeout(options?.timeout || 30)
        .build();

      const signedTx = adminKeyPair.sign(tx);
      const result = await this.server.sendTransaction(signedTx);
      const isError = result.status === 'ERROR';
      
      return {
        hash: result.hash,
        success: !isError,
        gasUsed: 0,
        error: isError ? result.errorResult?.toXDR('base64') : undefined
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`Update strategy failed: ${msg}`, 'UPDATE_STRATEGY_ERROR');
    }
  }

  /**
   * Analyze rebalance opportunities for a strategy
   */
  async analyzeRebalanceOpportunities(
    strategyId: number
  ): Promise<RebalanceProposal[]> {
    try {
      const result = await this.server.simulateTransaction(
        new TransactionBuilder(
          await this.server.getAccount('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
          {
            fee: BASE_FEE,
            networkPassphrase: this.getNetworkPassphrase()
          }
        )
          .addOperation(this.contract.call('analyze_rebalance_opportunities', xdr.ScVal.scvU32(strategyId)))
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to analyze rebalance opportunities');

      return this.parseRebalanceProposals(success.result.retval);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`Analysis failed: ${msg}`, 'ANALYSIS_ERROR');
    }
  }

  /**
   * Execute a rebalance proposal
   */
  async executeRebalance(
    userKeyPair: any,
    proposal: RebalanceProposal,
    options?: TransactionOptions
  ): Promise<TransactionResult> {
    try {
      const account = await this.server.getAccount(userKeyPair.publicKey());
      
      const tx = new TransactionBuilder(account, {
        fee: options?.gasLimit ? `${options.gasLimit}` : BASE_FEE,
        networkPassphrase: this.getNetworkPassphrase()
      })
        .addOperation(
          this.contract.call(
            'execute_rebalance',
            xdr.ScVal.scvAddress(new Address(userKeyPair.publicKey()).toScAddress()),
            this.formatRebalanceProposal(proposal)
          )
        )
        .setTimeout(options?.timeout || 30)
        .build();

      const signedTx = userKeyPair.sign(tx);
      const result = await this.server.sendTransaction(signedTx);
      const isError = result.status === 'ERROR';

      return {
        hash: result.hash,
        success: !isError,
        gasUsed: 0,
        error: isError ? result.errorResult?.toXDR('base64') : undefined
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`Execute rebalance failed: ${msg}`, 'EXECUTE_ERROR');
    }
  }

  /**
   * Get all strategies
   */
  async getStrategies(): Promise<RebalanceStrategy[]> {
    try {
      const result = await this.server.simulateTransaction(
        new TransactionBuilder(
          await this.server.getAccount('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
          {
            fee: BASE_FEE,
            networkPassphrase: this.getNetworkPassphrase()
          }
        )
          .addOperation(this.contract.call('get_strategies'))
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to get strategies');

      return this.parseStrategies(success.result.retval);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`Failed to get strategies: ${msg}`, 'GET_STRATEGIES_ERROR');
    }
  }

  /**
   * Get specific strategy
   */
  async getStrategy(strategyId: number): Promise<RebalanceStrategy> {
    try {
      const result = await this.server.simulateTransaction(
        new TransactionBuilder(
          await this.server.getAccount('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
          {
            fee: BASE_FEE,
            networkPassphrase: this.getNetworkPassphrase()
          }
        )
          .addOperation(this.contract.call('get_strategy', xdr.ScVal.scvU32(strategyId)))
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to get strategy');

      return this.parseStrategy(success.result.retval);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`Failed to get strategy: ${msg}`, 'GET_STRATEGY_ERROR');
    }
  }

  /**
   * Get rebalance history
   */
  async getHistory(limit: number = 100): Promise<RebalanceHistory[]> {
    try {
      const result = await this.server.simulateTransaction(
        new TransactionBuilder(
          await this.server.getAccount('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
          {
            fee: BASE_FEE,
            networkPassphrase: this.getNetworkPassphrase()
          }
        )
          .addOperation(this.contract.call('get_history', xdr.ScVal.scvU32(limit)))
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to get history');

      return this.parseHistory(success.result.retval);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`Failed to get history: ${msg}`, 'GET_HISTORY_ERROR');
    }
  }

  /**
   * Get current allocations for a strategy
   */
  async getCurrentAllocations(strategyId: number): Promise<PoolAllocation[]> {
    try {
      const result = await this.server.simulateTransaction(
        new TransactionBuilder(
          await this.server.getAccount('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
          {
            fee: BASE_FEE,
            networkPassphrase: this.getNetworkPassphrase()
          }
        )
          .addOperation(this.contract.call('get_current_allocations', xdr.ScVal.scvU32(strategyId)))
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to get current allocations');

      return this.parseAllocations(success.result.retval);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`Failed to get allocations: ${msg}`, 'GET_ALLOCATIONS_ERROR');
    }
  }

  /**
   * Calculate impermanent loss for a pool
   */
  async calculateImpermanentLoss(
    poolId: Address,
    priceRatio: number,
    initialPriceRatio: number
  ): Promise<number> {
    try {
      const result = await this.server.simulateTransaction(
        new TransactionBuilder(
          await this.server.getAccount('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
          {
            fee: BASE_FEE,
            networkPassphrase: this.getNetworkPassphrase()
          }
        )
          .addOperation(
            this.contract.call(
              'calculate_impermanent_loss',
              xdr.ScVal.scvAddress(poolId.toScAddress()),
              xdr.ScVal.scvU32(Math.round(priceRatio * 10000)),
              xdr.ScVal.scvU32(Math.round(initialPriceRatio * 10000))
            )
          )
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to calculate impermanent loss');

      return (success.result.retval.u32() ?? 0) / 10000;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`IL calculation failed: ${msg}`, 'IL_CALCULATION_ERROR');
    }
  }

  /**
   * Simulate rebalance before execution
   */
  async simulateRebalance(
    strategyId: number,
    currentAllocations: PoolAllocation[],
    marketConditions: any
  ): Promise<{
    proposals: RebalanceProposal[];
    expectedApyImprovement: number;
    estimatedGasCost: bigint;
    riskAssessment: number;
  }> {
    try {
      const proposals = await this.analyzeRebalanceOpportunities(strategyId);
      
      let totalApyImprovement = 0;
      for (const proposal of proposals) {
        totalApyImprovement += proposal.expectedApyImprovement;
      }
      
      let totalGasCost = 0n;
      for (const proposal of proposals) {
        totalGasCost += proposal.estimatedGasCost;
      }
      
      const riskAssessment = this.calculateRiskAssessment(proposals, marketConditions);
      
      return {
        proposals,
        expectedApyImprovement: totalApyImprovement / Math.max(proposals.length, 1),
        estimatedGasCost: totalGasCost,
        riskAssessment
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`Simulation failed: ${msg}`, 'SIMULATION_ERROR');
    }
  }

  /**
   * Pause rebalance engine (admin only)
   */
  async pause(adminKeyPair: any, options?: TransactionOptions): Promise<TransactionResult> {
    try {
      const account = await this.server.getAccount(adminKeyPair.publicKey());
      
      const tx = new TransactionBuilder(account, {
        fee: options?.gasLimit ? `${options.gasLimit}` : BASE_FEE,
        networkPassphrase: this.getNetworkPassphrase()
      })
        .addOperation(
          this.contract.call(
            'pause',
            xdr.ScVal.scvAddress(new Address(adminKeyPair.publicKey()).toScAddress()),
          )
        )
        .setTimeout(options?.timeout || 30)
        .build();

      const signedTx = adminKeyPair.sign(tx);
      const result = await this.server.sendTransaction(signedTx);
      const isError = result.status === 'ERROR';
      
      return {
        hash: result.hash,
        success: !isError,
        gasUsed: 0,
        error: isError ? result.errorResult?.toXDR('base64') : undefined
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`Pause failed: ${msg}`, 'PAUSE_ERROR');
    }
  }

  /**
   * Unpause rebalance engine (admin only)
   */
  async unpause(adminKeyPair: any, options?: TransactionOptions): Promise<TransactionResult> {
    try {
      const account = await this.server.getAccount(adminKeyPair.publicKey());
      
      const tx = new TransactionBuilder(account, {
        fee: options?.gasLimit ? `${options.gasLimit}` : BASE_FEE,
        networkPassphrase: this.getNetworkPassphrase()
      })
        .addOperation(
          this.contract.call(
            'unpause',
            xdr.ScVal.scvAddress(new Address(adminKeyPair.publicKey()).toScAddress()),
          )
        )
        .setTimeout(options?.timeout || 30)
        .build();

      const signedTx = adminKeyPair.sign(tx);
      const result = await this.server.sendTransaction(signedTx);
      const isError = result.status === 'ERROR';
      
      return {
        hash: result.hash,
        success: !isError,
        gasUsed: 0,
        error: isError ? result.errorResult?.toXDR('base64') : undefined
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new RebalanceError(`Unpause failed: ${msg}`, 'UNPAUSE_ERROR');
    }
  }

  // ─── Helper methods ────────────────────────────────────────────────────────────

  private getNetworkPassphrase(): string {
    switch (this.networkConfig.network) {
      case 'mainnet':
        return Networks.PUBLIC;
      case 'testnet':
        return Networks.TESTNET;
      case 'futurenet':
        return Networks.FUTURENET;
      default:
        throw new RebalanceError('Invalid network configuration', 'INVALID_NETWORK');
    }
  }

  private scAddrStr(val: xdr.ScVal | undefined): string {
    if (!val) return '';
    try {
      const addr = val.address();
      return addr ? Address.fromScAddress(addr).toString() : '';
    } catch {
      return '';
    }
  }

  private scMapToRecord(val: xdr.ScVal): Record<string, xdr.ScVal> {
    const entries = val.map() ?? [];
    const record: Record<string, xdr.ScVal> = {};
    for (const entry of entries) {
      const sym = entry.key().sym();
      if (sym !== undefined) record[sym.toString()] = entry.val();
    }
    return record;
  }

  private formatAllocations(allocations: PoolAllocation[]): xdr.ScVal {
    return xdr.ScVal.scvVec(
      allocations.map(alloc =>
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('pool_id'),   val: xdr.ScVal.scvAddress(alloc.poolId.toScAddress()) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('token_a'),   val: xdr.ScVal.scvAddress(alloc.tokenA.toScAddress()) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('token_b'),   val: xdr.ScVal.scvAddress(alloc.tokenB.toScAddress()) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('allocation_percent'), val: xdr.ScVal.scvU32(alloc.allocationPercent) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('target_apy'),  val: xdr.ScVal.scvU32(alloc.targetApy) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('current_apy'), val: xdr.ScVal.scvU32(alloc.currentApy) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('il_risk'),     val: xdr.ScVal.scvU32(alloc.impermanentLossRisk) }),
        ])
      )
    );
  }

  private formatRebalanceProposal(proposal: RebalanceProposal): xdr.ScVal {
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('from_pool'), val: xdr.ScVal.scvAddress(proposal.fromPool.toScAddress()) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('to_pool'),   val: xdr.ScVal.scvAddress(proposal.toPool.toScAddress()) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount_a'),  val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString(proposal.amountA.toString()) })) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount_b'),  val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString(proposal.amountB.toString()) })) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('expected_apy_improvement'), val: xdr.ScVal.scvU32(Math.round(proposal.expectedApyImprovement)) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('estimated_gas_cost'), val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString(proposal.estimatedGasCost.toString()) })) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('timestamp'), val: xdr.ScVal.scvU64(xdr.Uint64.fromString(proposal.timestamp.toString())) }),
    ]);
  }

  private parseRebalanceProposals(returnValue: xdr.ScVal): RebalanceProposal[] {
    const items = returnValue.vec() ?? [];
    return items.map(item => {
      const f = this.scMapToRecord(item);
      return {
        fromPool: new Address(this.scAddrStr(f['from_pool'])),
        toPool: new Address(this.scAddrStr(f['to_pool'])),
        amountA: BigInt(f['amount_a']?.i128()?.lo()?.toString() ?? '0'),
        amountB: BigInt(f['amount_b']?.i128()?.lo()?.toString() ?? '0'),
        expectedApyImprovement: f['expected_apy_improvement']?.u32() ?? 0,
        estimatedGasCost: BigInt(f['estimated_gas_cost']?.i128()?.lo()?.toString() ?? '0'),
        timestamp: Number(f['timestamp']?.u64()?.toString() ?? '0'),
      };
    });
  }

  private parseStrategies(returnValue: xdr.ScVal): RebalanceStrategy[] {
    const items = returnValue.vec() ?? [];
    return items.map(item => {
      const f = this.scMapToRecord(item);
      return {
        strategyId: f['strategy_id']?.u32() ?? 0,
        name: f['name']?.str()?.toString() ?? '',
        riskLevel: f['risk_level']?.u32() ?? 0,
        minApyThreshold: f['min_apy_threshold']?.u32() ?? 0,
        maxIlRisk: f['max_il_risk']?.u32() ?? 0,
        rebalanceFrequency: f['rebalance_frequency']?.u32() ?? 0,
        allocations: this.parseAllocations(f['allocations'] ?? xdr.ScVal.scvVec([])),
      };
    });
  }

  private parseStrategy(returnValue: xdr.ScVal): RebalanceStrategy {
    const f = this.scMapToRecord(returnValue);
    return {
      strategyId: f['strategy_id']?.u32() ?? 0,
      name: f['name']?.str()?.toString() ?? '',
      riskLevel: f['risk_level']?.u32() ?? 0,
      minApyThreshold: f['min_apy_threshold']?.u32() ?? 0,
      maxIlRisk: f['max_il_risk']?.u32() ?? 0,
      rebalanceFrequency: f['rebalance_frequency']?.u32() ?? 0,
      allocations: this.parseAllocations(f['allocations'] ?? xdr.ScVal.scvVec([])),
    };
  }

  private parseAllocations(returnValue: xdr.ScVal): PoolAllocation[] {
    const items = returnValue.vec() ?? [];
    return items.map(item => {
      const f = this.scMapToRecord(item);
      return {
        poolId: new Address(this.scAddrStr(f['pool_id'])),
        tokenA: new Address(this.scAddrStr(f['token_a'])),
        tokenB: new Address(this.scAddrStr(f['token_b'])),
        allocationPercent: f['allocation_percent']?.u32() ?? 0,
        targetApy: f['target_apy']?.u32() ?? 0,
        currentApy: f['current_apy']?.u32() ?? 0,
        impermanentLossRisk: f['il_risk']?.u32() ?? 0,
      };
    });
  }

  private parseHistory(returnValue: xdr.ScVal): RebalanceHistory[] {
    const items = returnValue.vec() ?? [];
    return items.map(item => {
      const f = this.scMapToRecord(item);
      return {
        timestamp: Number(f['timestamp']?.u64()?.toString() ?? '0'),
        fromPool: new Address(this.scAddrStr(f['from_pool'])),
        toPool: new Address(this.scAddrStr(f['to_pool'])),
        amountMoved: BigInt(f['amount_moved']?.i128()?.lo()?.toString() ?? '0'),
        apyBefore: f['apy_before']?.u32() ?? 0,
        apyAfter: f['apy_after']?.u32() ?? 0,
        success: (f['success']?.value() as boolean | undefined) ?? false,
      };
    });
  }

  private calculateRiskAssessment(proposals: RebalanceProposal[], marketConditions: any): number {
    let totalRisk = 0;
    for (const proposal of proposals) {
      totalRisk += proposal.expectedApyImprovement / 100;
    }
    const volatilityFactor = (marketConditions as { volatility?: number }).volatility ?? 1;
    totalRisk *= volatilityFactor;
    return Math.min(Math.max(totalRisk, 0), 100);
  }
}
