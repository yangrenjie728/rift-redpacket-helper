import { BREAKTHROUGH_BELOW, PAYER_BELOW, RECEIVER_ABOVE, scoreBand } from '../billing/bands';
import { compareCulprit, evaluateMatch, resolveArbitration } from '../billing/rules';
import {
  AppConfigSchema, ROLES, type AppConfig, type CalibrationMetric, type MatchPlayer, type MatchSnapshot,
  type PlayAdjustment, type PlayerScore, type Role, type ScoreDimension, type ScoredMatch, type ScoringVersion, type TimelineEvent,
} from '../shared';
import { ARCHETYPE_LABELS, championName, findArchetype } from './archetypes';
import { deathCost, deathRisk, gainAllowance } from './death-risk';
import { scoreMatchV1 } from './engine-v1';
import { laneDevelopment, laneEvidence, laneWindows, questAdjustment, questPair, type QuestEdits } from './laning';
import { buildMetrics, clamp, teamContext, type Bounds, type Metric } from './metrics';
import { resolveMatchRoles, type RoleAssignments } from './roles';
import { prepareProtection, protectionTotal, withProtection, type ProtectionEdits } from './protection';
import { analyzeTimeline, formatMatchClock, type TimelineAnalysisOptions } from './timeline';
import { CORE_WEIGHTS, LANING_WEIGHTS, SPECIALTY_WEIGHT, SPECIALTY_WEIGHTS, type V2Weights } from './weights';

export { normalizeTeamScores } from './engine-v1';

export interface ScoringOptions extends TimelineAnalysisOptions {
  version?: ScoringVersion;
  roleWeights?: AppConfig['roleWeights'];
  roleCalibration?: AppConfig['roleCalibration'];
  billingConfig?: Pick<AppConfig, 'amounts' | 'features'>;
  consecutiveLossesBefore?: number;
  allowStructuralPanelFallback?: boolean;
  requireCompleteEvidence?: boolean;
  roleOverrides?: Partial<Record<string, Role>>;
  reviews?: ReadonlyMap<string, PlayAdjustment>;
  protection?: ProtectionEdits;
  quests?: QuestEdits;
}

// Reviews are supplied by the host UI only. Snapshot fields are never trusted.
function acceptedReview(value?: PlayAdjustment): PlayAdjustment | undefined {
  if (!value || !Number.isInteger(value.delta) || Math.abs(value.delta) > 15 ||
      typeof value.reason !== 'string' || !value.reason.trim() || [...value.reason].length > 160) return;
  return { delta: value.delta, reason: value.reason.trim() };
}

const ABS_WEIGHT = .72;
const PAIR_WEIGHT = 1 - ABS_WEIGHT;
const MIN_COVERAGE = .65;
const DEFAULT_BILLING = AppConfigSchema.parse({});
const UNRESOLVED_WEIGHTS = { participation: .36, kda: .32, survival: .32 };

type Range = [low: number, point: number, high: number];

interface Assessment {
  player: MatchPlayer;
  role?: Role;
  risk?: PlayerScore['deathRisk'];
  archetype?: ReturnType<typeof findArchetype>;
  metrics: ReturnType<typeof buildMetrics>;
}

interface RatedPlayer {
  assessment: Assessment;
  roleQuest?: PlayerScore['roleQuest'];
  raw: Range;
  absolute: Range;
  coverage: number;
  dimensions: ScoreDimension[];
}

