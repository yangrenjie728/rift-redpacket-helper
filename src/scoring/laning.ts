import {
  validQuestTime, type LaneDifference, type LaneEvidence, type MatchPlayer, type MatchSnapshot,
  type PlayerScore, type Role, type TimelineEvent, type TimelineFrame,
} from '../shared';
import { laneAt, type RoleAssignments } from './roles';
import { formatMatchClock } from './timeline';

type Pair = NonNullable<PlayerScore['roleQuest']>;
export type QuestEdits = ReadonlyMap<string, {
  matchId: string; role: Role; opponentId: string; ownMs: number; enemyMs: number;
}>;

export function questFor(player: MatchPlayer, role: Role, durationMs: number) {
  const stamp = player.roleQuest;
  if (stamp && player.participantIdKnown !== false && stamp.role === role &&
    ['timeline', 'panel', 'item'].includes(stamp.source) && validQuestTime(stamp.timestampMs, durationMs)) return stamp;
}

export function questPair(
  match: MatchSnapshot, player: MatchPlayer, enemy: MatchPlayer, role: Role, edits?: QuestEdits,
): Pair | undefined {
  const { durationMs } = match;
  const edit = edits?.get(player.playerId);
  if (edit?.matchId === match.matchId && edit.role === role && edit.opponentId === enemy.playerId &&
      validQuestTime(edit.ownMs, durationMs) && validQuestTime(edit.enemyMs, durationMs)) {
    return { ownMs: edit.ownMs, enemyMs: edit.enemyMs, ownSource: 'review', enemySource: 'review' };
  }
  const own = questFor(player, role, durationMs);
  const rival = questFor(enemy, role, durationMs);
  if (!own || !rival || own.source === 'item' || rival.source === 'item') return;
  return { ownMs: own.timestampMs, enemyMs: rival.timestampMs, ownSource: own.source, enemySource: rival.source };
}

// Use whole seconds, as displayed. The first 30s are neutral. A 210s gap
// reaches the cap. This only affects the comparison, never panel coverage,
// absolute weakness, the high-death gain cap or the host's separate ±15.
export function questGap(pair: Pair) {
  return Math.floor(pair.enemyMs / 1000) - Math.floor(pair.ownMs / 1000);
}

export function questAdjustment(pair: Pair) {
  const gap = questGap(pair);
  return Math.sign(gap) * Math.max(0, Math.min(1, (Math.abs(gap) - 30) / 180)) * .035;
}

export function questDifference(pair: Pair) {
  const gap = questGap(pair);
  const diff = gap === 0 ? '同时完成' : (gap > 0 ? '早 ' : '晚 ') + Math.abs(gap) + ' 秒';
  return diff + (Math.abs(gap) <= 30 ? '（30 秒内不计分）' : '');
}

export function questSummary(pair: Pair) {
  return '分线任务 ' + formatMatchClock(pair.ownMs) + ' / 对位 ' + formatMatchClock(pair.enemyMs) +
    '，' + questDifference(pair) +
    (pair.ownSource === 'review' ? ' · 房主核对' : ' · 自动读取');
}

function difference(frame: TimelineFrame, mine: MatchPlayer, enemy: MatchPlayer, role: Role): LaneDifference {
  const unique = (id: number) => {
    const rows = frame.participants.filter(p => p.participantId === id);
    return rows.length === 1 ? rows[0] : undefined;
  };
  const a = unique(mine.participantId);
  const b = unique(enemy.participantId);
  if (!a || !b) return {};
  const diff = (x?: number | null, y?: number | null) => x != null && y != null &&
    Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 ? Math.round(x - y) : undefined;
  const cs = role === 'JUNGLE' ? 'jungleMinionsKilled' : 'minionsKilled';
  return { gold: diff(a.totalGold, b.totalGold), xp: diff(a.experience, b.experience), cs: diff(a[cs], b[cs]) };
}

type Kill = Extract<TimelineEvent, { type: 'championKill' }>;

// Select once for both teams. Never compare observations from different
// frames, resolve a tie by player performance, or use the final scoreboard.
export function laneWindows(match: MatchSnapshot) {
  const windows = [];
  for (const target of [600_000, 840_000]) {
    if (!match.timeline || target > match.durationMs) continue;
    const distance = (f: TimelineFrame) => Math.abs(f.timestampMs - target);
    const points = match.timeline.frames.filter(f => f.timestampMs <= match.durationMs && distance(f) <= 15_000)
      .sort((a, b) => distance(a) - distance(b));
    const frame = points[0];
    if (!frame || (points[1] && distance(points[1]) === distance(frame))) continue;
    windows.push({ frame, target });
  }
  return windows;
}

const growth = [
  ['gold', 'totalGold', .50, 1400],
  ['xp', 'experience', .30, 1100],
  ['cs', 'minionsKilled', .20, 25],
] as const;

