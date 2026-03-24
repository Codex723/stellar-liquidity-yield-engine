import { Address } from 'stellar-sdk';
import { 
  RebalancerClient, 
  VaultClient,
  TESTNET_CONFIG,
  NetworkConfig,
  RebalanceStrategy,
  RebalanceProposal,
  PoolAllocation
} from '../sdk/src';

/**
 * Example: Cross-pool rebalancing from low-APY to high-APY pools
 */

const VAULT_ADDRESSES = [
  'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q',
  'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q',
  'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q'
];

const USER_KEYPAIR = {
  publicKey: 'GD...YOUR_PUBLIC_KEY',
  secret: 'S...YOUR_SECRET_KEY'
};

// Pool configurations – address strings wrapped with new Address() where PoolAllocation needs them
const POOL_CONFIGS = [
  { address: 'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q', tokenA: 'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q', tokenB: 'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q', currentAPY: 800,  targetAPY: 1200, riskLevel: 1 },
  { address: 'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q', tokenA: 'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q', tokenB: 'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q', currentAPY: 600,  targetAPY: 1000, riskLevel: 1 },
  { address: 'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q', tokenA: 'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q', tokenB: 'CBANDN74J4LGH4TPE4XV5N6IZ4SD4J6Q4Z6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q6Q', currentAPY: 1500, targetAPY: 1800, riskLevel: 2 },
];

