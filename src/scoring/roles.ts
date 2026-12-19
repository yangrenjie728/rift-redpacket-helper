import { ROLES, type MapPosition, type MatchPlayer, type MatchSnapshot, type Role, type TimelineFrame } from '../shared';

export type RoleAssignments = Partial<Record<string, Role>>;

type Lane = 'TOP' | 'MIDDLE' | 'BOTTOM';

// Restrict observations to the centre of a lane. Ignore bases, river crossings
// away from the lanes and most of the jungle. One roam is never a lane change.
export function laneAt({ x, y }: MapPosition): Lane | undefined {
  if (!(x >= 0 && y >= 0 && x <= 15_000 && y <= 15_000)) return;
  if ((x <= 4_000 && y >= 9_000) || (x <= 6_200 && y >= 12_400)) return 'TOP';
  if ((y <= 4_000 && x >= 9_000) || (y <= 6_200 && x >= 12_400)) return 'BOTTOM';
  if (Math.min(x, y) >= 4_500 && Math.max(x, y) <= 10_500 && Math.abs(x - y) <= 1_500) return 'MIDDLE';
}

function earlyLane(player: MatchPlayer, frames: TimelineFrame[]): Lane | undefined {
  const minutes = new Map<number, Lane | null>();
  for (const frame of frames) {
    const minute = Math.floor(frame.timestampMs / 60_000);
    if (!(minute >= 2 && minute <= 10)) continue;
    const entries = frame.participants.filter(p => p.participantId === player.participantId);
    if (entries.length !== 1 || !entries[0]!.position || entries[0]!.alive === false) continue;
    const lane = laneAt(entries[0]!.position);
    if (lane) minutes.set(minute, minutes.has(minute) && minutes.get(minute) !== lane ? null : lane);
  }
  const votes = [...minutes.values()].filter(lane => lane !== null);
  return votes.find(lane => {
    const count = votes.filter(v => v === lane).length;
    return count >= 4 && count * 2 >= votes.length + 2;
  });
}

function jungler(players: MatchPlayer[]) {
  return players.find(p => (p.stats.neutralMinionsKilled ?? 0) >= 15 && players.every(other =>
    other === p || (other.stats.neutralMinionsKilled != null &&
      p.stats.neutralMinionsKilled! >= 2 * other.stats.neutralMinionsKilled)));
}

/** Early positions supplement absent or unreliable legacy labels. Never use
 * champion preferences, a potential score or the eventual winner as evidence. */
function positionalRoles(players: MatchPlayer[], frames: TimelineFrame[]) {
  const roles = new Map<MatchPlayer, Role>();
  if (players.length !== 5 || frames.length < 4) return roles;
  const jungle = jungler(players);
  const lanes = players.filter(p => p !== jungle).map(p => ({ p, lane: earlyLane(p, frames) }));
  for (const lane of ['TOP', 'MIDDLE'] as const) {
    const candidates = lanes.filter(entry => entry.lane === lane);
    if (candidates.length === 1) roles.set(candidates[0]!.p, lane);
  }
  const bot = lanes.filter(entry => entry.lane === 'BOTTOM').map(entry => entry.p);
  if (bot.length === 2 && bot.every(p => p.stats.minionsKilled != null)) {
    const [support, carry] = bot.sort((a, b) => a.stats.minionsKilled! - b.stats.minionsKilled!);
    if (support!.stats.minionsKilled! + 15 <= carry!.stats.minionsKilled! * .65) {
      roles.set(support!, 'UTILITY');
      roles.set(carry!, 'BOTTOM');
    }
  }
  if (jungle && roles.size) roles.set(jungle, 'JUNGLE');
  return roles;
}