function evaluatePlayer(
  item: Assessment, opponent: Assessment | undefined, options: ScoringOptions, omissions: ReadonlySet<CalibrationMetric>,
  roleQuest?: PlayerScore['roleQuest'],
  development?: ReturnType<typeof laneDevelopment>,
): RatedPlayer {
  const calibration = item.role ? options.roleCalibration?.[item.role] : undefined;
  const raw: Range = [0, 0, 0];
  const absolute: Range = [0, 0, 0];
  const dimensions: ScoreDimension[] = [];
  let coverage = 0;
  let availableWeight = 1;
  const laning = item.role && development && LANING_WEIGHTS[item.role];

  function scoreGroup(weights: V2Weights, budget: number, specialty: boolean) {
    for (const [metric, fraction] of Object.entries(weights) as [CalibrationMetric, number][]) {
      const mine = item.metrics[metric];
      const rival = opponent?.metrics[metric];
      const weight = fraction * budget;
      const label = specialty ? `${mine.label} · 专长` : mine.label;
      if (omissions.has(metric)) {
        availableWeight -= weight;
        dimensions.push({
          key: specialty ? `${metric}-specialty` : metric, label, weight, absolute: null, laneAdvantage: null,
          contribution: 0, ourValue: null, enemyValue: null, unit: mine.unit, evidence: 'structural',
        });
        continue;
      }
      const distinctSpecialty = specialty && item.archetype !== opponent?.archetype;
      // Opponent gold and XP already appear in the shared-frame comparison.
      const personalFarm = laning && (metric === 'laneGold' || metric === 'laneXp');
      const canPair = Boolean(rival && !mine.absoluteOnly && !distinctSpecialty && !personalFarm);
      const differentBasis = canPair && rival?.basis !== mine.basis;
      const expectsPair = canPair && !differentBasis;
      const baseline = mine.expected * (calibration?.baselines?.[metric] ?? 1);
      const observed = mine.value !== null;
      const absBounds = absoluteBounds(mine, baseline);
      const hasKnownLower = !observed && Boolean(mine.rawIsLowerBound) && mine.valueBounds[0] > 0;
      const absPoint = observed ? standardize(mine, baseline) : hasKnownLower ? clamp(0, absBounds[0], absBounds[1]) : 0;
      const abs = observed || hasKnownLower ? absPoint : null;
      const pair = expectsPair && observed && rival?.value != null ? compare(mine, rival, baseline) : null;

      const absFactor = expectsPair ? ABS_WEIGHT : 1;
      const contribution = weight * (absPoint * absFactor + (pair ?? 0) * PAIR_WEIGHT);
      const [absLow, absHigh] = encompass(absBounds, absPoint);
      const [pairLow, pairHigh] = expectsPair ? encompass(comparisonBounds(mine, rival!, baseline), pair ?? 0) : [0, 0];
      raw[0] += weight * (absLow * absFactor + PAIR_WEIGHT * pairLow);
      raw[1] += contribution;
      raw[2] += weight * (absHigh * absFactor + PAIR_WEIGHT * pairHigh);
      absolute[0] += weight * absLow;
      absolute[1] += weight * absPoint;
      absolute[2] += weight * absHigh;
      const absCredit = observed ? 1 : hasKnownLower ? clamp(1 - (absHigh - absLow) / 2, 0, 1) : 0;
      coverage += weight * (expectsPair && pair === null ? absCredit * ABS_WEIGHT : absCredit);

      dimensions.push({
        key: specialty ? `${metric}-specialty` : metric, label, weight,
        absolute: abs, laneAdvantage: pair, contribution, ourValue: mine.raw, enemyValue: rival?.raw ?? null,
        referenceValue: mine.reference ? mine.reference(baseline) : baseline,
        ...(mine.rawIsLowerBound ? { ourValueIsLowerBound: true } : {}),
        ...(rival?.rawIsLowerBound ? { enemyValueIsLowerBound: true } : {}),
        unit: mine.unit, evidence: !observed ? 'missing' : differentBasis || distinctSpecialty
          ? 'differentBasis' : pair !== null ? 'paired' : expectsPair ? 'opponentMissing' : 'absolute',
      });
    }
  }

  const core = item.role ? CORE_WEIGHTS[item.role] : UNRESOLVED_WEIGHTS;
  const budget = item.archetype ? 1 - SPECIALTY_WEIGHT : 1;
  scoreGroup(laning?.core ?? core, budget, false);
  if (laning && development) {
    const weight = laning.lead * budget;
    const { value, known, missing } = development;
    raw[0] += weight * (value - missing);
    raw[1] += weight * value;
    raw[2] += weight * (value + missing);
    coverage += weight * known;
    availableWeight -= weight * Math.max(0, 1 - known - missing);
    dimensions.push({
      key: 'laneLead', label: '对线发育', weight, absolute: null, laneAdvantage: known ? value : null,
      contribution: weight * value, ourValue: null, enemyValue: null, unit: '',
      evidence: known ? 'paired' : 'missing',
    });
  }
  if (item.archetype) scoreGroup(SPECIALTY_WEIGHTS[item.archetype], SPECIALTY_WEIGHT, true);
  const adjust = (range: Range) => range.map((score) =>
    clamp(score * (calibration?.scale ?? 1) + (calibration?.offset ?? 0))) as Range;
  const calibrated = adjust(raw);
  const personal = adjust(absolute);
  if (item.risk) {
    const before = calibrated[1];
    const cost = deathCost(item.risk);
    // Apply the same observed cost at both evidence bounds. It carries no
    // additional evidence weight and must not be counted as calibration.
    for (const i of [0, 1, 2] as const) {
      calibrated[i] = clamp(calibrated[i] - cost);
      personal[i] = clamp(personal[i] - cost);
    }
    dimensions.push({
      key: 'excessDeaths', label: '频繁阵亡', weight: 0, absolute: -cost, laneAdvantage: null,
      contribution: calibrated[1] - before, ourValue: item.risk.rate, referenceValue: item.risk.threshold,
      enemyValue: null, unit: '次/10 分钟', evidence: 'absolute',
    });
  }
  if (roleQuest) {
    const delta = questAdjustment(roleQuest);
    const before = calibrated[1];
    for (const i of [0, 1, 2] as const) calibrated[i] = clamp(calibrated[i] + delta);
    dimensions.push({
      key: 'roleQuest', label: '分线任务', weight: 0, absolute: null, laneAdvantage: delta,
      contribution: calibrated[1] - before, ourValue: Math.floor(roleQuest.ownMs / 1000),
      enemyValue: Math.floor(roleQuest.enemyMs / 1000), unit: '秒', evidence: 'paired',
    });
  }
  return { assessment: item, roleQuest, raw: calibrated, absolute: personal,
    coverage: clamp(coverage / Math.max(availableWeight, 1e-8), 0, 1), dimensions };
}

