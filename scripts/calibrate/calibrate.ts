import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AppConfigSchema, ROLES, type AppConfig, type MatchSnapshot, type PlayerStats,
  type Role, type ScoredMatch, type ScoringVersion, type VerdictCard,
} from '../../src/shared';
import { BREAKTHROUGH_BELOW, PAYER_BELOW, RECEIVER_ABOVE } from '../../src/billing/bands';
import { evaluateMatch, resolveArbitration } from '../../src/billing';
import { isDemonstrationSnapshot, validateFiveStackMatch } from '../../src/lcu';
import { scoreMatch } from '../../src/scoring';
import { resolveTeamRoles } from '../../src/scoring/roles';
import { phaseEconomy } from '../../src/scoring/timeline';

const MAX_SR_COORD = 15_500;
const SESSION_GAP_MS = 4 * 60 * 60_000;
const FIT_MATCH_LIMIT = 10;

function matchEnd(match: MatchSnapshot): number | null {
  const time = Date.parse(match.endedAt);
  return match.endedAtKnown !== false && Number.isFinite(time) ? time : null;
}
const FIELD_AUDIT = [
  'kills', 'deaths', 'assists', 'damageToChampions', 'damageTaken', 'turretDamage',
  'goldEarned', 'visionScore', 'crowdControlSeconds', 'allyHealing', 'allyShielding',
  'killParticipation', 'epicMonsterParticipation', 'epicMonsterOpportunities', 'epicMonsterOpportunityCount',
  'damageSelfMitigated', 'damageDealtToObjectives', 'wardsPlaced', 'wardsKilled',
  'controlWardsBought', 'minionsKilled', 'neutralMinionsKilled', 'champLevel',
  'timeDeadSeconds', 'turretKills', 'challenges',
] as const satisfies readonly (keyof PlayerStats)[];

export interface MatchAuditReport {
  matchId: string;
  ok: boolean;
  ourRolesComplete: boolean;
  enemyRolesComplete: boolean;
  challengesCoverage: number;
  timelineFrameCount: number;
  outOfBoundsCoords: number;
  warnings: string[];
  excludedReason?: string;
}

export function auditMatchFixture(match: MatchSnapshot): MatchAuditReport {
  const warnings: string[] = [];
  if (matchEnd(match) === null) warnings.push('缺时间戳，连败熔断无法复现');
  const ourTeam = match.players.filter((p) => p.teamId === match.ourTeamId);
  const enemyTeam = match.players.filter((p) => p.teamId !== match.ourTeamId);

  const ourRolesComplete = new Set(ourTeam.map((p) => p.role).filter(Boolean)).size === 5;
  const enemyRolesComplete = new Set(enemyTeam.map((p) => p.role).filter(Boolean)).size === 5;
  if (!ourRolesComplete) warnings.push('我方 teamPosition 分路不完整（不足 5 路）');
  if (!enemyRolesComplete) warnings.push('敌方 teamPosition 分路不完整（不足 5 路）');

  const withChallenges = match.players.filter(
    (p) => Object.keys(p.stats.challenges ?? {}).length > 0,
  ).length;
  const challengesCoverage = match.players.length > 0 ? withChallenges / match.players.length : 0;
  if (challengesCoverage < 1) {
    warnings.push(`challenges 覆盖率 ${(challengesCoverage * 100).toFixed(0)}%，建议检查 SGP 降级字段`);
  }

  let timelineFrameCount = 0;
  let outOfBoundsCoords = 0;
  if (!match.timeline) {
    warnings.push('时间轴为空（timeline=null），无法验证孤身脱节坐标精度');
  } else {
    timelineFrameCount = match.timeline.frames.length;
    for (const frame of match.timeline.frames) {
      for (const p of frame.participants) {
        if (!p.position) continue;
        if (
          p.position.x < 0 ||
          p.position.y < 0 ||
          p.position.x > MAX_SR_COORD ||
          p.position.y > MAX_SR_COORD
        ) {
          outOfBoundsCoords += 1;
        }
      }
    }
    if (outOfBoundsCoords > 0) {
      warnings.push(`发现 ${outOfBoundsCoords} 个超出召唤师峡谷范围的坐标点`);
    }
  }

  return {
    matchId: match.matchId,
    ok: warnings.length === 0,
    ourRolesComplete,
    enemyRolesComplete,
    challengesCoverage,
    timelineFrameCount,
    outOfBoundsCoords,
    warnings,
  };
}

