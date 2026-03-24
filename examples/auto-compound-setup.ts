import { Address } from 'stellar-sdk';
import { 
  VaultClient, 
  RebalancerClient, 
  TESTNET_CONFIG,
  NetworkConfig,
  VaultInfo,
  UserPosition
} from '../sdk/src';

/**
 * Example: Setting up auto-compounding for USDC/XLM LP position
 */

const VAULT_ADDRESS = 'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q';
const USER_KEYPAIR = {
  publicKey: 'GD...YOUR_PUBLIC_KEY',
  secret: 'S...YOUR_SECRET_KEY'
};

async function setupAutoCompounding() {
  console.log('🚀 Setting up auto-compounding for USDC/XLM LP position...\n');

  try {
    const vaultClient = new VaultClient(VAULT_ADDRESS, TESTNET_CONFIG);
    
    console.log('📊 Fetching vault information...');
    const vaultInfo = await vaultClient.getVaultInfo();
    console.log('Vault Info:', {
      name: vaultInfo.name,
      tokenA: vaultInfo.tokenA.toString(),
      tokenB: vaultInfo.tokenB.toString(),
      feeRate: vaultInfo.feeRate / 100,
      harvestFee: vaultInfo.harvestFee / 100,
      withdrawalFee: vaultInfo.withdrawalFee / 100
    });

    console.log('\n📈 Fetching vault metrics...');
    const metrics = await vaultClient.getMetrics();
    console.log('Vault Metrics:', {
      totalShares: Number(metrics.totalShares).toLocaleString(),
      totalAmountA: Number(metrics.totalAmountA).toLocaleString(),
      totalAmountB: Number(metrics.totalAmountB).toLocaleString(),
      apy: metrics.apy / 100,
      tvl: `$${(Number(metrics.tvl) / 1000000).toFixed(2)}M`,
      lastHarvest: new Date(metrics.lastHarvest * 1000).toLocaleString()
    });

    console.log('\n👤 Checking user position...');
    // getUserPosition requires an Address object
    const userPosition = await vaultClient.getUserPosition(new Address(USER_KEYPAIR.publicKey));
    console.log('User Position:', {
      shares: Number(userPosition.shares).toLocaleString(),
      lastHarvest: new Date(userPosition.lastHarvest * 1000).toLocaleString(),
      depositedAmountA: Number(userPosition.depositedAmountA).toLocaleString(),
      depositedAmountB: Number(userPosition.depositedAmountB).toLocaleString()
    });

    if (userPosition.shares === 0n) {
      console.log('\n💰 Depositing liquidity into vault...');
      
      const depositParams = {
        amountA: BigInt(1000000),
        amountB: BigInt(5000000),
        minShares: BigInt(950000)
      };

      const depositResult = await vaultClient.deposit(USER_KEYPAIR, depositParams);
      console.log('Deposit Result:', {
        hash: depositResult.hash,
        success: depositResult.success,
        gasUsed: depositResult.gasUsed
      });

      if (depositResult.success) {
        console.log('✅ Deposit successful!');
      } else {
        console.error('❌ Deposit failed:', depositResult.error);
        return;
      }
    }

    console.log('\n⚙️ Configuring auto-compounding settings...');
    const autoCompoundConfig = {
      enabled: true,
      harvestFrequency: 86400,
      minRewardThreshold: BigInt(1000),
      reinvestRatio: 10000,
      slippageTolerance: 100
    };
    console.log('Auto-compounding Configuration:', autoCompoundConfig);

    console.log('\n🔄 Triggering manual harvest...');
    const harvestResult = await vaultClient.harvest(USER_KEYPAIR);
    console.log('Harvest Result:', {
      hash: harvestResult.hash,
      success: harvestResult.success,
      gasUsed: harvestResult.gasUsed
    });

    if (harvestResult.success) {
      console.log('✅ Harvest successful!');
      console.log('\n📊 Updated vault metrics after harvest:');
      const updatedMetrics = await vaultClient.getMetrics();
      console.log('Updated Metrics:', {
        totalShares: Number(updatedMetrics.totalShares).toLocaleString(),
        apy: updatedMetrics.apy / 100,
        tvl: `$${(Number(updatedMetrics.tvl) / 1000000).toFixed(2)}M`,
        lastHarvest: new Date(updatedMetrics.lastHarvest * 1000).toLocaleString()
      });
    } else {
      console.error('❌ Harvest failed:', harvestResult.error);
    }

    console.log('\n👀 Setting up monitoring for auto-compounding performance...');

    async function monitorAutoCompounding() {
      try {
        const currentMetrics = await vaultClient.getMetrics();
        const currentUserPosition = await vaultClient.getUserPosition(new Address(USER_KEYPAIR.publicKey));
        
        const timeSinceLastHarvest = Date.now() - (currentMetrics.lastHarvest * 1000);
        const hoursSinceLastHarvest = timeSinceLastHarvest / (1000 * 60 * 60);
        
        console.log(`\n📈 Auto-compounding Status (${hoursSinceLastHarvest.toFixed(1)}h since last harvest):`);
        console.log({
          currentAPY: (currentMetrics.apy / 100).toFixed(2) + '%',
          userShares: Number(currentUserPosition.shares).toLocaleString(),
          estimatedDailyYield: calculateEstimatedYield(currentUserPosition.shares, currentMetrics),
          nextHarvestIn: Math.max(0, 24 - hoursSinceLastHarvest).toFixed(1) + ' hours'
        });

        if (hoursSinceLastHarvest >= 24) {
          console.log('⏰ Triggering scheduled harvest...');
          await vaultClient.harvest(USER_KEYPAIR);
        }
      } catch (error: unknown) {
        console.error('❌ Monitoring error:', error);
      }
    }

    function calculateEstimatedYield(shares: bigint, m: { totalShares: bigint; tvl: bigint; apy: number }): string {
      if (shares === 0n || m.totalShares === 0n) return '$0.00';
      const userSharePercentage = Number(shares) / Number(m.totalShares);
      const dailyYield = (Number(m.tvl) * (m.apy / 10000) / 365) * userSharePercentage;
      return `$${(dailyYield / 1000000).toFixed(2)}`;
    }

    console.log('\n🔄 Starting monitoring (would run on schedule)...');
    await monitorAutoCompounding();

    console.log('\n✅ Auto-compounding setup complete!');
    console.log('📝 Summary:');
    console.log('- Vault: USDC/XLM LP with auto-compounding');
    console.log('- Harvest frequency: Every 24 hours');
    console.log('- Current APY:', (metrics.apy / 100).toFixed(2) + '%');

  } catch (error: unknown) {
    console.error('❌ Error setting up auto-compounding:', error);
  }
}