export function resolveTeamRoles(
  players: MatchPlayer[], overrides?: RoleAssignments, positions?: ReadonlyMap<MatchPlayer, Role>,
): Map<MatchPlayer, Role> {
  const resolved = new Map<MatchPlayer, Role>();
  const free = new Set<Role>(ROLES);
  const assign = (player: MatchPlayer, role: Role) => {
    resolved.set(player, role);
    free.delete(role);
  };
  const unassigned = () => players.filter((p) => !resolved.has(p));
  const authoritative = (p: MatchPlayer) =>
    p.roleSource === 'teamPosition' || p.roleSource === 'individualPosition' || p.roleSource === 'eog';
  const legacyDistorted = ROLES.some((role) =>
    players.filter((p) => p.role === role && (p.roleSource === 'legacyLane' || p.roleSource === undefined)).length >= 3);
  const explicit = players.filter(p => overrides && Object.hasOwn(overrides, p.playerId));
  if (explicit.some(p => !ROLES.includes(overrides![p.playerId]!)) ||
      new Set(explicit.map((p) => overrides![p.playerId])).size !== explicit.length) return resolved;

  for (const p of explicit) assign(p, overrides![p.playerId]!);
  for (const role of free) {
    const candidates = unassigned().filter((p) => p.role === role && authoritative(p));
    if (candidates.length === 1) assign(candidates[0]!, role);
  }
  for (const [p, role] of positions ?? []) {
    if (free.has(role) && !resolved.has(p)) assign(p, role);
  }
  for (const role of free) {
    if (legacyDistorted && role !== 'BOTTOM') continue;
    const candidates = unassigned().filter((p) => p.role === role);
    if (candidates.length === 1) assign(candidates[0]!, role);
  }

  if (free.has('JUNGLE') && unassigned().length > 1) {
    const jungle = jungler(players);
    if (jungle && !resolved.has(jungle)) assign(jungle, 'JUNGLE');
  }

  const remaining = unassigned();
  if (free.has('UTILITY') && remaining.length >= 2) {
    const supports = remaining.filter((p) => remaining.every((other) => {
      if (p === other) return true;
      const { minionsKilled, visionScore } = p.stats;
      return minionsKilled != null && other.stats.minionsKilled != null &&
        visionScore != null && other.stats.visionScore != null &&
        minionsKilled + 15 <= other.stats.minionsKilled * 0.65 &&
        visionScore >= other.stats.visionScore * 1.2 + 3;
    }));
    if (supports.length === 1) {
      const support = supports[0]!;
      assign(support, 'UTILITY');
      const bot = remaining.filter((p) => p !== support && (p.role === 'BOTTOM' || p.role === 'UTILITY'));
      if (free.has('BOTTOM') && bot.length === 1 && (support.role === 'BOTTOM' || support.role === 'UTILITY')) {
        assign(bot[0]!, 'BOTTOM');
      }
    }
  }
  if (free.size === 1 && unassigned().length === 1) assign(unassigned()[0]!, [...free][0]!);
  return resolved;
}

/** One decision for scoring, both role pickers and protection review. */
export function resolveMatchRoles(match: MatchSnapshot, overrides?: RoleAssignments) {
  const players = match.players;
  const reliable = match.mapId === 11 && players.length === 10 &&
    players.every(p => p.participantIdKnown !== false && p.participantId > 0) &&
    new Set(players.map(p => p.participantId)).size === 10 &&
    new Set(players.map(p => p.playerId)).size === 10;
  const frames = reliable ? match.timeline?.frames.filter(f => f.timestampMs <= match.durationMs) : undefined;
  const roles: RoleAssignments = Object.create(null);
  let usedPositions = false;
  let positionConflict = false;
  let inferred = false;
  for (const teamId of [100, 200]) {
    const team = players.filter(p => p.teamId === teamId);
    const initial = resolveTeamRoles(team, overrides);
    const positions = frames && positionalRoles(team, frames);
    const result = positions?.size ? resolveTeamRoles(team, overrides, positions) : initial;
    for (const [p, role] of result) {
      if (role !== initial.get(p)) usedPositions = true;
      if (!overrides || !Object.hasOwn(overrides, p.playerId)) {
        const observed = positions?.get(p);
        if (observed && observed !== role) positionConflict = true;
        if (role !== p.role && observed !== role) inferred = true;
      }
      roles[p.playerId] = role;
    }
  }
  // A unique solution by elimination can still have the solo lanes reversed.
  // Show the prefilled picks to the host even if normal review was turned off.
  const notice = positionConflict ? '客户端分路与前期走位不一致，请核对'
    : usedPositions ? '分路参考了 2 至 10 分钟的前期走位与补刀数据'
    : inferred ? '客户端分路缺失或重复，部分位置为推断结果' : undefined;
  return { roles, usedPositions, notice };
}