export interface BlindFeedback {
  matchId: string;
  /** Uses the IDs in the matching exported snapshot. */
  recipients?: string[];
  payers?: string[];
  subject?: string | null;
}

export function sortMatches(matches: MatchSnapshot[]): MatchSnapshot[] {
  const byTime = (a: MatchSnapshot, b: MatchSnapshot) => {
    const aTime = matchEnd(a) ?? Infinity;
    const bTime = matchEnd(b) ?? Infinity;
    return (aTime === bTime ? 0 : aTime < bTime ? -1 : 1) || a.matchId.localeCompare(b.matchId);
  };
  const ordered = [...matches].sort(byTime);
  const unique = new Map<string, MatchSnapshot>();
  for (const match of ordered) {
    if (!unique.has(match.matchId) || matchEnd(match) !== null) unique.set(match.matchId, match);
  }
  return [...unique.values()].sort(byTime);
}

export interface VerifiedCaptureRecord {
  sha256: string;
  scoringMode?: 'full' | 'panel-only';
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function snapshotDigest(match: MatchSnapshot): string {
  return createHash('sha256').update(canonicalJson(match)).digest('hex');
}

function replay(
  matches: MatchSnapshot[],
  version: ScoringVersion,
  config: AppConfig,
  observational = false,
  verifiedCaptures?: ReadonlyMap<string, VerifiedCaptureRecord>,
) {
  let streak = 0;
  let lastEnd: number | null = null;
  return matches.map((match) => {
    const end = matchEnd(match);
    if (end === null || lastEnd === null || end - lastEnd > SESSION_GAP_MS) streak = 0;
    const record = verifiedCaptures?.get(match.matchId);
    const recordValid = record !== undefined && record.sha256 === snapshotDigest(match);
    const panelOnly = recordValid ? (record.scoringMode ?? match.scoringMode) === 'panel-only' : false;
    const scored = scoreMatch(match, {
      version, roleWeights: config.roleWeights, roleCalibration: config.roleCalibration,
      highlightImmunity: config.features.highlightImmunity,
      billingConfig: config, consecutiveLossesBefore: streak, requireCompleteEvidence: !observational,
      allowStructuralPanelFallback: observational || panelOnly,
    });
    const draft = evaluateMatch({
      matchId: match.matchId, won: match.winningTeamId === match.ourTeamId,
      scored, config, consecutiveLossesBefore: streak, nowMs: end ?? 0,
    });
    streak = end === null ? 0 : draft.nextConsecutiveLosses;
    lastEnd = end;
    const card = resolveArbitration(draft, { kind: 'useDefault' });
    const approved = draft.request?.kind === 'unanimousVote'
      ? resolveArbitration(draft, { kind: 'unanimousApproval' }) : null;
    return { scored, draft, card, approved };
  });
}

type Replay = ReturnType<typeof replay>[number];
const mean = (values: number[]) => values.length ? values.reduce((sum, n) => sum + n, 0) / values.length : 0;
const fraction = (n: number, total: number) => total > 0 ? n / total : 0;
function roleStats(replays: Replay[]) {
  return ROLES.map((role) => {
    const scores = replays.flatMap(({ scored }) => scored.scores
      .filter((p) => p.roleKnown !== false && p.role === role).map((p) => p.normalizedScore));
    const average = mean(scores);
    return {
      role, matches: scores.length, meanScore: average,
      stdDev: Math.sqrt(mean(scores.map((score) => (score - average) ** 2))),
      above115: fraction(scores.filter((score) => score > RECEIVER_ABOVE).length, scores.length),
      below85: fraction(scores.filter((score) => score < PAYER_BELOW).length, scores.length),
      below80: fraction(scores.filter((score) => score < BREAKTHROUGH_BELOW).length, scores.length),
    };
  });
}

function fieldCoverage(matches: MatchSnapshot[]) {
  const fields = [...FIELD_AUDIT, 'phaseGold', 'phaseXp'] as const;
  type Field = (typeof fields)[number];
  const count = Object.fromEntries(fields.map((key) => [key, { ours: 0, enemy: 0, paired: 0 }])) as
    Record<Field, { ours: number; enemy: number; paired: number }>;
  for (const match of matches) {
    const ours = match.players.filter((p) => p.teamId === match.ourTeamId);
    const enemy = match.players.filter((p) => p.teamId !== match.ourTeamId);
    const ourRoles = resolveTeamRoles(ours);
    const theirRoles = resolveTeamRoles(enemy);
    const phases = new Map(match.players.map((p) => [p, phaseEconomy(match, p.participantId)]));
    const known = (player: MatchSnapshot['players'][number], key: Field) => {
      const { stats } = player;
      if (key === 'phaseGold') return phases.get(player)?.gold != null;
      if (key === 'phaseXp') return phases.get(player)?.xp != null;
      if (key === 'challenges') return Object.keys(stats.challenges ?? {}).length > 0;
      if ((key === 'kills' || key === 'deaths' || key === 'assists') && stats.missingKda?.includes(key)) return false;
      return typeof stats[key] === 'number' && Number.isFinite(stats[key]);
    };
    for (const key of fields) {
      count[key].ours += ours.filter((p) => known(p, key)).length;
      count[key].enemy += enemy.filter((p) => known(p, key)).length;
      count[key].paired += ROLES.filter((role) =>
        ours.some((p) => ourRoles.get(p) === role && known(p, key)) &&
        enemy.some((p) => theirRoles.get(p) === role && known(p, key))).length;
    }
  }
  return Object.entries(count).map(([field, counts]) => ({
    field, ours: Math.min(1, fraction(counts.ours, matches.length * 5)),
    enemy: Math.min(1, fraction(counts.enemy, matches.length * 5)), paired: fraction(counts.paired, matches.length * 5),
  }));
}

function paymentKey(card: VerdictCard | null) {
  return JSON.stringify(card?.payments
    .map((p) => [p.payer.playerId, p.amountYuan, p.packetCount, p.eligibleRecipients.map((r) => r.playerId).sort()])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]))) ?? []);
}