const encompass = ([low, high]: Bounds, point: number): Bounds =>
  [Math.min(low, point), Math.max(high, point)];

function standardizeValue(value: number, baseline: number) {
  return Math.tanh(1.65 * (value / baseline - 1));
}

function standardize(metric: Metric, baseline: number) {
  const value = standardizeValue(metric.value!, baseline) * metric.opportunity;
  return value > 0 ? value * (metric.positiveCap ?? 1) : value;
}

function compareValues(mine: number, rival: number, baseline: number) {
  // The finite normalized difference tends to ±2 as either legal input grows without bound.
  if (mine === Infinity) return Math.tanh(2);
  if (rival === Infinity) return Math.tanh(-2);
  return Math.tanh((mine - rival) / Math.max(baseline, mine / 2 + rival / 2));
}

function compare(mine: Metric, rival: Metric, baseline: number) {
  const difference = compareValues(mine.value!, rival.value!, baseline) *
    Math.min(mine.opportunity, rival.opportunity);
  return difference * ((difference > 0 ? mine : rival).positiveCap ?? 1);
}

function opportunities(metric: Metric): Bounds {
  return metric.opportunityBounds ?? [metric.opportunity, metric.opportunity];
}

function caps(metric: Metric): Bounds {
  return [metric.minimumPositiveCap ?? metric.positiveCap ?? 1, metric.maximumPositiveCap ?? metric.positiveCap ?? 1];
}

function absoluteBounds(metric: Metric, baseline: number): Bounds {
  const [low, high] = metric.valueBounds.map((value) => standardizeValue(value, baseline)) as [number, number];
  const [oppLow, oppHigh] = opportunities(metric);
  const [capLow, capHigh] = caps(metric);
  return [low * (low < 0 ? oppHigh : oppLow * capLow), high * (high < 0 ? oppLow : oppHigh * capHigh)];
}