/** A single bounded, signed comparison. Omitted terms stay neutral. Only
 * gaps in a field available to other players create settlement uncertainty. */
export function laneDevelopment(windows: ReturnType<typeof laneWindows>, evidence?: LaneEvidence) {
  let value = 0;
  let known = 0;
  let missing = 0;
  for (const { frame, target } of windows) {
    const diff = evidence?.frames.find(row => row.timestampMs === frame.timestampMs);
    const timeWeight = target === 600_000 ? .35 : .65;
    for (const [key, field, fraction, scale] of growth) {
      const delta = diff?.[key];
      const weight = timeWeight * fraction;
      if (delta !== undefined) {
        value += weight * Math.tanh(delta / (scale * target / 840_000));
        known += weight;
      } else if (frame.participants.some(p => {
        const v = p[field];
        return v != null && Number.isFinite(v) && v >= 0;
      })) missing += weight;
    }
  }
  return known || missing ? { value, known, missing } : undefined;
}

/** The support's carry and deaths are context only. */
export function laneEvidence(
  match: MatchSnapshot, roles: RoleAssignments, player: MatchPlayer, opponent: MatchPlayer, role: Role,
  windows = laneWindows(match),
): LaneEvidence | undefined {
  if (!match.timeline) return;
  const frames: LaneEvidence['frames'] = [];
  const carry = role === 'UTILITY' && match.players.find(p => p.teamId === player.teamId && roles[p.playerId] === 'BOTTOM');
  const rival = role === 'UTILITY' && match.players.find(p => p.teamId !== player.teamId && roles[p.playerId] === 'BOTTOM');
  const hasValue = (d: LaneDifference) => d.gold !== undefined || d.xp !== undefined || d.cs !== undefined;
  for (const { frame } of windows) {
    const own = difference(frame, player, opponent, role);
    const ad = carry && rival && difference(frame, carry, rival, 'BOTTOM');
    if (hasValue(own) || (ad && hasValue(ad))) {
      frames.push({ timestampMs: frame.timestampMs, ...own, ...(ad && hasValue(ad) && { carry: ad }) });
    }
  }
  const lane = role === 'UTILITY' ? 'BOTTOM' : role;
  const deaths: LaneEvidence['deaths'] = [];
  if (lane !== 'JUNGLE') {
    const enemies = new Set(match.players.filter(p => p.teamId !== player.teamId).map(p => p.participantId));
    const kills = match.timeline.events.filter((e): e is Kill => e.type === 'championKill' &&
      e.timestampMs >= 0 && e.timestampMs <= Math.min(855_000, match.durationMs) && !!e.position && laneAt(e.position) === lane);
    const nearby = kills.filter(e => enemies.has(e.victimId));
    const seen = new Set<number>();
    for (const e of kills) {
      if (e.victimId !== player.participantId || e.timestampMs > 840_000 || seen.has(e.timestampMs)) continue;
      seen.add(e.timestampMs);
      const nearbyEnemyDeath = nearby.some(k => Math.abs(e.timestampMs - k.timestampMs) <= 15_000 &&
        Math.hypot(k.position!.x - e.position!.x, k.position!.y - e.position!.y) <= 2000);
      deaths.push({ timestampMs: e.timestampMs, ...(nearbyEnemyDeath && { nearbyEnemyDeath }),
        ...(e.enemyAbilitySources && { enemyAbilitySources: e.enemyAbilitySources }) });
    }
  }
  return frames.length || deaths.length ? { frames, deaths } : undefined;
}

export function differenceText(d: LaneDifference, jungle = false) {
  const value = (label: string, n?: number) => n === undefined ? '' : label + ' ' + (n > 0 ? '+' : '') + n;
  return [value('经济', d.gold), value('经验', d.xp), value(jungle ? '野怪补刀' : '补刀', d.cs)].filter(Boolean).join(' · ');
}

export function laneSummary(score: PlayerScore): string[] {
  const { laneEvidence: lane, roleQuest } = score;
  const lines = roleQuest ? [questSummary(roleQuest)] : [];
  if (!lane) return lines;
  for (const frame of lane.frames) {
    const clock = formatMatchClock(frame.timestampMs);
    const diff = differenceText(frame, score.role === 'JUNGLE');
    if (diff) lines.push(clock + ' 本人对位差 ' + diff);
    if (frame.carry) lines.push(clock + ' 我方射手对位差 ' + differenceText(frame.carry));
  }
  for (const death of lane.deaths.slice(0, 8)) {
    lines.push(formatMatchClock(death.timestampMs) + ' 本线阵亡' +
      (death.enemyAbilitySources ? '，记录到 ' + death.enemyAbilitySources + ' 种敌方技能伤害来源' : '') +
      (death.nearbyEnemyDeath ? '，附近也有敌方阵亡' : ''));
  }
  return lines;
}