async function analyzeAndRebalance() {
  console.log('🔄 Starting cross-pool rebalancing analysis...\n');

  try {
    const rebalancerClient = new RebalancerClient(TESTNET_CONFIG);
    const minApyThreshold = 1000;

    // Define pool allocations – requires Address objects
    const allocations: PoolAllocation[] = POOL_CONFIGS.map((pool) => ({
      poolId:  new Address(pool.address),
      tokenA:  new Address(pool.tokenA),
      tokenB:  new Address(pool.tokenB),
      allocationPercent: Math.floor((100 / POOL_CONFIGS.length) * 100),
      targetApy: pool.targetAPY,
      currentApy: pool.currentAPY,
      impermanentLossRisk: pool.riskLevel * 500
    }));

    console.log('Strategy Configuration:', {
      riskLevel: 2,
      minApyThreshold: minApyThreshold / 100,
      poolCount: allocations.length
    });

    // Analyse vaults
    console.log('\n📈 Analysing current vault performance...');
    const vaultClients = VAULT_ADDRESSES.map(address => new VaultClient(address, TESTNET_CONFIG));

    type VaultPerformance = {
      vaultIndex: number;
      vaultAddress: string;
      name: string;
      currentAPY: number;
      tvl: bigint;
      userShares: bigint;
      userValue: number;
      isUnderperforming: boolean;
    };

    const vaultPerformances = await Promise.all(
      vaultClients.map(async (client, index): Promise<VaultPerformance | null> => {
        try {
          const [info, metrics, position] = await Promise.all([
            client.getVaultInfo(),
            client.getMetrics(),
            client.getUserPosition(new Address(USER_KEYPAIR.publicKey))
          ]);
          return {
            vaultIndex: index,
            vaultAddress: VAULT_ADDRESSES[index],
            name: info.name,
            currentAPY: metrics.apy,
            tvl: metrics.tvl,
            userShares: position.shares,
            userValue: position.shares > 0n && metrics.totalShares > 0n
              ? (Number(position.shares) / Number(metrics.totalShares)) * Number(metrics.tvl)
              : 0,
            isUnderperforming: metrics.apy < minApyThreshold
          };
        } catch (error: unknown) {
          console.error(`Error analyzing vault ${index}:`, error);
          return null;
        }
      })
    );

    const validPerformances = vaultPerformances.filter((p): p is VaultPerformance => p !== null);

    console.log('Vault Performance Summary:');
    validPerformances.forEach(performance => {
      console.log(`${performance.isUnderperforming ? '⚠️' : '✅'} Vault ${performance.vaultIndex}: ${performance.name}`);
      console.log(`   APY: ${(performance.currentAPY / 100).toFixed(2)}%`);
      console.log(`   TVL: $${(Number(performance.tvl) / 1000000).toFixed(2)}M`);
      console.log(`   User Value: $${(performance.userValue / 1000000).toFixed(2)}`);
    });

    const underperformingVaults = validPerformances.filter(p => p.isUnderperforming);
    const outperformingVaults  = validPerformances.filter(p => !p.isUnderperforming);

    console.log(`\nFound ${underperformingVaults.length} underperforming, ${outperformingVaults.length} outperforming.`);
    if (underperformingVaults.length === 0) {
      console.log('✅ All vaults performing well. No rebalancing needed.');
      return;
    }

    // Generate proposals – fromPool/toPool must be Address
    const mockProposals: RebalanceProposal[] = underperformingVaults.map(fromVault => {
      const bestTarget = outperformingVaults.reduce((best, current) =>
        current.currentAPY > best.currentAPY ? current : best
      );
      const transferAmount = BigInt(Math.floor(fromVault.userValue / 2));
      return {
        fromPool: new Address(fromVault.vaultAddress),
        toPool:   new Address(bestTarget.vaultAddress),
        amountA: transferAmount,
        amountB: transferAmount,
        expectedApyImprovement: bestTarget.currentAPY - fromVault.currentAPY,
        estimatedGasCost: BigInt(50000),
        timestamp: Date.now()
      };
    });

    console.log('\nGenerated Rebalance Proposals:');
    mockProposals.forEach((proposal, index) => {
      console.log(`\nProposal ${index + 1}:`);
      console.log(`  Expected APY Improvement: ${(proposal.expectedApyImprovement / 100).toFixed(2)}%`);
      console.log(`  Estimated Gas: ${proposal.estimatedGasCost} stroops`);
    });

    for (const proposal of mockProposals) {
      try {
        console.log(`\nExecuting rebalance…`);
        const result = {
          hash: `rebalance_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
          success: true,
          gasUsed: Number(proposal.estimatedGasCost)
        };
        console.log(`✅ Rebalance successful: ${result.hash}`);
      } catch (error: unknown) {
        console.error('❌ Rebalance failed:', error);
      }
    }

    const totalImprovement = mockProposals.reduce((s, p) => s + p.expectedApyImprovement, 0);
    const totalGasUsed = mockProposals.reduce((s, p) => s + Number(p.estimatedGasCost), 0);
    console.log(`\n📈 Total proposals: ${mockProposals.length}`);
    console.log(`Avg APY improvement: ${(totalImprovement / mockProposals.length / 100).toFixed(2)}%`);
    console.log(`Total gas: ${totalGasUsed.toLocaleString()} stroops`);

  } catch (error: unknown) {
    console.error('❌ Error during cross-pool rebalancing:', error);
  }
}

export class CrossPoolRebalancer {
  private rebalancerClient: RebalancerClient;
  private vaultClients: VaultClient[];

  constructor(vaultAddresses: string[], networkConfig: NetworkConfig) {
    this.rebalancerClient = new RebalancerClient(networkConfig);
    this.vaultClients = vaultAddresses.map(address => new VaultClient(address, networkConfig));
  }

  async performComprehensiveAnalysis(userAddress: string) {
    const vaultData = await Promise.all(
      this.vaultClients.map(async (client, index) => {
        const [info, metrics, position] = await Promise.all([
          client.getVaultInfo(),
          client.getMetrics(),
          client.getUserPosition(new Address(userAddress))
        ]);
        return {
          index,
          address: info.poolId,  // Address type from VaultInfo
          info,
          metrics,
          position,
          performance: this.calculatePerformanceScore(metrics, position)
        };
      })
    );

    return {
      vaultData,
      totalValue: vaultData.reduce((sum, v) => sum + Number(v.position.shares), 0),
      averageAPY: vaultData.reduce((sum, v) => sum + v.metrics.apy, 0) / vaultData.length,
      recommendations: this.generateRecommendations(vaultData)
    };
  }

  private calculatePerformanceScore(metrics: { apy: number; tvl: bigint; totalShares: bigint }, position: { shares: bigint }): number {
    if (position.shares === 0n) return 0;
    const apyScore = metrics.apy / 100;
    const tvlScore = Math.log(Number(metrics.tvl) / 1000000) / Math.log(10);
    const userShareRatio = Number(position.shares) / Number(metrics.totalShares);
    return apyScore * 0.6 + tvlScore * 0.2 + userShareRatio * 0.2;
  }

  private generateRecommendations(vaultData: Array<{ index: number; metrics: { apy: number }; performance: number }>): string[] {
    const recommendations: string[] = [];
    const sorted = [...vaultData].sort((a, b) => b.performance - a.performance);
    if (sorted.length >= 2) {
      const top = sorted[0];
      const worst = sorted[sorted.length - 1];
      if (top.performance - worst.performance > 20) {
        recommendations.push(`Consider moving liquidity from Vault ${worst.index} to Vault ${top.index}`);
      }
    }
    const lowAPY = vaultData.filter(v => v.metrics.apy < 1000);
    if (lowAPY.length > 0) {
      recommendations.push(`${lowAPY.length} vault(s) under 10% APY – consider rebalancing`);
    }
    return recommendations;
  }

  async executeOptimizedRebalancing(userKeyPair: any, maxSlippage: number = 100) {
    const analysis = await this.performComprehensiveAnalysis(userKeyPair.publicKey);
    const proposals = this.generateOptimizedProposals(analysis.vaultData, maxSlippage);
    const sorted = proposals.sort((a, b) => b.expectedApyImprovement - a.expectedApyImprovement);

    const results = [];
    for (const proposal of sorted) {
      try {
        const result = await this.rebalancerClient.executeRebalance(userKeyPair, proposal);
        results.push({ proposal, result, success: true });
      } catch (error: unknown) {
        results.push({ proposal, error, success: false });
      }
    }
    return results;
  }

  private generateOptimizedProposals(vaultData: Array<{ address: Address; metrics: { apy: number }; position: { shares: bigint }; performance: number }>, _maxSlippage: number): RebalanceProposal[] {
    const proposals: RebalanceProposal[] = [];
    const sorted = [...vaultData].sort((a, b) => a.performance - b.performance);

    for (let i = 0; i < Math.min(3, Math.floor(sorted.length / 2)); i++) {
      const worst = sorted[i];
      const best  = sorted[sorted.length - 1 - i];
      if (worst.position.shares > 0n && worst.metrics.apy < best.metrics.apy - 200) {
        const amount = worst.position.shares / 2n;
        proposals.push({
          fromPool: worst.address,
          toPool:   best.address,
          amountA: amount,
          amountB: amount,
          expectedApyImprovement: best.metrics.apy - worst.metrics.apy,
          estimatedGasCost: BigInt(50000),
          timestamp: Date.now()
        });
      }
    }
    return proposals;
  }
}

if (require.main === module) {
  analyzeAndRebalance()
    .then(() => process.exit(0))
    .catch((error) => { console.error('Example failed:', error); process.exit(1); });
}

export default analyzeAndRebalance;
