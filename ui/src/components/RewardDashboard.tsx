import React, { useEffect, useState, useCallback } from 'react';
import { Address } from 'stellar-sdk';
import { RewardsClient, PendingReward, AutoCompoundSetting, ClaimRecord } from '../../../sdk/src/rewards';

// ─── Inline styles (no external CSS dependency) ────────────────────────────────
const styles = {
  dashboardWrap: {
    fontFamily: "'Inter', 'Segoe UI', sans-serif",
    background: 'linear-gradient(135deg, #0f0c29, #302b63, #24243e)',
    minHeight: '100vh',
    color: '#e2e8f0',
    padding: '2rem',
  } as React.CSSProperties,
  card: {
    background: 'rgba(255,255,255,0.06)',
    backdropFilter: 'blur(12px)',
    borderRadius: '16px',
    border: '1px solid rgba(255,255,255,0.12)',
    padding: '1.5rem',
    marginBottom: '1.5rem',
    boxShadow: '0 8px 32px rgba(0,0,0,0.3)',
  } as React.CSSProperties,
  title: {
    fontSize: '1.5rem',
    fontWeight: 700,
    background: 'linear-gradient(90deg, #a78bfa, #60a5fa)',
    WebkitBackgroundClip: 'text',
    WebkitTextFillColor: 'transparent',
    marginBottom: '1rem',
  } as React.CSSProperties,
  sectionTitle: {
    fontSize: '1rem',
    fontWeight: 600,
    color: '#a78bfa',
    marginBottom: '0.75rem',
    textTransform: 'uppercase' as const,
    letterSpacing: '0.08em',
  },
  table: { width: '100%', borderCollapse: 'collapse' as const, fontSize: '0.875rem' },
  th: {
    textAlign: 'left' as const, padding: '0.5rem 0.75rem',
    borderBottom: '1px solid rgba(255,255,255,0.1)', color: '#94a3b8', fontWeight: 500,
  },
  td: { padding: '0.6rem 0.75rem', borderBottom: '1px solid rgba(255,255,255,0.07)' },
  btn: {
    padding: '0.45rem 1rem', borderRadius: '8px', border: 'none', cursor: 'pointer',
    fontWeight: 600, fontSize: '0.825rem', transition: 'all 0.2s',
  },
  btnPrimary: { background: 'linear-gradient(135deg, #7c3aed, #3b82f6)', color: '#fff' },
  btnSuccess: { background: 'linear-gradient(135deg, #059669, #10b981)', color: '#fff' },
  btnDanger:  { background: 'linear-gradient(135deg, #dc2626, #ef4444)', color: '#fff' },
  badge: {
    display: 'inline-block', padding: '0.2rem 0.6rem', borderRadius: '20px',
    fontSize: '0.75rem', fontWeight: 600,
  },
  badgeActive: { background: 'rgba(16,185,129,0.2)', color: '#10b981' },
  badgeInactive: { background: 'rgba(239,68,68,0.2)', color: '#ef4444' },
  slider: { width: '100%', accentColor: '#7c3aed', margin: '0.25rem 0' },
  input: {
    background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.15)',
    borderRadius: '8px', color: '#e2e8f0', padding: '0.45rem 0.75rem', fontSize: '0.875rem',
    width: '100%', boxSizing: 'border-box' as const,
  },
  pieWrap: { display: 'flex', gap: '1.5rem', alignItems: 'center', flexWrap: 'wrap' as const },
  legend: { display: 'flex', flexDirection: 'column' as const, gap: '0.4rem' },
  legendItem: { display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem' },
  legendDot: { width: 12, height: 12, borderRadius: '50%', flexShrink: 0 },
  row: { display: 'flex', gap: '1rem', alignItems: 'center', flexWrap: 'wrap' as const, marginBottom: '0.75rem' },
  label: { fontSize: '0.8rem', color: '#94a3b8', marginBottom: '0.2rem' },
};

const PIE_COLORS = ['#7c3aed', '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#ec4899'];