function arbitrationKey(run: Replay) {
  const request = run.draft.request;
  return request ? JSON.stringify([request.verdict, request.subject.playerId]) : '';
}

function flipReasons(before: Replay, after: Replay): string[] {
  const reasons: string[] = [];
  if (before.card.kind !== after.card.kind) reasons.push(`局势 ${before.card.kind} → ${after.card.kind}`);
  if (paymentKey(before.card) !== paymentKey(after.card)) reasons.push('默认付款人、收款人、包数或金额变化');
  if (paymentKey(before.approved) !== paymentKey(after.approved)) reasons.push('全票通过后付款方案变化');
  if (arbitrationKey(before) !== arbitrationKey(after)) reasons.push('仲裁类型或当事人变化');
  if ((before.scored.billingEligibility?.eligible ?? true) !== (after.scored.billingEligibility?.eligible ?? true)) {
    reasons.push(`证据门禁变化（${after.card.evidenceNotice ?? before.card.evidenceNotice ?? '恢复结算'}）`);
  }
  return reasons;
}

function feedbackAgreement(replays: Replay[], feedback: BlindFeedback[]) {
  const byMatch = new Map(replays.map((run) => [run.card.matchId, run]));
  let compared = 0;
  let agreed = 0;
  for (const entry of feedback) {
    const run = byMatch.get(entry.matchId);
    if (!run) continue;
    const payments = (run.approved ?? run.card).payments;
    const uniqueIds = (ids: string[]) => JSON.stringify([...new Set(ids)].sort());
    for (const key of ['recipients', 'payers', 'subject'] as const) {
      if (entry[key] === undefined) continue;
      compared++;
      if (key === 'subject') {
        if (entry.subject === (run.draft.subject?.playerId ?? null)) agreed++;
      } else {
        const ids = payments.flatMap((payment) => key === 'payers' ? [payment.payer.playerId] :
          payment.eligibleRecipients.map((p) => p.playerId));
        if (uniqueIds(entry[key]) === uniqueIds(ids)) agreed++;
      }
    }
  }
  return { compared, agreed, rate: compared ? agreed / compared : null };
}

