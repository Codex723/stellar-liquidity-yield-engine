import { 
  VaultClient, 
  RewardsClient,
  TESTNET_CONFIG,
  NetworkConfig,
  VaultMetrics,
  RewardsClientConfig
} from '../sdk/src';
import { Address } from 'stellar-sdk';

/**
 * Example: Automated yield harvesting and reinvestment bot
 */

const BOT_CONFIG = {
  vaultAddresses: [
    'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q',
    'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q',
    'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q'
  ],
  minRewardThreshold: BigInt(1000),
  maxGasPrice: 100,
  checkInterval: 60000,
  harvestCooldown: 3600000,
  enablePerformanceTracking: true,
  performanceReportInterval: 3600000
};

const BOT_KEYPAIR = {
  publicKey: 'GD...BOT_PUBLIC_KEY',
  secret: 'S...BOT_SECRET_KEY'
};

interface HarvestPerformance {
  vaultAddress: string;
  harvestCount: number;
  totalRewards: bigint;
  totalGasUsed: number;
  averageRewardSize: bigint;
  lastHarvestTime: number;
  successRate: number;
  errors: number;
}

interface BotState {
  isRunning: boolean;
  lastCheckTime: number;
  lastHarvestTimes: Map<string, number>;
  performance: Map<string, HarvestPerformance>;
  totalHarvests: number;
  totalRewards: bigint;
  totalGasUsed: number;
}

class YieldHarvestBot {
  private config: typeof BOT_CONFIG;
  private keypair: typeof BOT_KEYPAIR;
  private state: BotState;
  private vaultClients: Map<string, VaultClient>;
  private checkTimer: NodeJS.Timeout | null = null;
  private reportTimer: NodeJS.Timeout | null = null;

  constructor(
    config: typeof BOT_CONFIG,
    keypair: typeof BOT_KEYPAIR,
    networkConfig: NetworkConfig
  ) {
    this.config = config;
    this.keypair = keypair;

    this.state = {
      isRunning: false,
      lastCheckTime: 0,
      lastHarvestTimes: new Map(),
      performance: new Map(),
      totalHarvests: 0,
      totalRewards: 0n,
      totalGasUsed: 0
    };

    this.vaultClients = new Map();
    this.config.vaultAddresses.forEach(address => {
      this.vaultClients.set(address, new VaultClient(address, networkConfig));
    });
  }

  async start(): Promise<void> {
    if (this.state.isRunning) throw new Error('Bot is already running');

    console.log('🤖 Starting Yield Harvest Bot...');
    console.log(`📊 Monitoring ${this.config.vaultAddresses.length} vaults`);

    this.state.isRunning = true;
    this.state.lastCheckTime = Date.now();

    this.checkTimer = setInterval(() => {
      this.performHarvestCheck().catch(error => {
        console.error('❌ Harvest check error:', error);
      });
    }, this.config.checkInterval);

    if (this.config.enablePerformanceTracking) {
      this.reportTimer = setInterval(() => {
        this.generatePerformanceReport();
      }, this.config.performanceReportInterval);
    }

    console.log('✅ Yield Harvest Bot started successfully!');
  }

  async stop(): Promise<void> {
    if (!this.state.isRunning) { console.log('⚠️ Bot is not running'); return; }

    console.log('⏹️ Stopping Yield Harvest Bot...');
    this.state.isRunning = false;

    if (this.checkTimer)  { clearInterval(this.checkTimer);  this.checkTimer  = null; }
    if (this.reportTimer) { clearInterval(this.reportTimer); this.reportTimer = null; }

    if (this.config.enablePerformanceTracking) this.generatePerformanceReport();
    console.log('✅ Yield Harvest Bot stopped');
  }

  private async performHarvestCheck(): Promise<void> {
    if (!this.state.isRunning) return;

    const start = Date.now();
    console.log(`🔍 Performing harvest check... (${new Date().toISOString()})`);

    try {
      const results = await Promise.allSettled(
        this.config.vaultAddresses.map(addr => this.checkAndHarvestVault(addr))
      );

      let ok = 0, fail = 0;
      results.forEach((result, index) => {
        if (result.status === 'fulfilled' && result.value) { ok++; }
        else { fail++; console.error(`❌ Vault ${index} harvest failed.`); }
      });

      console.log(`✅ Done in ${Date.now() - start}ms. ${ok} ok, ${fail} fail.`);
      this.state.lastCheckTime = Date.now();
    } catch (error: unknown) {
      console.error('❌ Harvest check failed:', error);
    }
  }