function comparisonBounds(mine: Metric, rival: Metric, baseline: number): Bounds {
  // Holding the baseline fixed, comparison increases with my input and decreases with the opponent's.
  const low = compareValues(mine.valueBounds[0], rival.valueBounds[1], baseline);
  const high = compareValues(mine.valueBounds[1], rival.valueBounds[0], baseline);
  const [mineOppLow, mineOppHigh] = opportunities(mine);
  const [rivalOppLow, rivalOppHigh] = opportunities(rival);
  const oppLow = Math.min(mineOppLow, rivalOppLow);
  const oppHigh = Math.min(mineOppHigh, rivalOppHigh);
  const [mineCapLow, mineCapHigh] = caps(mine);
  const [rivalCapLow, rivalCapHigh] = caps(rival);
  return [
    low * (low < 0 ? oppHigh * rivalCapHigh : oppLow * mineCapLow),
    high * (high < 0 ? oppLow * rivalCapLow : oppHigh * mineCapHigh),
  ];
}

interface Point {
  raw: number;
  absolute: number;
  allowance: number;
}

/**
 * Pairwise differences are transferred symmetrically, so the sum is always 100 × team size.
 * A lower player's own absolute performance caps what that player can lose to each teammate.
 * For each input, its score is monotone in its own raw/absolute values and antitone in rivals'.
 */
function normalized(points: Point[], won: boolean, trace?: { factor: number; team: number }[]): number[] {
  const deltas = points.map(() => 0);
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      const a = points[i]!;
      const b = points[j]!;
      const lower = a.raw >= b.raw ? b : a;
      // A winner who met their own role baseline can lose at most 15
      // points on average. Preserve the same maximum for a deep deficit.
      const weakness = clamp(won ? -lower.absolute / .35 : (-.04 - lower.absolute) / .44, 0, 1);
      // Limit gains at the source of each symmetric transfer, never by
      // clipping a final score. This preserves both the mean and rank bounds.
      const higher = a.raw >= b.raw ? a : b;
      const cap = 15 + (won ? 56 : 43) * Math.min(weakness, higher.allowance);
      const transfer = clamp((a.raw - b.raw) * (won ? 112 : 100), -cap, cap);
      deltas[i]! += transfer;
      deltas[j]! -= transfer;
      if (trace) {
        // Decompose exactly the same capped transfer k*(a.raw - b.raw).
        // Equal inputs cancel, with the slope at zero used for both parts.
        const factor = (a.raw === b.raw ? (won ? 112 : 100) : transfer / (a.raw - b.raw)) / (points.length - 1);
        trace[i]!.factor += factor;
        trace[j]!.factor += factor;
        trace[i]!.team -= factor * b.raw;
        trace[j]!.team -= factor * a.raw;
      }
    }
  }
  return deltas.map((d) => 100 + d / Math.max(1, points.length - 1));
}

function roundTeam(values: number[]) {
  const tenths = values.map((value) => Math.floor(value * 10 + 1e-8));
  const remaining = values.length * 1000 - tenths.reduce((sum, value) => sum + value, 0);
  const priority = values.map((value, i) => ({ i, rest: value * 10 - tenths[i]! }))
    .sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (const { i } of priority.slice(0, remaining)) tenths[i]! += 1;
  return tenths.map((value) => value / 10);
}

function rankBounds(values: RatedPlayer[], won: boolean): [number, number][] {
  return values.map((_, i) => {
    const extreme = (endpoint: 0 | 2) => normalized(values.map((p, j) => {
      const end = i === j ? endpoint : endpoint === 2 ? 0 : 2;
      return point(p, end);
    }), won)[i]!;
    // Largest-remainder rounding places each result between its floor/ceiling tenths.
    return [Math.floor(extreme(0) * 10) / 10, Math.ceil(extreme(2) * 10) / 10];
  });
}