function fixedPositionObservations(matches: MatchSnapshot[], runs: Replay[]) {
  const positions = new Map<string, Map<Role, number>>();
  for (const [i, match] of matches.entries()) {
    if (match.anonymized) continue;
    for (const score of runs[i]!.scored.scores) {
      // The numbered IDs of privacy exports cannot link a person reliably across games.
      if (score.roleKnown === false || /^anon(?:ymized)?[-_]/i.test(score.playerId)) continue;
      const counts = positions.get(score.playerId) ?? new Map<Role, number>();
      counts.set(score.role, (counts.get(score.role) ?? 0) + 1);
      positions.set(score.playerId, counts);
    }
  }
  return [...positions.entries()].flatMap(([playerId, counts]) => {
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    const [role, count] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]!;
    return total >= 3 && count / total >= .8 ? [{ playerId, role, appearances: total, fraction: count / total }] : [];
  });
}

function changedScores(before: Replay, after: Replay): number {
  return before.scored.scores.filter((p) =>
    after.scored.scores.find((q) => p.playerId === q.playerId)?.normalizedScore !== p.normalizedScore).length;
}

export function calibrateMatches(samples: MatchSnapshot[], options: {
  config?: AppConfig; feedback?: BlindFeedback[]; demonstration?: boolean;
  allowUnexportedFixtures?: boolean;
  verifiedCaptures?: ReadonlyMap<string, VerifiedCaptureRecord>;
} = {}) {
  const all = sortMatches(samples);
  const audits = all.map((match) => {
    const validated = validateFiveStackMatch(match);
    const demo = options.demonstration || isDemonstrationSnapshot(match);
    const record = options.verifiedCaptures?.get(match.matchId);
    const verifiedManifest = record !== undefined && record.sha256 === snapshotDigest(match);
    const verifiedCapture = match.premadeVerified === true && match.localVerifiedCapture === true && verifiedManifest;
    const unexportedFixture = options.allowUnexportedFixtures && !match.anonymized;
    const fitEligible = match.origin !== 'json-import' && (verifiedCapture || unexportedFixture);
    const excludedReason = demo ? '演练样本，仅供双版演示' :
      !validated.eligible ? validated.message : fitEligible ? undefined : '离线样本，仅供观测';
    return { ...auditMatchFixture(match), excludedReason, demo };
  });
  const matches = all.filter((_, i) => !audits[i]!.excludedReason);
  const config = options.config ?? AppConfigSchema.parse({});
  const canReplay = (match: MatchSnapshot) => {
    const eligibility = validateFiveStackMatch(match);
    return eligibility.eligible || (eligibility.reason === 'not_five_stack' &&
      match.players.some((p) => p.teamId === match.ourTeamId) &&
      !match.players.some((p) => p.teamId === match.ourTeamId && p.afk === true));
  };
  const replayMatches = all.filter(canReplay);
  const v1 = replay(matches, 'v1', config, false, options.verifiedCaptures);
  const before = replay(matches, 'v2', config, false, options.verifiedCaptures);
  const candidate = { ...config.roleCalibration } as NonNullable<AppConfig['roleCalibration']>;
  const fit = matches.slice(0, FIT_MATCH_LIMIT);
  for (const stat of roleStats(before.slice(0, FIT_MATCH_LIMIT))) {
    const drift = stat.meanScore - 100;
    if (stat.matches < 3 || Math.abs(drift) <= 3) continue;
    const old = candidate[stat.role];
    const offset = Math.round(Math.max(-.12, Math.min(.12, (old?.offset ?? 0) - drift / 200)) * 1000) / 1000;
    const { offset: _offset, ...rest } = old ?? {};
    if (offset) candidate[stat.role] = { ...rest, offset };
    else if (Object.keys(rest).length) candidate[stat.role] = rest;
    else delete candidate[stat.role];
  }
  const roleCalibration = Object.keys(candidate).length ? candidate : undefined;
  const after = replay(matches, 'v2', AppConfigSchema.parse({ ...config, roleCalibration }), false, options.verifiedCaptures);
  const comparison = (matchId: string, v1: Replay, v2: Replay, tuned: Replay, sample: 'fit' | 'holdout' | 'demo' | 'replay') => ({
    matchId, v1, v2, tuned, sample, flip: flipReasons(v1, v2), calibrationFlip: flipReasons(v2, tuned),
  });
  const realRows = matches.map((match, i) =>
    comparison(match.matchId, v1[i]!, before[i]!, after[i]!, i < FIT_MATCH_LIMIT ? 'fit' : 'holdout'));
  const byId = new Map(realRows.map((row) => [row.matchId, row]));
  const rows = all.flatMap((match, i) => {
    const real = byId.get(match.matchId);
    if (real) return [real];
    if (!canReplay(match)) return [];
    const preview = replay([match], 'v2', config, true)[0]!;
    return [comparison(match.matchId, replay([match], 'v1', config, true)[0]!, preview, preview,
      audits[i]!.demo ? 'demo' : 'replay')];
  });
  const holdoutRows = realRows.slice(FIT_MATCH_LIMIT);
  return {
    matchCount: matches.length, rows, audits, fields: fieldCoverage(matches),
    counts: { read: samples.length, replay: replayMatches.length, fit: fit.length, holdout: holdoutRows.length },
    replayFields: fieldCoverage(replayMatches),
    replayStats: { v1: roleStats(rows.map((row) => row.v1)), v2: roleStats(rows.map((row) => row.v2)) },
    roleCoverage: ['ours', 'enemy'].map((team) => {
      const teams = replayMatches.map((match) => match.players.filter((p) => (p.teamId === match.ourTeamId) === (team === 'ours')));
      const total = teams.length * ROLES.length;
      return { team,
        original: fraction(teams.reduce((sum, players) => sum + new Set(players.flatMap((p) => p.role ? [p.role] : [])).size, 0), total),
        resolved: fraction(teams.reduce((sum, players) => sum + resolveTeamRoles(players).size, 0), total) };
    }),
    demonstrationFields: fieldCoverage(all.filter((match, i) => audits[i]!.demo && validateFiveStackMatch(match).eligible)),
    stats: { v1: roleStats(v1), v2: roleStats(before), tuned: roleStats(after) },
    fitMatchIds: fit.map((match) => match.matchId),
    holdout: {
      matchIds: holdoutRows.map((row) => row.matchId),
      before: roleStats(before.slice(FIT_MATCH_LIMIT)), after: roleStats(after.slice(FIT_MATCH_LIMIT)),
      changedPlayers: holdoutRows.reduce((sum, row) => sum + changedScores(row.v2, row.tuned), 0),
      changedBills: holdoutRows.filter((row) => row.calibrationFlip.length > 0).length,
    },
    positionCoupling: fixedPositionObservations(matches, before),
    anonymizedSamples: matches.filter((match) => match.anonymized ||
      match.players.some((p) => /^anon(?:ymized)?[-_]/i.test(p.playerId))).length,
    roleCalibration,
    changedPlayers: realRows.reduce((total, row) => total + changedScores(row.v2, row.tuned), 0),
    agreement: { v1: feedbackAgreement(v1, options.feedback ?? []), v2: feedbackAgreement(before, options.feedback ?? []),
      tuned: feedbackAgreement(after, options.feedback ?? []) },
  };
}

