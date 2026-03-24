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
  VaultInfo,
  UserPosition,
  VaultMetrics,
  DepositParams,
  WithdrawParams,
  TransactionOptions,
  TransactionResult,
  VaultError,
  NetworkConfig
} from './types';

export class VaultClient {
  private contract: Contract;
  private server: SorobanRpc.Server;
  private networkConfig: NetworkConfig;

  constructor(
    vaultAddress: string,
    networkConfig: NetworkConfig
  ) {
    this.contract = new Contract(vaultAddress);
    this.server = new SorobanRpc.Server(networkConfig.sorobanRpcUrl);
    this.networkConfig = networkConfig;
  }

  /**
   * Deposit tokens into the vault
   */
  async deposit(
    userKeyPair: any,
    params: DepositParams,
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
            'deposit',
            ...this.prepareDepositArgs(params)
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
      throw new VaultError(`Deposit failed: ${msg}`, 'DEPOSIT_ERROR');
    }
  }

  /**
   * Withdraw tokens from the vault
   */
  async withdraw(
    userKeyPair: any,
    params: WithdrawParams,
    options?: TransactionOptions
  ): Promise<TransactionResult & { amountA: bigint; amountB: bigint }> {
    try {
      const account = await this.server.getAccount(userKeyPair.publicKey());
      
      const tx = new TransactionBuilder(account, {
        fee: options?.gasLimit ? `${options.gasLimit}` : BASE_FEE,
        networkPassphrase: this.getNetworkPassphrase()
      })
        .addOperation(
          this.contract.call(
            'withdraw',
            ...this.prepareWithdrawArgs(params)
          )
        )
        .setTimeout(options?.timeout || 30)
        .build();

      const signedTx = userKeyPair.sign(tx);
      const sendResult = await this.server.sendTransaction(signedTx);
      const isError = sendResult.status === 'ERROR';

      if (!isError) {
        // Poll for the final transaction result to get the return value
        const txResult = await this.server.getTransaction(sendResult.hash);
        if (txResult.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
          const retval = (txResult as SorobanRpc.Api.GetSuccessfulTransactionResponse).returnValue;
          const returnValue = this.parseWithdrawResult(retval ?? xdr.ScVal.scvVoid());
          return {
            hash: sendResult.hash,
            success: true,
            gasUsed: 0,
            amountA: returnValue.amountA,
            amountB: returnValue.amountB
          };
        }
      }

      return {
        hash: sendResult.hash,
        success: false,
        gasUsed: 0,
        error: sendResult.errorResult?.toXDR('base64'),
        amountA: 0n,
        amountB: 0n
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new VaultError(`Withdraw failed: ${msg}`, 'WITHDRAW_ERROR');
    }
  }

  /**
   * Trigger harvest and auto-compounding
   */
  async harvest(
    userKeyPair: any,
    options?: TransactionOptions
  ): Promise<TransactionResult> {
    try {
      const account = await this.server.getAccount(userKeyPair.publicKey());
      
      const tx = new TransactionBuilder(account, {
        fee: options?.gasLimit ? `${options.gasLimit}` : BASE_FEE,
        networkPassphrase: this.getNetworkPassphrase()
      })
        .addOperation(this.contract.call('harvest'))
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
      throw new VaultError(`Harvest failed: ${msg}`, 'HARVEST_ERROR');
    }
  }

  /**
   * Get vault information
   */
  async getVaultInfo(): Promise<VaultInfo> {
    try {
      const result = await this.server.simulateTransaction(
        new TransactionBuilder(
          await this.server.getAccount('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
          {
            fee: BASE_FEE,
            networkPassphrase: this.getNetworkPassphrase()
          }
        )
          .addOperation(this.contract.call('get_vault_info'))
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to get vault info');

      return this.parseVaultInfo(success.result.retval);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new VaultError(`Failed to get vault info: ${msg}`, 'GET_INFO_ERROR');
    }
  }

  /**
   * Get vault metrics
   */
  async getMetrics(): Promise<VaultMetrics> {
    try {
      const result = await this.server.simulateTransaction(
        new TransactionBuilder(
          await this.server.getAccount('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
          {
            fee: BASE_FEE,
            networkPassphrase: this.getNetworkPassphrase()
          }
        )
          .addOperation(this.contract.call('get_metrics'))
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to get metrics');

      return this.parseMetrics(success.result.retval);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new VaultError(`Failed to get metrics: ${msg}`, 'GET_METRICS_ERROR');
    }
  }

  /**
   * Get user position
   */
  async getUserPosition(userAddress: Address): Promise<UserPosition> {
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
              'get_user_position',
              xdr.ScVal.scvAddress(userAddress.toScAddress()),
            )
          )
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to get user position');

      return this.parseUserPosition(success.result.retval);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new VaultError(`Failed to get user position: ${msg}`, 'GET_POSITION_ERROR');
    }
  }

  /**
   * Get current APY
   */
  async getAPY(): Promise<number> {
    try {
      const result = await this.server.simulateTransaction(
        new TransactionBuilder(
          await this.server.getAccount('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
          {
            fee: BASE_FEE,
            networkPassphrase: this.getNetworkPassphrase()
          }
        )
          .addOperation(this.contract.call('get_apy'))
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to get APY');

      return Number(success.result.retval.u32() ?? 0);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new VaultError(`Failed to get APY: ${msg}`, 'GET_APY_ERROR');
    }
  }

  /**
   * Get Total Value Locked
   */
  async getTVL(): Promise<bigint> {
    try {
      const result = await this.server.simulateTransaction(
        new TransactionBuilder(
          await this.server.getAccount('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
          {
            fee: BASE_FEE,
            networkPassphrase: this.getNetworkPassphrase()
          }
        )
          .addOperation(this.contract.call('get_tvl'))
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to get TVL');

      return BigInt(success.result.retval.i128()?.lo()?.toString() ?? '0');
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new VaultError(`Failed to get TVL: ${msg}`, 'GET_TVL_ERROR');
    }
  }

  /**
   * Check if vault is paused
   */
  async isPaused(): Promise<boolean> {
    try {
      const result = await this.server.simulateTransaction(
        new TransactionBuilder(
          await this.server.getAccount('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
          {
            fee: BASE_FEE,
            networkPassphrase: this.getNetworkPassphrase()
          }
        )
          .addOperation(this.contract.call('is_paused'))
          .build()
      );

      if (SorobanRpc.Api.isSimulationError(result)) {
        throw new Error(`Simulation error: ${result.error}`);
      }
      const success = result as SorobanRpc.Api.SimulateTransactionSuccessResponse;
      if (!success.result) throw new Error('Failed to check pause status');

      return (success.result.retval.value() as boolean | undefined) ?? false;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new VaultError(`Failed to check pause status: ${msg}`, 'PAUSE_CHECK_ERROR');
    }
  }

  /**
   * Pause vault (admin only)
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
      throw new VaultError(`Pause failed: ${msg}`, 'PAUSE_ERROR');
    }
  }

  /**
   * Unpause vault (admin only)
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
      throw new VaultError(`Unpause failed: ${msg}`, 'UNPAUSE_ERROR');
    }
  }

  // Helper methods
  private getNetworkPassphrase(): string {
    switch (this.networkConfig.network) {
      case 'mainnet':
        return Networks.PUBLIC;
      case 'testnet':
        return Networks.TESTNET;
      case 'futurenet':
        return Networks.FUTURENET;
      default:
        throw new VaultError('Invalid network configuration', 'INVALID_NETWORK');
    }
  }

  private prepareDepositArgs(params: DepositParams): xdr.ScVal[] {
    return [
      xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString(params.amountA.toString()) })),
      xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString(params.amountB.toString()) })),
      xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString(params.minShares.toString()) })),
    ];
  }

  private prepareWithdrawArgs(params: WithdrawParams): xdr.ScVal[] {
    return [
      xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString(params.shares.toString()) })),
      xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString(params.minAmountA.toString()) })),
      xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString(params.minAmountB.toString()) })),
    ];
  }

  private scMapToRecord(returnValue: xdr.ScVal): Record<string, xdr.ScVal> {
    const entries = returnValue.map() ?? [];
    const record: Record<string, xdr.ScVal> = {};
    for (const entry of entries) {
      const sym = entry.key().sym();
      if (sym !== undefined) record[sym.toString()] = entry.val();
    }
    return record;
  }

  private parseVaultInfo(returnValue: xdr.ScVal): VaultInfo {
    const f = this.scMapToRecord(returnValue);
    return {
      name: f['name']?.str()?.toString() ?? '',
      tokenA: new Address(f['token_a']?.address() ? Address.fromScAddress(f['token_a'].address()!).toString() : ''),
      tokenB: new Address(f['token_b']?.address() ? Address.fromScAddress(f['token_b'].address()!).toString() : ''),
      poolId: new Address(f['pool_id']?.address() ? Address.fromScAddress(f['pool_id'].address()!).toString() : ''),
      strategyId: f['strategy_id']?.u32() ?? 0,
      feeRate: f['fee_rate']?.u32() ?? 0,
      harvestFee: f['harvest_fee']?.u32() ?? 0,
      withdrawalFee: f['withdrawal_fee']?.u32() ?? 0,
    };
  }

  private parseMetrics(returnValue: xdr.ScVal): VaultMetrics {
    const f = this.scMapToRecord(returnValue);
    return {
      totalShares: BigInt(f['total_shares']?.i128()?.lo()?.toString() ?? '0'),
      totalAmountA: BigInt(f['total_amount_a']?.i128()?.lo()?.toString() ?? '0'),
      totalAmountB: BigInt(f['total_amount_b']?.i128()?.lo()?.toString() ?? '0'),
      apy: f['apy']?.u32() ?? 0,
      tvl: BigInt(f['tvl']?.i128()?.lo()?.toString() ?? '0'),
      lastHarvest: Number(f['last_harvest']?.u64()?.toString() ?? '0'),
    };
  }

  private parseUserPosition(returnValue: xdr.ScVal): UserPosition {
    const f = this.scMapToRecord(returnValue);
    return {
      shares: BigInt(f['shares']?.i128()?.lo()?.toString() ?? '0'),
      lastHarvest: Number(f['last_harvest']?.u64()?.toString() ?? '0'),
      depositedAmountA: BigInt(f['deposited_amount_a']?.i128()?.lo()?.toString() ?? '0'),
      depositedAmountB: BigInt(f['deposited_amount_b']?.i128()?.lo()?.toString() ?? '0'),
    };
  }

  private parseWithdrawResult(returnValue: xdr.ScVal): { amountA: bigint; amountB: bigint } {
    const items = returnValue.vec() ?? [];
    return {
      amountA: BigInt(items[0]?.i128()?.lo()?.toString() ?? '0'),
      amountB: BigInt(items[1]?.i128()?.lo()?.toString() ?? '0'),
    };
  }
}