function point(p: RatedPlayer, index: 0 | 1 | 2): Point {
  return { raw: p.raw[index], absolute: p.absolute[index], allowance: gainAllowance(p.assessment.risk) };
}
function settlementMayChange(
  bounds: Bounds[], scores: PlayerScore[], won: boolean, draft: ReturnType<typeof evaluateMatch>,
): boolean {
  if (draft.kind === 'fuse') return false;
  const entries = scores.map((score, i) => ({ score, bound: bounds[i]! }));
  const eligible = entries.filter(({ score }) => !score.hasImmunity);

  if (won) {
    const receivers = entries.filter(({ bound }) => bound[1] > RECEIVER_ABOVE);
    if (!eligible.some(({ score, bound }) => bound[0] < PAYER_BELOW &&
        receivers.some((receiver) => receiver.score !== score))) return false;

    if (entries.some(({ bound }) => bound[0] <= RECEIVER_ABOVE && bound[1] > RECEIVER_ABOVE)) return true;
    return eligible.some(({ bound }) => scoreBand(bound[0]).payment !== scoreBand(bound[1]).payment);
  }

  const possibleLow = eligible.filter(({ bound }) => bound[0] < BREAKTHROUGH_BELOW);
  const lowAtPoint = eligible.filter(({ score }) => score.normalizedScore < BREAKTHROUGH_BELOW)
    .sort((a, b) => compareCulprit(a.score, b.score))[0];
  if (lowAtPoint) {
    return lowAtPoint.bound[1] >= BREAKTHROUGH_BELOW ||
      possibleLow.some((other) => other !== lowAtPoint && other.bound[0] <= lowAtPoint.bound[1]);
  }

  const isolated = eligible.filter(({ score }) => score.isolatedDeathAtMs !== null)
    .sort((a, b) => a.score.isolatedDeathAtMs! - b.score.isolatedDeathAtMs! || compareCulprit(a.score, b.score));
  const first = isolated[0];
  if (!first) return possibleLow.length > 0;
  if (first.bound[0] <= RECEIVER_ABOVE && first.bound[1] > RECEIVER_ABOVE) return true;
  if (possibleLow.some((other) => other !== first || draft.kind !== 'atonement')) return true;
  return isolated.slice(1).some((other) => other.score.isolatedDeathAtMs === first.score.isolatedDeathAtMs &&
    other.bound[0] <= first.bound[1]);
}

function settlementSignature(draft: ReturnType<typeof evaluateMatch>): string {
  const request = draft.request;
  const card = resolveArbitration(draft, { kind: request?.kind === 'unanimousVote' ? 'unanimousApproval' : 'useDefault' });
  return JSON.stringify({
    kind: draft.kind,
    request: request ? [request.verdict, request.subject.playerId] : null,
    payments: card.payments.map((p) => [p.payer.playerId, p.eligibleRecipients.map((r) => r.playerId), p.amountYuan, p.packetCount]),
  });
}

function evidenceSensitivity(
  match: MatchSnapshot, scores: PlayerScore[], rated: RatedPlayer[], won: boolean,
  uncertainImmunity: Set<number>, options: ScoringOptions,
): string[] {
  const uncertain = rated.flatMap((p, i) => !scores[i]!.hasImmunity &&
    uncertainImmunity.has(p.assessment.player.participantId) ? [i] : []);
  const hasRanges = rated.some((p) => p.raw[2] - p.raw[0] > 1e-12 || p.absolute[2] - p.absolute[0] > 1e-12);
  if (uncertain.length === 0 && !hasRanges) return [];

  const baseConfig = options.billingConfig ?? DEFAULT_BILLING;
  const config = { ...baseConfig, features: {
    ...baseConfig.features,
    highlightImmunity: options.highlightImmunity ?? baseConfig.features.highlightImmunity,
  } };
  const build = (scores: PlayerScore[]) => evaluateMatch({
    matchId: match.matchId, won, scored: { scores, highlights: [] }, config,
    consecutiveLossesBefore: options.consecutiveLossesBefore ?? 0, nowMs: 0,
  });
  const base = build(scores);
  const signature = settlementSignature(base);
  const bounds = hasRanges ? rankBounds(rated, won).map(([low, high], i): Bounds => {
    const shift = scores[i]!.review?.delta ?? 0;
    return [low + shift, high + shift];
  }) : null;
  const reasons = new Set<string>();
  for (let mask = 0; mask < 2 ** uncertain.length; mask++) {
    const scenario = scores.slice();
    for (const [bit, i] of uncertain.entries()) {
      if (mask & (1 << bit)) scenario[i] = { ...scenario[i]!, hasImmunity: true };
    }
    const draft = mask === 0 ? base : build(scenario);
    if (bounds && settlementMayChange(bounds, scenario, won, draft)) {
      reasons.add('缺项上下界会改变实际计费或仲裁对象');
    }
    if (mask !== 0 && settlementSignature(draft) !== signature) {
      reasons.add('抢龙免死资格待核，会改变实际计费或仲裁对象');
    }
  }
  return [...reasons];
}