  private async checkAndHarvestVault(vaultAddress: string): Promise<boolean> {
    try {
      const vaultClient = this.vaultClients.get(vaultAddress)!;

      if (await vaultClient.isPaused()) {
        console.log(`⏸️ Vault ${vaultAddress} is paused, skipping`);
        return false;
      }

      const lastHarvestTime = this.state.lastHarvestTimes.get(vaultAddress) ?? 0;
      if (Date.now() - lastHarvestTime < this.config.harvestCooldown) {
        console.log(`⏰ Vault ${vaultAddress} in cooldown`);
        return false;
      }

      const metrics = await vaultClient.getMetrics();
      const estimatedRewards = this.estimatePendingRewards(metrics);

      if (estimatedRewards < this.config.minRewardThreshold) {
        console.log(`💰 Below threshold (${estimatedRewards})`);
        return false;
      }

      const currentGasPrice = await this.getCurrentGasPrice();
      if (currentGasPrice > this.config.maxGasPrice) {
        console.log(`⛽ Gas too high`);
        return false;
      }

      console.log(`🌾 Harvesting vault ${vaultAddress}...`);
      const harvestResult = await vaultClient.harvest(this.keypair);

      if (harvestResult.success) {
        console.log(`✅ Harvest successful: ${harvestResult.hash}`);
        this.updatePerformance(vaultAddress, estimatedRewards, harvestResult.gasUsed ?? 0, true);
        this.state.lastHarvestTimes.set(vaultAddress, Date.now());
        this.state.totalHarvests++;
        this.state.totalRewards += estimatedRewards;
        this.state.totalGasUsed += harvestResult.gasUsed ?? 0;
        return true;
      } else {
        console.error(`❌ Harvest failed:`, harvestResult.error);
        this.updatePerformance(vaultAddress, 0n, 0, false);
        return false;
      }
    } catch (error: unknown) {
      console.error(`❌ Vault ${vaultAddress} error:`, error);
      this.updatePerformance(vaultAddress, 0n, 0, false);
      return false;
    }
  }

  private estimatePendingRewards(metrics: VaultMetrics): bigint {
    const timeSinceLastHarvest = Date.now() - (metrics.lastHarvest * 1000);
    const hoursSinceLastHarvest = timeSinceLastHarvest / (1000 * 60 * 60);
    return (metrics.tvl * BigInt(metrics.apy) * BigInt(Math.floor(hoursSinceLastHarvest * 1000))) / (10000n * 8760000n);
  }

  private async getCurrentGasPrice(): Promise<number> {
    return 50;
  }

  private updatePerformance(vaultAddress: string, rewards: bigint, gasUsed: number, success: boolean): void {
    if (!this.config.enablePerformanceTracking) return;

    const current: HarvestPerformance = this.state.performance.get(vaultAddress) ?? {
      vaultAddress, harvestCount: 0, totalRewards: 0n, totalGasUsed: 0,
      averageRewardSize: 0n, lastHarvestTime: 0, successRate: 0, errors: 0
    };

    current.harvestCount++;
    current.totalRewards += rewards;
    current.totalGasUsed += gasUsed;
    current.averageRewardSize = current.totalRewards / BigInt(current.harvestCount);
    current.lastHarvestTime = Date.now();
    if (!success) current.errors++;
    current.successRate = ((current.harvestCount - current.errors) / current.harvestCount) * 100;
    this.state.performance.set(vaultAddress, current);
  }

  private generatePerformanceReport(): void {
    console.log('\n📊 === YIELD HARVEST BOT PERFORMANCE REPORT ===');
    console.log(`🌾 Total harvests: ${this.state.totalHarvests}`);
    console.log(`💰 Total rewards: ${this.state.totalRewards}`);
    console.log(`⛽ Total gas: ${this.state.totalGasUsed.toLocaleString()} stroops`);
    this.state.performance.forEach((perf, address) => {
      console.log(`\nVault: ${address}`);
      console.log(`  Success rate: ${perf.successRate.toFixed(2)}%`);
      console.log(`  Total rewards: ${perf.totalRewards}`);
    });
    console.log('📊 === END REPORT ===\n');
  }

