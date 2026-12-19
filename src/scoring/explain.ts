import type { CalibrationMetric, PlayerScore, ScoreDimension } from '../shared';
import { formatMatchClock } from './timeline';
import { questDifference } from './laning';

const LABELS: Record<CalibrationMetric, string> = {
  participation: '参团', earlyParticipation: '前期参团', kda: '有效 KDA', survival: '存活',
  damageShare: '伤害占比', damageEfficiency: '伤害转化', tower: '推塔', goldRate: '发育',
  laneGold: '对线经济', laneXp: '对线经验', vision: '视野', wardsKilled: '排眼',
  controlWards: '真眼', cc: '控制', healing: '治疗', shielding: '护盾', allyProtection: '保护',
  durability: '有效承伤', mitigated: '减伤', takenShare: '承伤占比', epic: '控资源', objectiveDamage: '目标伤害',
};

export interface ScoreItem {
  key: string;
  label: string;
  dimensions: ScoreDimension[];
  weight: number;
  tenths: number;
  laneTenths: number;
  paired: boolean;
  counted: boolean;
}

export const signed = (tenths: number) => (tenths > 0 ? '+' : '') + (tenths / 10).toFixed(1);

// Largest remainders allocate the existing 0.1-point rounding, including negative
// items. Neutral or omitted metrics never receive a stray tenth.
function apportion(values: number[], total: number) {
  const scaled = values.map(n => n * 10);
  const parts = scaled.map(n => Math.floor(n + 1e-9));
  const remainder = total - parts.reduce((sum, part) => sum + part, 0);
  const order = parts.map((part, i) => ({ i, rest: scaled[i]! - part }))
    .filter(row => row.rest > 1e-9).sort((a, b) => b.rest - a.rest);
  for (const { i } of order.slice(0, Math.max(0, remainder))) parts[i]!++;
  return parts;
}

export function explainScore(player: PlayerScore) {
  const { projection, dimensions } = player;
  if (!projection || !dimensions?.length || player.roleKnown === false) return null;
  const groups = new Map<string, ScoreDimension[]>();
  for (const dimension of dimensions) {
    const key = dimension.key.replace(/-specialty$/, '');
    const group = groups.get(key) ?? [];
    group.push(dimension);
    groups.set(key, group);
  }
  const entries = [...groups];
  const points = entries.map(([, dims]) =>
    dims.reduce((sum, d) => sum + d.contribution, 0) * projection.pointsPerUnit);
  const { calibrationPoints, teamPoints, pointsPerUnit, pairWeight } = projection;
  const delta = Math.round(player.normalizedScore * 10) - 1000 - (player.review?.delta ?? 0) * 10;
  const parts = apportion([...points, calibrationPoints, teamPoints], delta);
  // A legacy, externally edited or incomplete score cannot support this breakdown.
  if (parts.reduce((sum, n) => sum + n, 0) !== delta) return null;
  const items: ScoreItem[] = entries.map(([key, dims], i) => {
    const paired = dims.some(d => d.laneAdvantage !== null);
    const lane = dims.reduce((sum, d) => sum + (d.laneAdvantage ?? 0) * d.weight, 0) * pairWeight * pointsPerUnit;
    const tenths = parts[i]!;
    const [laneTenths] = apportion([lane, points[i]! - lane], tenths);
    return {
      key, label: LABELS[key as CalibrationMetric] ?? dims[0]!.label, dimensions: dims,
      weight: dims.reduce((sum, d) => sum + d.weight, 0), tenths,
      laneTenths: key === 'roleQuest' || key === 'laneLead' ? tenths : laneTenths!,
      paired, counted: dims.some(d => d.absolute !== null || d.laneAdvantage !== null),
    };
  });
  items.sort((a, b) => Math.abs(b.tenths) - Math.abs(a.tenths));
  const plus = items.find(i => i.tenths > 0);
  const minus = items.find(i => i.tenths < 0);
  const main = plus && minus ? [plus, minus] : items.filter(i => i.tenths !== 0).slice(0, 2);
  return {
    items, main, team: parts[entries.length + 1]!, calibration: parts[entries.length]!,
    positive: items.reduce((s, i) => s + Math.max(0, i.tenths), 0),
    negative: items.reduce((s, i) => s + Math.min(0, i.tenths), 0),
  };
}

export function scoreHighlights(player: PlayerScore): string[] {
  const explanation = explainScore(player);
  const highlight = (item: ScoreItem) => item.label + ' ' + signed(item.tenths) +
    (item.key === 'roleQuest' && player.roleQuest ? '（' + questDifference(player.roleQuest) + '）' : '');
  const items = explanation?.main.map(highlight) ?? [];
  const deaths = explanation?.items.find(i => i.key === 'excessDeaths');
  if (deaths && deaths.tenths < 0 && !explanation?.main.includes(deaths)) {
    items.push(deaths.label + ' ' + signed(deaths.tenths));
  }
  if (player.deathRisk?.limited) items.push('自动分上限 115');
  const quest = explanation?.items.find(i => i.key === 'roleQuest');
  if (quest?.tenths && !explanation?.main.includes(quest)) items.push(highlight(quest));
  if (player.review) items.push('AI 复核 ' + signed(player.review.delta * 10));
  return items;
}

// A rounded 3.00 or 4.00 must not contradict which side of a cutoff the game is on.
function deathRateText(rate: number, threshold: number) {
  const shown = Number(rate.toFixed(2));
  if (rate > threshold && shown === threshold) return '略高于 ' + threshold;
  if (rate < threshold + 1 && shown === threshold + 1) return '略低于 ' + (threshold + 1);
  return String(shown);
}

export function deathRiskNote({ deathRisk: risk }: PlayerScore) {
  if (!risk) return '';
  const period = risk.shortGame ? '短局按 20 分钟折算，' : '';
  const limit = risk.limited ? '已达到每 10 分钟 ' + (risk.threshold + 1) + ' 次，自动分上限 115。' : '';
  return period + '每 10 分钟阵亡 ' + deathRateText(risk.rate, risk.threshold) + ' 次，超过 ' +
    risk.threshold + ' 次的部分递进扣分。' + limit;
}

export function metricReading(item: ScoreItem, kind: 'own' | 'rival' | 'reference' = 'own') {
  if (item.key === 'laneLead' && kind === 'own') return '经济 50% · 经验 30% · 补刀 20%';
  const d = item.dimensions[0]!;
  const value = kind === 'reference' ? d.referenceValue ?? null : kind === 'rival' ? d.enemyValue : d.ourValue;
  if (value === null) return '未提供';
  if (item.key === 'roleQuest') return formatMatchClock(value * 1000);
  if (item.key === 'excessDeaths' && kind === 'own' && d.referenceValue != null) {
    return deathRateText(value, d.referenceValue) + ' ' + d.unit;
  }
  const lower = kind === 'rival' ? d.enemyValueIsLowerBound : kind === 'own' && d.ourValueIsLowerBound;
  const unit = d.unit === 'KP%' || d.unit === '折算占比' ? '%' : d.unit;
  const shown = d.unit === '折算占比' ? value * 100 : value;
  const digits = unit === '%' || Math.abs(shown) >= 10 ? 1 : 2;
  const suffix = unit === '%' ? '%' : kind === 'own' && unit ? ' ' + unit : '';
  return (lower ? '至少 ' : '') + Number(shown.toFixed(digits)) + suffix;
}