function sortEvents(a: TimelineEvent, b: TimelineEvent): number {
  const id = (event: TimelineEvent) => 'victimId' in event ? event.victimId :
    'participantId' in event ? event.participantId : 'killerId' in event ? event.killerId ?? 0 : 0;
  return a.timestampMs - b.timestampMs || compareId(a.type, b.type) || id(a) - id(b);
}

function assessTeam(match: MatchSnapshot, players: MatchPlayer[], roles: RoleAssignments): Assessment[] {
  const context = teamContext(match, players);
  return players.map((player) => {
    const role = roles[player.playerId];
    const archetype = role && findArchetype(role, player.champion);
    const risk = role && deathRisk(player.stats, match.durationMs, archetype);
    return { player, role, archetype, risk, metrics: buildMetrics(match, player, role ?? 'MIDDLE', archetype, context) };
  }).sort((a, b) => (a.role ? ROLES.indexOf(a.role) : ROLES.length) -
    (b.role ? ROLES.indexOf(b.role) : ROLES.length) || compareId(a.player.playerId, b.player.playerId));
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const CORE_PANEL_FIELDS = [
  ['kills', '击杀'], ['deaths', '阵亡'], ['assists', '助攻'], ['damageToChampions', '对英雄伤害'],
  ['damageTaken', '承伤'], ['goldEarned', '经济'], ['visionScore', '视野分'],
] as const;

const validPanelValue = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

function panelIntegrityReasons(players: MatchPlayer[]): string[] {
  const reasons: string[] = [];
  for (const { displayName, stats } of players) {
    const missing = CORE_PANEL_FIELDS.filter(([key]) =>
      !validPanelValue(stats[key]) || ((key === 'kills' || key === 'deaths' || key === 'assists') &&
        (!Number.isInteger(stats[key]) || stats.missingKda?.includes(key))));
    if (missing.length) reasons.push(`${displayName}缺少核心结算数据（${missing.map(([, label]) => label).join('、')}）`);
  }

  const healing = players.filter(({ stats }) => validPanelValue(stats.allyHealing)).length;
  const shielding = players.filter(({ stats }) => validPanelValue(stats.allyShielding)).length;
  const protection = players.filter(({ stats }) => validPanelValue(stats.challenges?.effectiveHealAndShielding)).length;
  const uneven = (count: number) => count > 0 && count < players.length;
  if ((uneven(healing) || uneven(shielding) || uneven(protection)) &&
      !players.every(p => protectionTotal(p.stats) !== null)) {
    reasons.push('队友治疗/护盾数据单边缺失');
  }
  return reasons;
}

export function scoreMatch(match: MatchSnapshot, options: ScoringOptions = {}): ScoredMatch {
  const validTeam = (team: number) => team === 100 || team === 200;
  const knownTeams = match.ourTeamKnown !== false && match.winningTeamKnown !== false &&
    validTeam(match.ourTeamId) && validTeam(match.winningTeamId) &&
    match.players.every((p) => validTeam(p.teamId));
  if (options.version === 'v1' && !Object.keys(options.roleOverrides ?? {}).length) {
    const replay = scoreMatchV1(match, options);
    return knownTeams ? replay : { ...replay, resultKnown: false, billingEligibility: {
      eligible: false, roleConflict: false, reasons: ['无法核实我方阵营或胜负'],
    } };
  }

  // Imported snapshots may arrive in a different order than provider-normalized snapshots.
  const { roles, notice: roleNotice } = resolveMatchRoles(match, options.roleOverrides);
  const protection = prepareProtection(match, options.protection, options.roleOverrides);
  match = {
    ...match,
    players: [...protection.players].sort((a, b) => a.participantId - b.participantId || compareId(a.playerId, b.playerId)),
    timeline: match.timeline ? {
      frames: [...match.timeline.frames].sort((a, b) => a.timestampMs - b.timestampMs),
      events: [...match.timeline.events].sort(sortEvents),
    } : null,
  };
  const ours = assessTeam(match, match.players.filter((p) => p.teamId === match.ourTeamId), roles);
  const theirs = assessTeam(match, match.players.filter((p) => p.teamId !== match.ourTeamId), roles);
  const omissions = new Set<CalibrationMetric>();
  const structuralOmissions: string[] = [];
  if (options.allowStructuralPanelFallback && ours.length === 5 && theirs.length === 5) {
    if (match.timeline === null) {
      for (const metric of ['laneGold', 'laneXp', 'earlyParticipation'] as const) omissions.add(metric);
      const epicKeys = ['baronTakedowns', 'elderDragonTakedowns', 'dragonTakedowns', 'riftHeraldTakedowns', 'voidMonsterKill'];
      const noEpic = match.players.every(({ stats }) => stats.epicMonsterParticipation == null &&
        stats.epicMonsterOpportunities == null && stats.epicMonsterOpportunityCount == null &&
        stats.epicMonsterParticipationComplete !== false && epicKeys.every((key) => stats.challenges?.[key] == null));
      if (noEpic) omissions.add('epic');
      const hasPenta = match.players.some((p) => (p.stats.pentakills ?? 0) > 0);
      structuralOmissions.push(hasPenta
        ? '本局按结算面板算分，未含时间轴（孤身脱节与抢龙免死未评）'
        : '本局按结算面板算分，未含时间轴（孤身脱节与高光免死未评）');
    }
    if (match.players.every(({ stats }) => stats.allyHealing == null && stats.allyShielding == null &&
        protectionTotal(stats) === null)) {
      for (const metric of ['allyProtection', 'healing', 'shielding'] as const) omissions.add(metric);
      structuralOmissions.push('未含队友治疗/护盾数据');
    }
  }
  const roleConflict = ours.length !== 5 || theirs.length !== 5 ||
    new Set(match.players.map((p) => p.playerId)).size !== 10 ||
    new Set(match.players.map((p) => p.participantId)).size !== 10 ||
    [...ours, ...theirs].some((p) => !p.role);
  const comparable = knownTeams && !roleConflict && match.mapId === 11 &&
    match.players.every(p => p.participantIdKnown !== false && p.participantId > 0);
  const windows = comparable ? laneWindows(match) : [];
  const rated = ours.map(item => {
    const opponent = item.role ? theirs.find(p => p.role === item.role) : undefined;
    const pair = comparable && item.role && opponent
      ? questPair(match, item.player, opponent.player, item.role, options.quests) : undefined;
    const lane = comparable && item.role && opponent
      ? laneEvidence(match, roles, item.player, opponent.player, item.role, windows) : undefined;
    const development = item.role && LANING_WEIGHTS[item.role] ? laneDevelopment(windows, lane) : undefined;
    return { ...evaluatePlayer(item, opponent, options, omissions, pair, development), lane };
  });
  const won = match.ourTeamId === match.winningTeamId;
  const trace = rated.map(() => ({ factor: 0, team: 0 }));
  const values = roundTeam(normalized(rated.map(p => point(p, 1)), won, trace));
  const timeline = analyzeTimeline(
    new Set(match.players.map((p) => p.participantId)).size === match.players.length
      ? match : { ...match, timeline: null },
    { ...options, highlightImmunity: options.highlightImmunity ?? options.billingConfig?.features.highlightImmunity },
  );
  const scores: PlayerScore[] = rated.map((p, i) => {
    const { assessment, dimensions } = p;
    const { factor, team } = trace[i]!;
    const rawBeforeCalibration = dimensions.reduce((sum, d) => sum + d.contribution, 0);
    const player = assessment.player;
    const review = acceptedReview(options.reviews?.get(player.playerId));
    const reviewed = protection.reviewed.has(player.playerId);
    const display = reviewed ? withProtection(player, options.protection?.get(player.playerId)).stats : player.stats;
    const total = protectionTotal(display);
    const isolatedDeathAtMs = timeline.isolatedDeathByParticipantId.get(player.participantId) ?? null;
    const positive = [...dimensions].filter((d) => d.contribution >= .008)
      .sort((a, b) => b.contribution - a.contribution)[0];
    const negative = [...dimensions].filter((d) => d.contribution <= -.008)
      .sort((a, b) => a.contribution - b.contribution)[0];
    const reasons = [
      ...(isolatedDeathAtMs === null ? [] : [timeline.highlights.find((h) =>
        h.timestampMs === isolatedDeathAtMs && h.description.includes(`${player.displayName} 孤身脱节`))?.description ??
        `${formatMatchClock(isolatedDeathAtMs)} 孤身脱节阵亡`]),
      ...(positive ? [`${positive.label}加分`] : []),
      ...(negative ? [`${negative.label}扣分`] : []),
    ];
    return {
      playerId: player.playerId, displayName: player.displayName, champion: championName(player.champion),
      role: assessment.role ?? 'MIDDLE', roleKnown: assessment.role !== undefined,
      archetype: assessment.archetype ? ARCHETYPE_LABELS[assessment.archetype] : undefined,
      ...(assessment.risk && { deathRisk: assessment.risk }),
      ...(p.roleQuest && { roleQuest: p.roleQuest }),
      ...(p.lane && { laneEvidence: p.lane }),
      ...(review && { review }),
      ...((reviewed || total !== null || display.allyHealing != null || display.allyShielding != null) && {
        protection: { healing: display.allyHealing, shielding: display.allyShielding, total, reviewed },
      }),
      normalizedScore: Math.round((values[i]! + (review?.delta ?? 0)) * 10) / 10,
      absoluteScore: Math.round((50 + 50 * p.absolute[1]) * 10) / 10,
      evidenceCoverage: p.coverage,
      laneAdvantage: dimensions.reduce((sum, d) => sum + (d.laneAdvantage ?? 0) * d.weight, 0),
      projection: {
        pointsPerUnit: factor, pairWeight: PAIR_WEIGHT, teamPoints: team,
        ...(won && p.absolute[1] >= 0 && { winFloor: true }),
        calibrationPoints: (p.raw[1] - rawBeforeCalibration) * factor,
      },
      dimensions, reasons: reasons.length ? reasons : ['各维度接近分路基准'],
      hasImmunity: timeline.immuneParticipantIds.has(player.participantId), isolatedDeathAtMs,
    };
  });

  const reasons: string[] = [];
  if ((options.requireCompleteEvidence || options.allowStructuralPanelFallback) && ours.length === 5 && theirs.length === 5) {
    reasons.push(...panelIntegrityReasons(protection.integrity));
  } else if (ours.some(({ player: { stats } }) =>
    stats.missingKda?.includes('deaths') || !Number.isSafeInteger(stats.deaths) || stats.deaths < 0)) {
    reasons.push('阵亡数缺失，无法核实频繁阵亡的评分影响');
  }
  if (!knownTeams) reasons.push('无法核实我方阵营或胜负');
  if (match.timeline && !match.timeline.frames.length) reasons.push('时间轴存在，缺少可核对的对局帧');
  if (roleConflict) reasons.push('分路待确认，双方各需 5 名分路明确的选手');
  if (match.players.some((p) => p.participantIdKnown === false)) reasons.push('部分参赛者时间轴身份无法核实');
  for (const p of rated.filter((item) => item.coverage + 1e-8 < MIN_COVERAGE)) {
    reasons.push(`${p.assessment.player.displayName}数据覆盖 ${Math.floor(p.coverage * 100)}%，低于 65%`);
  }
  if (reasons.length === 0) {
    reasons.push(...evidenceSensitivity(match, scores, rated, won, timeline.uncertainImmuneParticipantIds, options));
  }

  return {
    scores, highlights: timeline.highlights, algorithmVersion: 'v2',
    ...(roleNotice && { roleNotice }),
    ...(structuralOmissions.length ? { structuralOmissions } : {}),
    ...(protection.notice && { protectionNotice: protection.notice }),
    ...(knownTeams ? {} : { resultKnown: false }),
    billingEligibility: { eligible: reasons.length === 0, roleConflict, reasons },
  };
}