export class AutoCompoundManager {
  private vaultClient: VaultClient;
  private monitoringInterval: NodeJS.Timeout | null = null;

  constructor(vaultAddress: string, networkConfig: NetworkConfig) {
    this.vaultClient = new VaultClient(vaultAddress, networkConfig);
  }

  startMonitoring(userKeyPair: any, intervalMinutes: number = 60) {
    console.log(`🚀 Starting auto-compounding monitoring (every ${intervalMinutes} minutes)`);
    this.monitoringInterval = setInterval(async () => {
      try {
        await this.checkAndHarvest(userKeyPair);
      } catch (error: unknown) {
        console.error('❌ Auto-compounding monitoring error:', error);
      }
    }, intervalMinutes * 60 * 1000);
  }

  stopMonitoring() {
    if (this.monitoringInterval) {
      clearInterval(this.monitoringInterval);
      this.monitoringInterval = null;
      console.log('⏹️ Auto-compounding monitoring stopped');
    }
  }

  private async checkAndHarvest(userKeyPair: any) {
    const metrics = await this.vaultClient.getMetrics();
    const timeSinceLastHarvest = Date.now() - (metrics.lastHarvest * 1000);
    const hoursSinceLastHarvest = timeSinceLastHarvest / (1000 * 60 * 60);

    if (hoursSinceLastHarvest >= 24) {
      console.log('⏰ Triggering scheduled auto-compound harvest...');
      const result = await this.vaultClient.harvest(userKeyPair);
      if (result.success) {
        console.log('✅ Auto-compound harvest successful');
      } else {
        console.error('❌ Auto-compound harvest failed:', result.error);
      }
    }
  }

  async getPerformanceStats(userAddress: string) {
    const [metrics, userPosition] = await Promise.all([
      this.vaultClient.getMetrics(),
      this.vaultClient.getUserPosition(new Address(userAddress))
    ]);

    const timeSinceLastHarvest = Date.now() - (metrics.lastHarvest * 1000);
    const hoursSinceLastHarvest = timeSinceLastHarvest / (1000 * 60 * 60);

    return {
      currentAPY: metrics.apy / 100,
      userShares: Number(userPosition.shares),
      userValue: userPosition.shares > 0n && metrics.totalShares > 0n
        ? (Number(userPosition.shares) / Number(metrics.totalShares)) * Number(metrics.tvl)
        : 0,
      hoursSinceLastHarvest,
      nextHarvestIn: Math.max(0, 24 - hoursSinceLastHarvest),
      totalTVL: Number(metrics.tvl)
    };
  }
}

if (require.main === module) {
  setupAutoCompounding()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('Example failed:', error);
      process.exit(1);
    });
}

export default setupAutoCompounding;