async function readJson(target: string): Promise<unknown> {
  return JSON.parse(await readFile(target, 'utf8'));
}

const IGNORED_JSON = /(?:\.feedback\.json|[/\\]blind-feedback\.json|[/\\]verified-captures\.json|^blind-feedback\.json$|^verified-captures\.json$)$/i;

async function scanFixtureFiles(target: string): Promise<string[]> {
  if (target.endsWith('.json')) return IGNORED_JSON.test(target) ? [] : [target];
  const entries = await readdir(target, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => {
    const file = path.join(target, entry.name);
    if (entry.isDirectory()) return scanFixtureFiles(file);
    return entry.isFile() && /\.json$/i.test(entry.name) && !IGNORED_JSON.test(entry.name) ? [file] : [];
  }));
  return nested.flat().sort();
}

export async function loadVerifiedCaptures(target: string): Promise<Map<string, VerifiedCaptureRecord>> {
  const resolved = path.resolve(target);
  const dir = resolved.endsWith('.json') ? path.dirname(resolved) : resolved;
  const raw = await readJson(path.join(dir, 'verified-captures.json')).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  const records = new Map<string, VerifiedCaptureRecord>();
  const captures = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? ((raw as { captures?: Record<string, unknown> }).captures ?? (raw as Record<string, unknown>))
    : null;
  if (!captures || typeof captures !== 'object') return records;
  for (const [matchId, entry] of Object.entries(captures)) {
    if (!entry || typeof entry !== 'object') continue;
    const sha256 = (entry as { sha256?: unknown }).sha256;
    const scoringMode = (entry as { scoringMode?: unknown }).scoringMode;
    if (typeof sha256 === 'string' && /^[a-f0-9]{64}$/i.test(sha256)) {
      records.set(matchId, {
        sha256: sha256.toLowerCase(),
        ...(scoringMode === 'full' || scoringMode === 'panel-only' ? { scoringMode } : {}),
      });
    }
  }
  return records;
}

