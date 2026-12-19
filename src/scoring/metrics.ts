import type { CalibrationMetric, MatchPlayer, MatchSnapshot, Role } from '../shared';
import { phaseEconomy } from './timeline';
import type { Archetype } from './archetypes';
import { protectionTotal } from './protection';

export type Bounds = readonly [low: number, high: number];

export interface Metric {
  value: number | null;
  raw: number | null;
  rawIsLowerBound?: boolean;
  /** Convert a calibrated threshold back into the same units as raw. */
  reference?: (baseline: number) => number | null;
  expected: number;
  opportunity: number;
  basis: string;
  absoluteOnly?: boolean;
  label: string;
  unit: string;
  /** Range of the transformed input to standardize/compare, before scoring. */
  valueBounds: Bounds;
  opportunityBounds?: Bounds;
  positiveCap?: number;
  minimumPositiveCap?: number;
  maximumPositiveCap?: number;
}

export const clamp = (value: number, min = -1, max = 1) => Math.min(max, Math.max(min, value));
const valid = (value: number | null | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const KP_EXPECTED: Record<Role, number> = {
  TOP: .45, JUNGLE: .60, MIDDLE: .55, BOTTOM: .55, UTILITY: .65,
};
const FIGHT_RATE: Record<Role, number> = {
  TOP: .34, JUNGLE: .45, MIDDLE: .41, BOTTOM: .41, UTILITY: .46,
};
const GOLD_RATE: Record<Role, number> = {
  TOP: 365, JUNGLE: 350, MIDDLE: 375, BOTTOM: 390, UTILITY: 250,
};
const DAMAGE_SHARE: Record<Role, number> = {
  TOP: .20, JUNGLE: .18, MIDDLE: .23, BOTTOM: .25, UTILITY: .12,
};

// Fixed before looking at the result. A short win gives a carry less time
// to turn a large item lead into damage. Keep the original 30+ minute anchor.
export function damageReference(role: Role, archetype: Archetype | undefined, minutes: number) {
  if (role === 'UTILITY') return archetype === 'mage_carry' ? 1.35 : 1.02;
  if (role !== 'BOTTOM') return 1.6;
  const base = 1.35 + .45 * clamp((minutes - 20) / 10, 0, 1);
  return archetype === 'utility_marksman' ? base * .95 : base;
}

export function teamContext(match: MatchSnapshot, players: MatchPlayer[]) {
  const completeSum = (field: 'damageToChampions' | 'damageTaken') => {
    const values = players.map((p) => valid(p.stats[field]));
    return values.length === 5 && values.every((v) => v !== null)
      ? values.reduce<number>((sum, v) => sum + v!, 0) : null;
  };
  const knownKills = players.map((p) => p.stats.missingKda?.includes('kills') ? null : valid(p.stats.kills));
  const knownKillCount = knownKills.reduce<number>((sum, kills) => sum + (kills ?? 0), 0);
  const totalKills = players.length === 5 && knownKills.every((kills) => kills !== null) ? knownKillCount : null;
  const ids = new Set(players.map((p) => p.participantId));
  const kills = match.timeline?.events.filter((e): e is Extract<typeof e, { type: 'championKill' }> =>
    e.type === 'championKill' && !ids.has(e.victimId) && e.killerId !== null && ids.has(e.killerId)) ?? [];
  const earlyKills = kills.filter((e) => e.timestampMs <= Math.min(900_000, match.durationMs));
  const observedAssists = kills.reduce((sum, e) => sum +
    (e.assistingParticipantIds ?? []).filter((id) => ids.has(id)).length, 0);
  const allAssistsKnown = players.every((p) => !p.stats.missingKda?.includes('assists') &&
    valid(p.stats.assists) !== null);
  const allAssistsAccountedFor = allAssistsKnown &&
    observedAssists === players.reduce((sum, p) => sum + p.stats.assists, 0);
  const earlyReliable = Boolean(match.timeline) && match.players.every((p) => p.participantIdKnown !== false) &&
    totalKills !== null && kills.length === totalKills &&
    (allAssistsAccountedFor || earlyKills.every((e) => e.assistingParticipantIds !== null));
  return {
    totalDamage: completeSum('damageToChampions'), totalTaken: completeSum('damageTaken'),
    totalKills, knownKillCount, earlyKills: earlyReliable ? earlyKills : null,
  };
}

export function buildMetrics(
  match: MatchSnapshot,
  player: MatchPlayer,
  role: Role,
  archetype: Archetype | undefined,
  team: ReturnType<typeof teamContext>,
): Record<CalibrationMetric, Metric> {
  const s = player.stats;
  const minutes = Math.max(1, match.durationMs / 60_000);
  const won = player.teamId === match.winningTeamId;
  const rate = (value: number | null | undefined, basis = 1) => {
    const known = valid(value);
    return known === null ? null : known / minutes * basis;
  };
  const share = (value: number | null, total: number | null) =>
    value === null || total === null ? null : total === 0 ? 0 : value / total;
  const damage = valid(s.damageToChampions);
  const gold = valid(s.goldEarned);
  const reportedDamageShare = typeof s.challenges?.teamDamagePercentage === 'number' &&
    s.challenges.teamDamagePercentage >= 0 && s.challenges.teamDamagePercentage <= 1
    ? s.challenges.teamDamagePercentage : null;
  const damageShare = share(damage, team.totalDamage) ?? reportedDamageShare;
  const taken = valid(s.damageTaken);
  const deaths = s.missingKda?.includes('deaths') ? null : valid(s.deaths);
  const involved = s.missingKda?.some((key) => key === 'kills' || key === 'assists') ||
    valid(s.kills) === null || valid(s.assists) === null ? null : s.kills + s.assists;
  const relevantKills = team.totalKills;
  const reportedKp = valid(s.killParticipation);
  const kp = relevantKills !== null && involved !== null && relevantKills >= involved
    ? relevantKills === 0 ? 0 : involved / relevantKills : reportedKp !== null && reportedKp <= 1 ? reportedKp : null;
  const kpOpportunity = relevantKills === null ? null : relevantKills / (relevantKills + 5);
  const participation = kp === null || involved === null || kpOpportunity === null ? null :
    .60 * (kp / KP_EXPECTED[role]) + .40 * ((involved / minutes) / FIGHT_RATE[role]);
  const early = team.earlyKills;
  const earlyParticipation = early === null ? null : early.filter((e) =>
    e.killerId === player.participantId || e.assistingParticipantIds?.includes(player.participantId)).length;
  const phase = player.participantIdKnown === false ? { gold: null, xp: null } :
    phaseEconomy(match, player.participantId);
  const phaseMinutes = minutes < 14 ? minutes / 2 : 14;
  const assistFactor = role === 'UTILITY' ? 1 :
    role === 'JUNGLE' || archetype === 'tank_frontline' ? .90 : .80;
  const effectiveKda = involved === null || deaths === null ? null :
    (s.kills + s.assists * assistFactor) / (deaths + 1.2);
  const coreRates: [number | null, number][] = [
    [role === 'UTILITY' ? rate(s.visionScore) : rate(damage), role === 'UTILITY' ? 1.05 : 320],
  ];
  if (role === 'TOP') coreRates.push([rate(s.turretDamage), 95]);
  if (role === 'JUNGLE') coreRates.push([rate(s.damageDealtToObjectives), 260]);
  const coreActive = coreRates.some(([value, expected]) => value !== null && value >= expected);
  const knownCore = coreRates.every(([value]) => value !== null);
  const activityFrom = (participationRate: number) => clamp(Math.max(participationRate / (KP_EXPECTED[role] * .72),
    (involved ?? 0) / minutes / (FIGHT_RATE[role] * .68)), 0, 1) ** 2;
  const lowActivity = activityFrom(kp ?? 0);
  const activity = coreActive || !knownCore || kp === null || involved === null ? 1 : lowActivity;
  const exactActivity = coreActive || (knownCore && kp !== null && involved !== null && relevantKills !== null);
  const minimumActivity = exactActivity ? activity : activityFrom(0);
  const maximumActivity = exactActivity ? activity : 1;

  const vision = rate(s.visionScore);
  const cc = rate(s.crowdControlSeconds);
  const tower = rate(s.turretDamage);
  const epic = valid(s.epicMonsterParticipation);
  const opportunities = valid(s.epicMonsterOpportunities);
  const verifiedEncounters = valid(s.epicMonsterOpportunityCount);
  const encounterCount = verifiedEncounters ?? opportunities;
  const timelineEpic = s.epicMonsterSource === 'timeline' ||
    (s.epicMonsterSource === undefined && (opportunities !== null || verifiedEncounters !== null));
  const comparableEpic = timelineEpic ? 'timeline' : 'perMinute';
  const epicRatio = epic === null || s.epicMonsterParticipationComplete === false ? null : comparableEpic !== 'timeline' ? epic / minutes :
    opportunities === null ? null : opportunities === 0 ? 0 : clamp(epic / opportunities, 0, 1);
  const metric = (label: string, value: number | null, expected: number, unit: string,
    extra: Partial<Metric> = {}, maxValue = Infinity): Metric => ({
    label, value, expected, unit, raw: value, basis: unit, opportunity: 1,
    valueBounds: value === null ? [0, maxValue] : [value, value], ...extra,
  });
  const healing = rate(s.allyHealing);
  const shielding = rate(s.allyShielding);
  const total = protectionTotal(s);
  const protectionComplete = total !== null;
  const knownProtection = total === null ? (healing ?? 0) + (shielding ?? 0) : total / minutes;
  const activityBounds = { positiveCap: activity, minimumPositiveCap: minimumActivity, maximumPositiveCap: maximumActivity };

  return {
    participation: metric('参团贡献', participation, 1, 'KP%', {
      reference: b => relevantKills && involved !== null && relevantKills >= involved
        ? 100 * b / (.60 / KP_EXPECTED[role] + .40 * relevantKills / minutes / FIGHT_RATE[role]) : null,
      raw: kp === null ? null : kp * 100, absoluteOnly: true, opportunity: kpOpportunity ?? 1,
      opportunityBounds: kpOpportunity === null ? [team.knownKillCount / (team.knownKillCount + 5), 1] : undefined,
    }),
    earlyParticipation: metric('前 15 分钟参团', earlyParticipation === null || !early?.length
      ? earlyParticipation : earlyParticipation / early.length, KP_EXPECTED[role], '次', {
      reference: b => early?.length ? b * early.length : null,
      raw: earlyParticipation, opportunity: early ? early.length / (early.length + 5) : 1,
      opportunityBounds: early ? undefined : [0, 1], absoluteOnly: true,
    }, 1),
    kda: metric('有效 KDA', effectiveKda === null ? null : Math.log1p(effectiveKda), Math.log1p(2.4), '', {
      reference: Math.expm1, raw: effectiveKda, ...activityBounds,
    }),
    survival: metric('存活稳定性', deaths === null ? null : 1 / (1 + deaths / minutes * 4), .61, '死亡/10 分钟', {
      reference: b => (1 / b - 1) * 10 / 4, raw: rate(deaths, 10), ...activityBounds,
    }, 1),
    damageShare: metric('输出效率 · 队内伤害', damageShare, archetype === 'mage_carry' ? .15 : DAMAGE_SHARE[role], '%', {
      reference: b => b * 100, raw: damageShare === null ? null : damageShare * 100,
      ...(team.totalDamage === null && reportedDamageShare !== null ? { valueBounds: [0, 1] } : {}),
    }, 1),
    damageEfficiency: metric('输出效率 · 伤害/经济', damage === null || gold === null || gold === 0 ? null :
      damage / gold, damageReference(role, archetype, minutes), '伤害/经济'),
    tower: metric('推塔贡献', tower === null ? null : Math.log1p(Math.min(won ? 260 : 320, tower) / 75),
      Math.log1p((role === 'BOTTOM' ? 112 : 100) / 75), '伤害/分钟', { reference: b => Math.expm1(b) * 75, raw: tower },
      Math.log1p((won ? 260 : 320) / 75)),
    goldRate: metric('经济积累', rate(gold), GOLD_RATE[role], '金币/分钟'),
    laneGold: metric('对线阶段经济', phase.gold, GOLD_RATE[role] * phaseMinutes, '金币'),
    // The bottom carry shares experience with a support during laning.
    laneXp: metric('对线阶段经验', phase.xp, (role === 'BOTTOM' ? 360 : 465) * phaseMinutes, '经验'),
    vision: metric('视野控图', vision === null ? null : Math.min(vision, role === 'UTILITY' ? 3 : 1.7),
      role === 'UTILITY' ? 1.70 : role === 'JUNGLE' ? .94 : .65, '视野分/分钟', { raw: vision }, role === 'UTILITY' ? 3 : 1.7),
    wardsKilled: metric('排眼', rate(s.wardsKilled, 10), 1.5, '眼/10 分钟'),
    controlWards: metric('购买真眼', rate(s.controlWardsBought, 10), 1.1, '眼/10 分钟'),
    cc: metric('控制贡献', cc === null ? null : Math.min(cc, 2.4),
      role === 'UTILITY' ? 1.13 : .79, '秒/分钟', { raw: cc }, 2.4),
    healing: metric('队友治疗', healing, 37, '治疗/分钟'),
    shielding: metric('队友护盾', shielding, 43, '护盾/分钟'),
    allyProtection: metric('队友保护总量', protectionComplete ? knownProtection : null, 75, '保护/分钟', {
      raw: protectionComplete || healing !== null || shielding !== null ? knownProtection : null,
      rawIsLowerBound: !protectionComplete && (healing !== null || shielding !== null),
      valueBounds: protectionComplete ? [knownProtection, knownProtection] : [knownProtection, Infinity],
    }),
    durability: metric('有效承伤', taken === null || deaths === null ? null :
      taken / (deaths + 1.5) / minutes, role === 'UTILITY' ? 119 : 156, '伤害/分钟/有效阵亡'),
    mitigated: metric('自我减伤', valid(s.damageSelfMitigated) === null || deaths === null ? null :
      s.damageSelfMitigated! / (deaths + 1.5) / minutes, role === 'UTILITY' ? 100 : 141,
    '减伤/分钟/有效阵亡'),
    takenShare: metric('有效团队承伤', taken === null || deaths === null || team.totalTaken === null ? null :
      share(taken, team.totalTaken)! / (1 + Math.max(0, deaths / minutes * 10 - 1.3)), .19, '折算占比', {}, 1),
    epic: metric('史诗野怪参与', epicRatio, comparableEpic === 'timeline' ? .38 : .10, '加权参与', {
      reference: b => comparableEpic === 'timeline' ? opportunities ? b * opportunities : null : b * minutes,
      raw: epic, basis: comparableEpic,
      opportunity: encounterCount === null ? 1 : encounterCount / (encounterCount + 5),
      opportunityBounds: s.epicMonsterParticipationComplete === false || (verifiedEncounters === null && comparableEpic === 'timeline') ? [0, 1] : undefined,
    }, comparableEpic === 'timeline' ? 1 : Infinity),
    objectiveDamage: metric('目标伤害', rate(s.damageDealtToObjectives), 400, '伤害/分钟'),
  };
}