  getStatus(): BotState { return { ...this.state }; }

  async forceHarvest(vaultAddress: string): Promise<boolean> {
    this.state.lastHarvestTimes.delete(vaultAddress);
    return this.checkAndHarvestVault(vaultAddress);
  }

  updateConfig(newConfig: Partial<typeof BOT_CONFIG>): void {
    this.config = { ...this.config, ...newConfig };
    console.log('⚙️ Bot configuration updated');
  }
}

async function runYieldHarvestBot() {
  try {
    const bot = new YieldHarvestBot(BOT_CONFIG, BOT_KEYPAIR, TESTNET_CONFIG);

    process.on('SIGINT',  async () => { await bot.stop(); process.exit(0); });
    process.on('SIGTERM', async () => { await bot.stop(); process.exit(0); });

    await bot.start();
    console.log('🤖 Bot is running. Press Ctrl+C to stop.');

    setTimeout(async () => {
      console.log('\n🔧 Demonstrating force harvest...');
      await bot.forceHarvest(BOT_CONFIG.vaultAddresses[0]);
    }, 30000);

    setTimeout(async () => {
      const status = bot.getStatus();
      console.log('\n📊 Current bot status:', {
        isRunning: status.isRunning,
        totalHarvests: status.totalHarvests,
        totalRewards: status.totalRewards.toString()
      });
    }, 60000);

  } catch (error: unknown) {
    console.error('❌ Failed to start bot:', error);
    process.exit(1);
  }
}

export class HarvestOptimizer {
  static calculateOptimalTiming(harvestHistory: Array<{ timestamp: number; rewards: bigint }>): {
    optimalInterval: number;
    expectedEfficiency: number;
    recommendation: string;
  } {
    if (harvestHistory.length < 2) {
      return { optimalInterval: 3600000, expectedEfficiency: 0.8, recommendation: 'Insufficient data – using 1h default' };
    }

    const intervals: number[] = [];
    const rewardSizes: number[] = [];
    for (let i = 1; i < harvestHistory.length; i++) {
      intervals.push(harvestHistory[i].timestamp - harvestHistory[i - 1].timestamp);
      rewardSizes.push(Number(harvestHistory[i].rewards));
    }

    const avgRewardSize = rewardSizes.reduce((s, v) => s + v, 0) / rewardSizes.length;
    let optimalInterval = intervals[0];
    let maxEfficiency = 0;

    for (let i = 0; i < intervals.length; i++) {
      const efficiency = rewardSizes[i] / (intervals[i] / 1000);
      if (efficiency > maxEfficiency) { maxEfficiency = efficiency; optimalInterval = intervals[i]; }
    }

    return {
      optimalInterval,
      expectedEfficiency: maxEfficiency / avgRewardSize,
      recommendation: `Optimal harvest interval: ${Math.round(optimalInterval / 60000)} minutes`
    };
  }

  static predictNextHarvest(
    currentRewards: bigint,
    threshold: bigint,
    accumulationRate: number
  ): { estimatedTime: number; confidence: number; recommendation: string } {
    if (currentRewards >= threshold) {
      return { estimatedTime: 0, confidence: 1.0, recommendation: 'Harvest now – threshold met' };
    }
    const rewardsNeeded = Number(threshold - currentRewards);
    const timeNeeded = rewardsNeeded / accumulationRate;
    const confidence = Math.max(0.5, 1 - (timeNeeded / (24 * 60 * 60 * 1000)) * 0.2);
    return {
      estimatedTime: Math.ceil(timeNeeded),
      confidence,
      recommendation: `Harvest in ~${Math.ceil(timeNeeded / 60000)} minutes`
    };
  }
}

if (require.main === module) {
  runYieldHarvestBot()
    .then(() => { /* keep running */ })
    .catch((error) => { console.error('Bot failed:', error); process.exit(1); });
}

export default runYieldHarvestBot;
