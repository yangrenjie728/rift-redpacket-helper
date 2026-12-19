import {
  ROLES,
  type AppConfig,
  type MatchPlayer,
  type MatchSnapshot,
  type PlayerScore,
  type Role,
  type ScoredMatch,
} from '../shared';
import {
  analyzeTimeline,
  getLatestExperienceByParticipant,
  type TimelineAnalysisOptions,
} from './timeline';
import { resolveRoleWeights } from './weights';

export interface ScoringOptions extends TimelineAnalysisOptions {
  roleWeights?: AppConfig['roleWeights'];
}

interface MetricSnapshot {
  goldDiff: number | null;
  xpDiff: number | null;
  turretDamage: number | null;
  damageTakenShare: number | null;
  epicMonsterParticipation: number | null;
  killParticipation: number | null;
  damagePerGold: number | null;
  damageToChampions: number | null;
  damageShare: number | null;
  survival: number | null;
  visionScore: number | null;
  crowdControlSeconds: number | null;
  allySupport: number | null;
  kda: number | null;
}

const METRIC_BASELINES: Record<keyof MetricSnapshot, number> = {
  goldDiff: 2500,
  xpDiff: 2000,
  turretDamage: 2500,
  damageTakenShare: 0.12,
  epicMonsterParticipation: 2,
  killParticipation: 0.25,
  damagePerGold: 0.8,
  damageToChampions: 8000,
  damageShare: 0.12,
  survival: 0.4,
  visionScore: 18,
  crowdControlSeconds: 18,
  allySupport: 1200,
  kda: 2.5,
};