// ─── Tiny SVG Pie Chart ────────────────────────────────────────────────────────
interface PieChartProps { data: { label: string; value: number; color: string }[] }
function PieChart({ data }: PieChartProps) {
  const total = data.reduce((s, d) => s + d.value, 0);
  if (total === 0) return <p style={{ color: '#64748b', fontSize: '0.875rem' }}>No rewards yet.</p>;

  const R = 70, cx = 80, cy = 80;
  let cumAngle = -Math.PI / 2;
  const slices = data.map(({ value, color }) => {
    const angle = (value / total) * 2 * Math.PI;
    const x1 = cx + R * Math.cos(cumAngle);
    const y1 = cy + R * Math.sin(cumAngle);
    cumAngle += angle;
    const x2 = cx + R * Math.cos(cumAngle);
    const y2 = cy + R * Math.sin(cumAngle);
    const large = angle > Math.PI ? 1 : 0;
    return { d: `M${cx},${cy} L${x1},${y1} A${R},${R},0,${large},1,${x2},${y2}Z`, color };
  });

  return (
    <div style={styles.pieWrap}>
      <svg width={160} height={160} viewBox="0 0 160 160">
        {slices.map((s, i) => <path key={i} d={s.d} fill={s.color} stroke="rgba(0,0,0,0.3)" strokeWidth={1.5} />)}
        <circle cx={cx} cy={cy} r={36} fill="#1e1b4b" />
        <text x={cx} y={cy + 5} textAnchor="middle" fill="#e2e8f0" fontSize={11} fontWeight="bold">Rewards</text>
      </svg>
      <div style={styles.legend}>
        {data.map(({ label, value, color }, i) => (
          <div key={i} style={styles.legendItem}>
            <span style={{ ...styles.legendDot, background: color }} />
            <span>{label}</span>
            <span style={{ color: '#94a3b8' }}>— ${value.toFixed(2)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── Main Dashboard Component ─────────────────────────────────────────────────
interface RewardDashboardProps {
  rewardsClient: RewardsClient;
  userAddress: Address;
  vaultAddress: Address;
  userShares: bigint;
  totalShares: bigint;
  onClaimRewards: (indices: number[], convertTo?: Address) => Promise<void>;
  onSetAutoCompound: (settings: Array<{ token: Address; compoundPct: number }>) => Promise<void>;
  onEmergencyExit: () => Promise<void>;
}

export function RewardDashboard({
  rewardsClient,
  userAddress,
  vaultAddress,
  userShares,
  totalShares,
  onClaimRewards,
  onSetAutoCompound,
  onEmergencyExit,
}: RewardDashboardProps) {
  // ─── State ────────────────────────────────────────────────────────────────
  const [pendingRewards, setPendingRewards] = useState<PendingReward[]>([]);
  const [history, setHistory] = useState<ClaimRecord[]>([]);
  const [acSettings, setAcSettings] = useState<Record<string, number>>({}); // token→compoundPct
  const [loading, setLoading] = useState(true);
  const [claiming, setClaiming] = useState<number | null>(null);
  const [claimAll, setClaimAll] = useState(false);
  const [convertTo, setConvertTo] = useState('');
  const [statusMessage, setStatusMessage] = useState('');

  // ─── Data Loading ─────────────────────────────────────────────────────────
  const loadData = useCallback(async () => {
    try {
      const [pending, hist, acCfg] = await Promise.all([
        rewardsClient.getPendingRewards(userAddress, vaultAddress, userShares, totalShares),
        rewardsClient.getRewardHistory(userAddress, 50),
        rewardsClient.getAutoCompoundConfig(userAddress),
      ]);
      setPendingRewards(pending);
      setHistory(hist);
      const acMap: Record<string, number> = {};
      acCfg.forEach((c) => { acMap[c.token.toString()] = c.compoundBps / 100; });
      setAcSettings(acMap);
    } catch (e) {
      console.error('Failed to load reward data', e);
    } finally {
      setLoading(false);
    }
  }, [rewardsClient, userAddress, vaultAddress, userShares, totalShares]);

  useEffect(() => { loadData(); }, [loadData]);

  // ─── Actions ──────────────────────────────────────────────────────────────
  const handleClaim = async (streamIndex: number) => {
    setClaiming(streamIndex);
    setStatusMessage('');
    try {
      const target = convertTo ? new Address(convertTo) : undefined;
      await onClaimRewards([streamIndex], target);
      setStatusMessage(`✓ Stream #${streamIndex} claimed successfully.`);
      await loadData();
    } catch (e: any) {
      setStatusMessage(`✗ Claim failed: ${e.message}`);
    } finally {
      setClaiming(null);
    }
  };

  const handleClaimAll = async () => {
    setClaimAll(true);
    setStatusMessage('');
    try {
      const indices = pendingRewards.filter((r) => r.amount > 0n).map((r) => r.streamIndex);
      const target = convertTo ? new Address(convertTo) : undefined;
      await onClaimRewards(indices, target);
      setStatusMessage('✓ All rewards claimed.');
      await loadData();
    } catch (e: any) {
      setStatusMessage(`✗ Claim all failed: ${e.message}`);
    } finally {
      setClaimAll(false);
    }
  };

  const handleSaveAutoCompound = async () => {
    try {
      const settings = Object.entries(acSettings).map(([token, pct]) => ({
        token: new Address(token),
        compoundPct: pct,
      }));
      await onSetAutoCompound(settings);
      setStatusMessage('✓ Auto-compound preferences saved.');
    } catch (e: any) {
      setStatusMessage(`✗ Save failed: ${e.message}`);
    }
  };

  // ─── CSV Export ───────────────────────────────────────────────────────────
  const exportCSV = () => {
    const headers = ['Timestamp', 'Stream Index', 'Token', 'Amount'];
    const rows = history.map((r) => [
      new Date(r.timestamp * 1000).toISOString(),
      r.streamIndex,
      r.token.toString(),
      r.amount.toString(),
    ]);
    const csv = [headers, ...rows].map((row) => row.join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `reward_history_${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // ─── Derived Data ─────────────────────────────────────────────────────────
  const pieData = pendingRewards
    .filter((r) => r.usdValue > 0)
    .map((r, i) => ({
      label: `Stream #${r.streamIndex}`,
      value: r.usdValue,
      color: PIE_COLORS[i % PIE_COLORS.length],
    }));

  const totalUsd = pendingRewards.reduce((s, r) => s + r.usdValue, 0);

  if (loading) {
    return (
      <div style={styles.dashboardWrap}>
        <div style={{ ...styles.card, textAlign: 'center', padding: '3rem' }}>
          <div style={{ fontSize: '2rem', marginBottom: '1rem' }}>⟳</div>
          <p style={{ color: '#94a3b8' }}>Loading reward data…</p>
        </div>
      </div>
    );
  }

  return (
    <div style={styles.dashboardWrap}>
      <h1 style={styles.title}>⚡ Multi-Stream Reward Dashboard</h1>

      {statusMessage && (
        <div style={{
          ...styles.card,
          background: statusMessage.startsWith('✓')
            ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)',
          border: `1px solid ${statusMessage.startsWith('✓') ? '#10b981' : '#ef4444'}`,
          padding: '0.75rem 1rem',
          marginBottom: '1rem',
        }}>
          {statusMessage}
        </div>
      )}

      {/* ── Pending Rewards Overview (Pie Chart) ── */}
      <div style={styles.card}>
        <div style={styles.sectionTitle}>Pending Rewards Overview</div>
        <p style={{ color: '#94a3b8', fontSize: '0.875rem', marginBottom: '1rem' }}>
          Total pending: <strong style={{ color: '#10b981' }}>${totalUsd.toFixed(2)} USD</strong>
        </p>
        <PieChart data={pieData} />
      </div>

      {/* ── Per-Stream Claim Controls ── */}
      <div style={styles.card}>
        <div style={styles.sectionTitle}>Claim Rewards by Stream</div>

        <div style={{ ...styles.row, marginBottom: '1rem' }}>
          <div style={{ flex: 1 }}>
            <div style={styles.label}>Convert claims to token address (optional)</div>
            <input
              style={styles.input}
              placeholder="e.g. GABCDE… (leave blank to keep native token)"
              value={convertTo}
              onChange={(e) => setConvertTo(e.target.value)}
            />
          </div>
          <button
            id="claim-all-btn"
            style={{ ...styles.btn, ...styles.btnPrimary, marginTop: '1.2rem', whiteSpace: 'nowrap' }}
            onClick={handleClaimAll}
            disabled={claimAll}
          >
            {claimAll ? 'Claiming…' : '⚡ Claim All'}
          </button>
        </div>

        <table style={styles.table}>
          <thead>
            <tr>
              <th style={styles.th}>Stream</th>
              <th style={styles.th}>Token</th>
              <th style={styles.th}>Pending</th>
              <th style={styles.th}>≈ USD</th>
              <th style={styles.th}>Status</th>
              <th style={styles.th}>Action</th>
            </tr>
          </thead>
          <tbody>
            {pendingRewards.length === 0 && (
              <tr>
                <td colSpan={6} style={{ ...styles.td, color: '#64748b', textAlign: 'center' }}>
                  No active reward streams.
                </td>
              </tr>
            )}
            {pendingRewards.map((reward) => (
              <tr key={reward.streamIndex}>
                <td style={styles.td}>#{reward.streamIndex}</td>
                <td style={{ ...styles.td, fontFamily: 'monospace', fontSize: '0.78rem' }}>
                  {reward.token.toString().slice(0, 8)}…
                </td>
                <td style={styles.td}>{(Number(reward.amount) / 1e7).toFixed(4)}</td>
                <td style={{ ...styles.td, color: '#10b981' }}>${reward.usdValue.toFixed(2)}</td>
                <td style={styles.td}>
                  <span style={{ ...styles.badge, ...(reward.amount > 0n ? styles.badgeActive : styles.badgeInactive) }}>
                    {reward.amount > 0n ? 'Claimable' : 'Empty'}
                  </span>
                </td>
                <td style={styles.td}>
                  <button
                    id={`claim-stream-${reward.streamIndex}-btn`}
                    style={{ ...styles.btn, ...styles.btnSuccess }}
                    onClick={() => handleClaim(reward.streamIndex)}
                    disabled={reward.amount === 0n || claiming === reward.streamIndex}
                  >
                    {claiming === reward.streamIndex ? '…' : 'Claim'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* ── Auto-Compound Configuration Panel ── */}
      <div style={styles.card}>
        <div style={styles.sectionTitle}>Auto-Compound Configuration</div>
        <p style={{ color: '#94a3b8', fontSize: '0.875rem', marginBottom: '1rem' }}>
          Set what % of each reward token is automatically reinvested vs. claimed directly.
        </p>

        {pendingRewards.length === 0 && (
          <p style={{ color: '#64748b', fontSize: '0.875rem' }}>No reward tokens configured.</p>
        )}

        {pendingRewards.map((reward) => {
          const key = reward.token.toString();
          const pct = acSettings[key] ?? 0;
          return (
            <div key={key} style={{ marginBottom: '1.25rem' }}>
              <div style={{ ...styles.row, margin: 0 }}>
                <span style={{ fontFamily: 'monospace', fontSize: '0.8rem', color: '#a78bfa' }}>
                  {key.slice(0, 10)}…
                </span>
                <span style={{ marginLeft: 'auto', fontSize: '0.85rem' }}>
                  Reinvest <strong style={{ color: '#7c3aed' }}>{pct}%</strong>
                  {' '}/ Claim <strong style={{ color: '#3b82f6' }}>{100 - pct}%</strong>
                </span>
              </div>
              <input
                id={`ac-slider-stream-${reward.streamIndex}`}
                type="range"
                min={0}
                max={100}
                value={pct}
                style={styles.slider}
                onChange={(e) => setAcSettings((prev) => ({ ...prev, [key]: Number(e.target.value) }))}
              />
            </div>
          );
        })}

        <button
          id="save-auto-compound-btn"
          style={{ ...styles.btn, ...styles.btnPrimary }}
          onClick={handleSaveAutoCompound}
        >
          💾 Save Preferences
        </button>
      </div>

      {/* ── Reward History Table ── */}
      <div style={styles.card}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
          <div style={styles.sectionTitle}>Reward History</div>
          <button
            id="export-csv-btn"
            style={{ ...styles.btn, background: 'rgba(255,255,255,0.1)', color: '#e2e8f0' }}
            onClick={exportCSV}
          >
            ⬇ Export CSV
          </button>
        </div>

        <table style={styles.table}>
          <thead>
            <tr>
              <th style={styles.th}>Date</th>
              <th style={styles.th}>Stream</th>
              <th style={styles.th}>Token</th>
              <th style={styles.th}>Amount</th>
            </tr>
          </thead>
          <tbody>
            {history.length === 0 && (
              <tr>
                <td colSpan={4} style={{ ...styles.td, color: '#64748b', textAlign: 'center' }}>
                  No claim history yet.
                </td>
              </tr>
            )}
            {history.slice().reverse().map((rec, i) => (
              <tr key={i}>
                <td style={{ ...styles.td, fontSize: '0.8rem', color: '#94a3b8' }}>
                  {new Date(rec.timestamp * 1000).toLocaleString()}
                </td>
                <td style={styles.td}>#{rec.streamIndex}</td>
                <td style={{ ...styles.td, fontFamily: 'monospace', fontSize: '0.78rem' }}>
                  {rec.token.toString().slice(0, 8)}…
                </td>
                <td style={{ ...styles.td, color: '#10b981' }}>
                  {(Number(rec.amount) / 1e7).toFixed(4)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* ── Emergency Exit ── */}
      <div style={styles.card}>
        <div style={styles.sectionTitle}>Emergency Actions</div>
        <p style={{ color: '#94a3b8', fontSize: '0.875rem', marginBottom: '1rem' }}>
          If the reward contracts are frozen, you can still exit with your principal. This
          bypasses all swap routing and delivers rewards directly in their native tokens.
        </p>
        <button
          id="emergency-exit-btn"
          style={{ ...styles.btn, ...styles.btnDanger }}
          onClick={onEmergencyExit}
        >
          🚨 Emergency Claim All
        </button>
      </div>
    </div>
  );
}

export default RewardDashboard;