export async function loadMatches(target: string): Promise<MatchSnapshot[]> {
  const files = await scanFixtureFiles(path.resolve(target));
  const matches: MatchSnapshot[] = [];
  for (const file of files) {
    const raw = await readJson(file);
    for (const match of Array.isArray(raw) ? raw : [raw]) {
      if (!match || typeof match.matchId !== 'string' || !Array.isArray(match.players)) throw new Error(`快照结构无效 ${file}`);
      matches.push(match as MatchSnapshot);
    }
  }
  return matches;
}

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
const fixed = (n: number) => n.toFixed(1);

function describeRun(run: Replay): string[] {
  const instructions = (card: VerdictCard) => card.payments.map((p) => `${p.payer.displayName} → ${p.eligibleRecipients
    .map((r) => card.scoreBoard?.find((score) => score.playerId === r.playerId)?.champion ?? '队友').join('、')} · ¥${p.amountYuan} / ${p.packetCount} 包`).join('；') || '0 元';
  return [
    `${run.card.title} · 门禁 ${run.scored.billingEligibility ? (run.scored.billingEligibility.eligible ? '通过' : '拦截') : 'V1 无'}${run.card.evidenceNotice ? `（${run.card.evidenceNotice}）` : ''}`,
    run.scored.scores.map((p) => `${p.roleKnown === false ? '?' : p.role} ${p.champion ?? '选手'} ${fixed(p.normalizedScore)}`).join(' | '),
    ...(run.card.panelNote ? [run.card.panelNote] : []),
    `默认 ¥${run.card.totalPoolYuan} · ${instructions(run.card)}${run.approved ? ` | 全票通过 ¥${run.approved.totalPoolYuan} · ${instructions(run.approved)}` : ''}`,
  ];
}