function sumNullable(values: (number | null)[]): number {
  return values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

function buildMetricSnapshot(
  player: MatchPlayer,
  teamTotalDamage: number,
  teamTotalTaken: number,
  durationMinutes: number,
  xpByParticipant: Map<number, number>,
): MetricSnapshot {
  const { stats } = player;
  const kda = (stats.kills + stats.assists * 0.85) / Math.max(1, stats.deaths);
  const deathsPer10Min = stats.deaths / Math.max(0.5, durationMinutes / 10);
  const survival = 1 / (1 + deathsPer10Min * 0.45);
  const damageShare =
    typeof stats.challenges?.teamDamagePercentage === 'number'
      ? stats.challenges.teamDamagePercentage
      : stats.damageToChampions !== null && teamTotalDamage > 0
        ? stats.damageToChampions / teamTotalDamage
        : null;
  const damageTakenShare =
    stats.damageTaken !== null && teamTotalTaken > 0
      ? stats.damageTaken / teamTotalTaken
      : null;
  const damagePerGold =
    stats.damageToChampions !== null && stats.goldEarned !== null && stats.goldEarned > 0
      ? stats.damageToChampions / stats.goldEarned
      : null;
  const allySupport =
    stats.allyHealing !== null || stats.allyShielding !== null
      ? (stats.allyHealing ?? 0) + (stats.allyShielding ?? 0)
      : null;

  return {
    goldDiff: stats.goldEarned,
    xpDiff: player.participantIdKnown === false ? null : xpByParticipant.get(player.participantId) ?? null,
    turretDamage: stats.turretDamage,
    damageTakenShare,
    epicMonsterParticipation: !stats.epicMonsterSource ? stats.epicMonsterParticipation :
      ['baronTakedowns', 'dragonTakedowns', 'riftHeraldTakedowns', 'voidMonsterKill']
        .map((key) => stats.challenges?.[key]).filter((value): value is number => typeof value === 'number')
        .reduce<number | null>((sum, value) => (sum ?? 0) + value, null),
    killParticipation: stats.killParticipation,
    damagePerGold,
    damageToChampions: stats.damageToChampions,
    damageShare,
    survival,
    visionScore: stats.visionScore,
    crowdControlSeconds: stats.crowdControlSeconds,
    allySupport,
    kda,
  };
}

/** 比较我方与敌方同路单项指标，返回 [-1, 1] 之间的平滑优势分。 */
function compareMetric(
  key: keyof MetricSnapshot,
  mine: number | null,
  opponent: number | null,
): number | null {
  if (mine === null) return null;
  const baseline = METRIC_BASELINES[key];
  if (opponent === null) {
    return Math.tanh((mine - baseline) / Math.max(baseline, 1e-6));
  }
  const scale = Math.max(baseline, (Math.abs(mine) + Math.abs(opponent)) * 0.5);
  return Math.tanh((mine - opponent) / scale);
}

/**
 * 队内 100 分归一化：
 * - 我方 5 人均分严格固定为 100（总分 500）。
 * - 对离群原始分使用 tanh 软限幅，避免单人极端数据导致其余 4 人得分集体塌缩。
 */
export function normalizeTeamScores(rawScores: number[]): number[] {
  if (rawScores.length === 0) return [];
  const mean = rawScores.reduce((sum, v) => sum + v, 0) / rawScores.length;
  const centered = rawScores.map((v) => v - mean);

  // 将对位优势差平滑映射至合理分差区间（单人偏离约在 ±38 内，保留高低分差，避免极端塌缩）。
  const softMapped = centered.map((delta) => 38 * Math.tanh(delta * 1.45));
  const mappedMean = softMapped.reduce((sum, v) => sum + v, 0) / softMapped.length;
  const exact = softMapped.map((v) => 100 + (v - mappedMean));

  // 四舍五入到 1 位小数，并把舍入尾差补给绝对偏离最小的项，保证均分严格 = 100.0。
  const rounded = exact.map((v) => Math.round(v * 10) / 10);
  const diffTenths = Math.round((rawScores.length * 100 - rounded.reduce((s, v) => s + v, 0)) * 10);
  if (diffTenths !== 0) {
    let adjustIndex = 0;
    let bestDelta = Infinity;
    for (let i = 0; i < exact.length; i += 1) {
      const d = Math.abs(exact[i]! - 100);
      if (d < bestDelta) {
        bestDelta = d;
        adjustIndex = i;
      }
    }
    rounded[adjustIndex] = Math.round((rounded[adjustIndex]! * 10 + diffTenths)) / 10;
  }
  return rounded;
}

function inferRole(player: MatchPlayer, usedRoles: Set<Role>): Role {
  if (player.role && !usedRoles.has(player.role)) return player.role;
  const fallback = ROLES.find((role) => !usedRoles.has(role));
  return player.role ?? fallback ?? 'MIDDLE';
}

/**
 * 五路对位评分引擎主入口：消费 MatchSnapshot，产出共享契约 ScoredMatch。
 */
export function scoreMatchV1(match: MatchSnapshot, options: ScoringOptions = {}): ScoredMatch {
  const ourPlayers = match.players.filter((player) => player.teamId === match.ourTeamId);
  const enemyPlayers = match.players.filter((player) => player.teamId !== match.ourTeamId);
  if (ourPlayers.length === 0) {
    return { scores: [], highlights: [], algorithmVersion: 'v1' };
  }

  const durationMinutes = Math.max(1, match.durationMs / 60_000);
  const ourTotalDamage = sumNullable(ourPlayers.map((p) => p.stats.damageToChampions));
  const ourTotalTaken = sumNullable(ourPlayers.map((p) => p.stats.damageTaken));
  const enemyTotalDamage = sumNullable(enemyPlayers.map((p) => p.stats.damageToChampions));
  const enemyTotalTaken = sumNullable(enemyPlayers.map((p) => p.stats.damageTaken));

  const xpByParticipant = getLatestExperienceByParticipant(match.timeline);
  const roleWeights = resolveRoleWeights(options.roleWeights);
  const timelineResult = analyzeTimeline(match, options, true);

  const enemyMetricsByRole = new Map<Role, MetricSnapshot>();
  const usedEnemyRoles = new Set<Role>();
  for (const enemy of enemyPlayers) {
    const role = inferRole(enemy, usedEnemyRoles);
    usedEnemyRoles.add(role);
    enemyMetricsByRole.set(
      role,
      buildMetricSnapshot(enemy, enemyTotalDamage, enemyTotalTaken, durationMinutes, xpByParticipant),
    );
  }

  const usedOurRoles = new Set<Role>();
  const resolvedPlayers = ourPlayers.map((player) => {
    const role = inferRole(player, usedOurRoles);
    usedOurRoles.add(role);
    const mine = buildMetricSnapshot(
      player,
      ourTotalDamage,
      ourTotalTaken,
      durationMinutes,
      xpByParticipant,
    );
    const opponent = enemyMetricsByRole.get(role) ?? null;
    const weights = roleWeights[role];

    let weightedSum = 0;
    let totalWeight = 0;
    for (const [metric, weight] of Object.entries(weights)) {
      if (weight <= 0) continue;
      const key = metric as keyof MetricSnapshot;
      if (!(key in METRIC_BASELINES)) continue;
      const score = compareMetric(key, mine[key], opponent ? opponent[key] : null);
      if (score === null) continue;
      weightedSum += score * weight;
      totalWeight += weight;
    }

    const rawScore = totalWeight > 0 ? weightedSum / totalWeight : 0;
    return { player, role, rawScore };
  });

  const normalized = normalizeTeamScores(resolvedPlayers.map((item) => item.rawScore));

  const scores: PlayerScore[] = resolvedPlayers.map((item, index) => ({
    playerId: item.player.playerId,
    displayName: item.player.displayName,
    role: item.role,
    champion: item.player.champion,
    normalizedScore: normalized[index] ?? 100,
    hasImmunity: timelineResult.immuneParticipantIds.has(item.player.participantId),
    isolatedDeathAtMs:
      timelineResult.isolatedDeathByParticipantId.get(item.player.participantId) ?? null,
  }));

  return {
    scores,
    algorithmVersion: 'v1',
    highlights: timelineResult.highlights,
  };
}