async function main() {
  const args = process.argv.slice(2);
  let target: string | undefined;
  let feedbackFile: string | undefined;
  let configFile: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--blind' || arg === '--config') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少 JSON 路径`);
      if (arg === '--blind') feedbackFile = value;
      else configFile = value;
    } else if (!target && !arg.startsWith('--')) target = arg;
    else throw new Error(`未知参数 ${arg}`);
  }
  const privateDir = path.resolve('fixtures/private');
  const mock = path.resolve('src/shared/mock-match.json');
  let matches = target ? await loadMatches(target) : await loadMatches(privateDir).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  const demonstration = (target !== undefined && path.resolve(target) === mock) || (!target && !matches.length);
  if (demonstration && !matches.length) matches = await loadMatches(mock);
  const config = AppConfigSchema.parse(configFile ? await readJson(configFile) : {});
  const feedback = feedbackFile ? await readJson(feedbackFile) :
    demonstration ? [] : await readJson(path.join(target
      ? target.endsWith('.json') ? path.dirname(target) : target : privateDir, 'blind-feedback.json')).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      });
  if (!Array.isArray(feedback) || !feedback.every((entry) => entry && typeof entry.matchId === 'string' &&
      ['recipients', 'payers'].every((key) => entry[key] === undefined ||
        (Array.isArray(entry[key]) && entry[key].every((id: unknown) => typeof id === 'string'))) &&
      (entry.subject == null || typeof entry.subject === 'string'))) throw new Error('盲填反馈 JSON 格式无效');
  const verifiedCaptures = demonstration ? new Map<string, VerifiedCaptureRecord>()
    : await loadVerifiedCaptures(target ?? privateDir);
  const report = calibrateMatches(matches, { config, feedback, demonstration, verifiedCaptures });
  console.log(`峡谷红包局 · V1 vs V2 · 扫描路径 ${path.resolve(target ?? privateDir)}${demonstration ? '（演练）' : ''}`);
  const { counts } = report;
  console.log(`读取样本数 ${counts.read} / 可复盘数 ${counts.replay} / 合格正式五排拟合数 ${counts.fit} / 留出数 ${counts.holdout}`);
  for (const item of report.roleCoverage) {
    console.log(`分路覆盖 ${item.team === 'ours' ? '我方' : '敌方'} · 原始 ${pct(item.original)} / 解析后 ${pct(item.resolved)}`);
  }
  for (const audit of report.audits.filter((a) => a.excludedReason)) {
    console.log(`  排除 ${audit.matchId} · ${audit.excludedReason}${audit.warnings.length ? ` · ${audit.warnings.join('；')}` : ''}`);
  }
  for (const row of report.rows) {
    console.log(`\n${row.matchId} · ${row.sample === 'fit' ? '拟合样本' : row.sample === 'holdout' ? '留出样本' : row.sample === 'demo' ? '演练' : '离线观察'}`);
    for (const [tag, run] of [['V1', row.v1], ['V2', row.v2]] as const) {
      console.log(`  ${tag} ${describeRun(run).join('\n     ')}`);
    }
    console.log(`  账单翻转 ${row.flip.length ? row.flip.join('；') : '否'}`);
    const audit = report.audits.find((a) => a.matchId === row.matchId)!;
    console.log(`  时间轴 ${audit.timelineFrameCount} 帧 · ${audit.warnings.join('；') || '字段抽查通过'}`);
    const changes = row.tuned.scored.scores.flatMap((p) => {
      const original = row.v2.scored.scores.find((q) => p.playerId === q.playerId)?.normalizedScore;
      return original === undefined || original === p.normalizedScore ? [] :
        [`${p.role} ${fixed(original)} → ${fixed(p.normalizedScore)}`];
    });
    console.log(`  校准回放 ${changes.join(' | ') || '分数不变'} · ${row.calibrationFlip.join('；') || '账单不变'}`);
  }
  console.log('\n字段覆盖（我方 / 敌方 / 同路双边） · 全部可复盘样本');
  for (const f of report.replayFields) {
    console.log(`  ${f.field.padEnd(25)} ${pct(f.ours)} / ${pct(f.enemy)} / ${pct(f.paired)}`);
  }
  console.log(`\n分路统计（样本 / 均分 / 标准差 / >${RECEIVER_ABOVE} / ${PAYER_BELOW}–${RECEIVER_ABOVE} / ${BREAKTHROUGH_BELOW}–<${PAYER_BELOW} / <${BREAKTHROUGH_BELOW}） · 全部可复盘样本`);
  for (const [version, stats] of Object.entries(report.replayStats)) {
    for (const s of stats) console.log(`  ${version.padEnd(5)} ${s.role.padEnd(7)} ${s.matches} / ${fixed(s.meanScore)} / ${fixed(s.stdDev)} / ${pct(s.above115)} / ${pct(s.matches ? 1 - s.above115 - s.below85 : 0)} / ${pct(s.below85 - s.below80)} / ${pct(s.below80)}`);
  }
  console.log(`\n候选 roleCalibration ${JSON.stringify(report.roleCalibration ?? {})} · 同批重跑 ${report.changedPlayers} 人次改分`);
  console.log(`参与拟合 ${report.fitMatchIds.length} 场 · 留出 ${report.holdout.matchIds.length} 场`);
  if (report.holdout.matchIds.length) {
    console.log(`留出重跑 ${report.holdout.changedPlayers} 人次改分，${report.holdout.changedBills} 局改账`);
    for (const [i, before] of report.holdout.before.entries()) {
      const after = report.holdout.after[i]!;
      console.log(`  ${before.role} 均分 ${fixed(before.meanScore)} → ${fixed(after.meanScore)}，标准差 ${fixed(before.stdDev)} → ${fixed(after.stdDev)}`);
    }
  }
  if (report.positionCoupling.length) {
    console.log(`固定五人位置与个人水平耦合 · ${report.positionCoupling.length} 人至少 80% 同位，仅作观测参考，需结合盲填反馈或换位样本再应用。`);
  }
  if (report.anonymizedSamples) console.log(`${report.anonymizedSamples} 场使用局内匿名 ID，无法跨局核实同一人。`);
  for (const [version, result] of Object.entries(report.agreement)) {
    console.log(`盲填一致率 ${version} · ${result.rate === null ? '无可配对反馈' : `${result.agreed}/${result.compared}（${pct(result.rate)}）`}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
