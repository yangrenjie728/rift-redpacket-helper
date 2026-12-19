import { playerDisplayName } from '../shared';
import { readRoleQuests } from './role-quests';
import type {
  MapPosition,
  MatchPlayer,
  MatchSnapshot,
  Role,
  TeamId,
  TimelineData,
  TimelineEvent,
  TimelineFrame,
  TimelineParticipantFrame,
} from '../shared';

export interface RawLcuParticipant {
  participantId?: number;
  teamId?: number;
  puuid?: string;
  riotIdGameName?: string;
  summonerName?: string;
  championName?: string;
  championId?: number;
  teamPosition?: string;
  individualPosition?: string;
  selectedPosition?: string;
  roleQuestCompletionTimeMs?: number;
  roleQuestCompletionTimeSeconds?: number;
  pentakills?: number;
  pentaKills?: number;
  timeline?: { lane?: string; role?: string };
  stats?: Record<string, unknown>;
  /** SGP / Riot Match-v5 把数值平铺在 participant 根级。 */
  win?: boolean;
  kills?: number;
  deaths?: number;
  assists?: number;
  totalDamageDealtToChampions?: number;
  totalDamageTaken?: number;
  damageDealtToTurrets?: number;
  goldEarned?: number;
  visionScore?: number;
  timeCCingOthers?: number;
  totalHealsOnTeammates?: number;
  totalDamageShieldedOnTeammates?: number;
  damageSelfMitigated?: number;
  damageDealtToObjectives?: number;
  wardsPlaced?: number;
  wardsKilled?: number;
  controlWardsBought?: number;
  minionsKilled?: number;
  neutralMinionsKilled?: number;
  champLevel?: number;
  timeDeadSeconds?: number;
  turretKills?: number;
  totalMinionsKilled?: number;
  visionWardsBoughtInGame?: number;
  totalTimeSpentDead?: number;
  leaver?: boolean;
  gameEndedInEarlySurrender?: boolean;
  challenges?: Record<string, unknown>;
}

export interface RawLcuParticipantIdentity {
  participantId?: number;
  player?: {
    puuid?: string;
    gameName?: string;
    summonerName?: string;
  };
}

export interface RawLcuMatch {
  gameId?: number | string;
  matchId?: string;
  gameEndTimestamp?: number;
  gameCreation?: number;
  gameDuration?: number;
  mapId?: number;
  gameMode?: string;
  queueId?: number;
  teams?: { teamId?: number; win?: string | boolean }[];
  participantIdentities?: RawLcuParticipantIdentity[];
  participants?: RawLcuParticipant[];
  info?: RawLcuMatch;
}

export interface RawTimelineFrame {
  timestamp?: number;
  events?: RawTimelineEvent[];
  participantFrames?: Record<string, {
    participantId?: number;
    position?: { x?: number; y?: number };
    totalGold?: number;
    minionsKilled?: number;
    jungleMinionsKilled?: number;
    xp?: number;
    alive?: boolean;
    championStats?: { currentHealth?: number; health?: number };
  }>;
}

export interface RawTimelineEvent {
  type?: string;
  itemId?: number;
  timestamp?: number;
  victimId?: number;
  victimDamageReceived?: {
    participantId?: number; basic?: boolean; spellSlot?: number;
    magicDamage?: number; physicalDamage?: number; trueDamage?: number;
  }[];
  killerId?: number;
  participantId?: number;
  assistingParticipantIds?: number[];
  position?: { x?: number; y?: number };
  multiKillLength?: number;
  killType?: string;
  monsterType?: string;
  monsterSubType?: string;
  killerTeamId?: number;
  teamId?: number;
  stolen?: boolean;
  buildingType?: string;
  laneType?: string;
  winningTeam?: number;
}

export interface RawTimeline {
  frames?: RawTimelineFrame[];
  events?: RawTimelineEvent[];
  info?: { frames?: RawTimelineFrame[]; events?: RawTimelineEvent[] };
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeRole(raw: RawLcuParticipant): Pick<MatchPlayer, 'role' | 'roleSource'> {
  const candidates = [
    ['teamPosition', raw.teamPosition],
    ['individualPosition', raw.individualPosition],
    ['eog', raw.selectedPosition],
    ['legacyLane', raw.timeline?.lane],
  ] as const;
  for (const [roleSource, item] of candidates) {
    if (typeof item !== 'string') continue;
    const upper = item.toUpperCase();
    let role: Role | undefined;
    if (upper === 'TOP' || upper === 'JUNGLE' || upper === 'MIDDLE' || upper === 'UTILITY') role = upper;
    if (upper === 'MID') role = 'MIDDLE';
    if (upper === 'SUPPORT') role = 'UTILITY';
    if (upper === 'BOTTOM' || upper === 'BOT') {
      role = roleSource === 'legacyLane' && raw.timeline?.role?.toUpperCase().includes('SUPPORT') ? 'UTILITY' : 'BOTTOM';
    }
    if (role) return { role, roleSource };
  }
  return { role: null, roleSource: 'unknown' };
}

export interface RawEogBlock {
  gameId?: number | string;
  teams?: { teamId?: number; players?: RawLcuParticipant[] }[];
}

// 只认明确对队友生效的数值。总治疗、治疗单位数、自我减伤都不能替代。
// undefined 表示未提供，null 表示同一来源的多个别名相互矛盾。
function readProtection(row: RawLcuParticipant) {
  const values: Partial<Record<'healing' | 'shielding' | 'combined', number | null>> = {};
  for (const fields of [row, row.stats, row.challenges, row.stats?.challenges]) {
    if (!fields || typeof fields !== 'object') continue;
    for (const [key, raw] of Object.entries(fields)) {
      const name = key.replaceAll('_', '').toLowerCase();
      const field = /^(?:total)?heal(?:s|ing)?(?:on|to)(?:teammates|allies)$/.test(name) ? 'healing'
        : /^(?:total)?damageshielded(?:on|for)(?:teammates|allies)$/.test(name) ? 'shielding'
        : name === 'effectivehealandshielding' ? 'combined' : undefined;
      if (!field) continue;
      const value = typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim()) ? Number(raw) : numOrNull(raw);
      if (value === null || value < 0 || value > Number.MAX_SAFE_INTEGER) continue;
      values[field] = values[field] === undefined || values[field] === value ? value : null;
    }
  }
  return values;
}

export function enrichFromEndOfGame(raw: RawLcuMatch, eog: RawEogBlock, gameId: string): RawLcuMatch {
  const source = raw.info ?? raw;
  if (String(eog.gameId) !== gameId || String(source.gameId ?? source.matchId) !== gameId) return raw;
  const rows = source.participants ?? [];
  const ids = rows.map((p) => {
    const identities = p.participantId == null ? [] :
      source.participantIdentities?.filter((row) => row.participantId === p.participantId) ?? [];
    const identity = identities[0]?.player?.puuid;
    if (identities.length > 1 || (p.puuid && identity && p.puuid !== identity)) return undefined;
    return p.puuid || identity;
  });
  const participants = rows.map((p, index) => {
    const puuid = ids[index];
    if (!puuid || ids.indexOf(puuid) !== ids.lastIndexOf(puuid) || (p.teamId !== 100 && p.teamId !== 200)) return p;
    if (p.participantId != null && source.participantIdentities?.some((item) =>
      item.player?.puuid === puuid && item.participantId !== p.participantId)) return p;
    const matches = (eog.teams ?? []).flatMap((team) => (team.players ?? []).filter((row) => row.puuid === puuid)
      .map((row) => ({ row, teamId: team.teamId ?? row.teamId })));
    const extra = matches[0]?.row;
    if (matches.length !== 1 || matches[0]?.teamId !== p.teamId || !extra ||
        (extra.teamId != null && extra.teamId !== p.teamId)) return p;
    const original = readProtection(p);
    const panel = readProtection(extra);
    const originalRole = normalizeRole(p);
    const selectedPosition = extra.selectedPosition ?? extra.stats?.selectedPosition;
    const eogRole = typeof selectedPosition === 'string' ? normalizeRole({ selectedPosition }).role : null;
    const pentakills = numOrNull(extra.pentakills ?? extra.pentaKills ?? extra.stats?.pentakills ?? extra.stats?.pentaKills);
    const leaver = extra.leaver ?? extra.stats?.leaver;
    return {
      ...p,
      ...(original.healing === undefined && panel.healing != null && { totalHealsOnTeammates: panel.healing }),
      ...(original.shielding === undefined && panel.shielding != null && { totalDamageShieldedOnTeammates: panel.shielding }),
      ...(original.combined === undefined && panel.combined != null && {
        challenges: { ...p.challenges, effectiveHealAndShielding: panel.combined },
      }),
      selectedPosition: p.selectedPosition ?? (eogRole && (!originalRole.role || originalRole.role === eogRole)
        ? selectedPosition as string : undefined),
      pentakills: p.pentakills ?? p.pentaKills ?? (p.stats?.pentakills == null && p.stats?.pentaKills == null ? pentakills ?? undefined : undefined),
      leaver: p.leaver ?? (p.stats?.leaver == null && typeof leaver === 'boolean' ? leaver : undefined),
    };
  });
  return { ...source, participants };
}

function normalizeChallenges(raw: unknown): Record<string, number | boolean> | null {
  if (!raw || typeof raw !== 'object') return null;
  const out: Record<string, number | boolean> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizePos(raw?: { x?: number; y?: number } | null): MapPosition | null {
  if (!raw || typeof raw.x !== 'number' || typeof raw.y !== 'number') return null;
  if (!Number.isFinite(raw.x) || !Number.isFinite(raw.y)) return null;
  return { x: raw.x, y: raw.y };
}

function normalizeMonster(
  monsterType?: string,
  monsterSubType?: string,
): 'baron' | 'elderDragon' | 'dragon' | 'herald' | 'voidGrub' | 'other' {
  const type = (monsterType ?? '').toUpperCase();
  const sub = (monsterSubType ?? '').toUpperCase();
  if (type === 'BARON_NASHOR') return 'baron';
  if (sub === 'ELDER_DRAGON' || type === 'ELDER_DRAGON') return 'elderDragon';
  if (type === 'DRAGON') return 'dragon';
  if (type === 'RIFTHERALD') return 'herald';
  if (type === 'HORDE' || type === 'VOID_GRUB' || sub === 'VOID_GRUB') return 'voidGrub';
  return 'other';
}

function normalizeLane(laneType?: string): 'TOP' | 'MIDDLE' | 'BOTTOM' | null {
  const upper = (laneType ?? '').toUpperCase();
  if (upper.includes('TOP')) return 'TOP';
  if (upper.includes('MID')) return 'MIDDLE';
  if (upper.includes('BOT')) return 'BOTTOM';
  return null;
}

function toTeamId(value: unknown): TeamId {
  return value === 200 ? 200 : 100;
}

export function rawTimelineFrames(raw: RawTimeline | null): RawTimelineFrame[] {
  if (Array.isArray(raw?.info?.frames) && raw.info.frames.length) return raw.info.frames;
  return Array.isArray(raw?.frames) ? raw.frames : [];
}

export function rawTimelineEvents(raw: RawTimeline | null): RawTimelineEvent[] {
  return [
    ...(Array.isArray(raw?.events) ? raw.events : []),
    ...(Array.isArray(raw?.info?.events) ? raw.info.events : []),
    ...rawTimelineFrames(raw).flatMap((frame) => Array.isArray(frame?.events) ? frame.events : []),
  ].filter((event) => typeof event?.type === 'string' && (numOrNull(event.timestamp) ?? -1) >= 0);
}

function normalizeParticipantFrame(key: string, item: NonNullable<RawTimelineFrame['participantFrames']>[string]): TimelineParticipantFrame | null {
  if (!item || typeof item !== 'object') return null;
  const participantId = numOrNull(item.participantId) ?? Number(key);
  if (!Number.isInteger(participantId) || participantId <= 0) return null;
  const health = [item.championStats?.currentHealth, item.championStats?.health]
    .find((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  const position = normalizePos(item.position);
  const totalGold = numOrNull(item.totalGold);
  const experience = numOrNull(item.xp);
  const alive = typeof item.alive === 'boolean' ? item.alive : health === undefined ? null : health > 0;
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 5000;
  return position !== null || totalGold !== null || experience !== null || alive !== null
    ? { participantId, position, totalGold, experience, alive,
        ...(count(item.minionsKilled) && { minionsKilled: item.minionsKilled }),
        ...(count(item.jungleMinionsKilled) && { jungleMinionsKilled: item.jungleMinionsKilled }),
      } : null;
}

export function normalizeTimelineFrames(raw: RawTimeline): TimelineFrame[] {
  return rawTimelineFrames(raw).flatMap((frame) => {
    const timestampMs = numOrNull(frame?.timestamp);
    if (timestampMs === null || timestampMs < 0 || !frame.participantFrames || typeof frame.participantFrames !== 'object') return [];
    const participants = Object.entries(frame.participantFrames).flatMap(([key, item]) => {
      const player = normalizeParticipantFrame(key, item);
      return player === null ? [] : [player];
    }).sort((a, b) => a.participantId - b.participantId);
    return participants.length ? [{ timestampMs, participants }] : [];
  });
}

/** 将 LCU 或 SGP 原始时间轴 JSON 转换为共享契约 TimelineData。 */
export function normalizeTimeline(
  raw: RawTimeline,
  durationMs: number,
  winningTeamId: TeamId,
  teamByParticipantId: Map<number, TeamId>,
): TimelineData {
  const frames = normalizeTimelineFrames(raw);
  const rawEvents = rawTimelineEvents(raw);

  const events: TimelineEvent[] = [];
  let hasGameEnd = false;

  const seen = new Set<string>();
  for (const event of rawEvents) {
    const ts = numOrNull(event?.timestamp);
    if (ts === null || ts < 0 || ts > durationMs + 1000) continue;
    const key = JSON.stringify([event.type, ts, event.killerId, event.victimId,
      event.participantId, event.monsterType, event.monsterSubType, event.buildingType,
      event.teamId, event.multiKillLength, event.laneType]);
    if (seen.has(key)) continue;
    seen.add(key);
    const type = (event.type ?? '').toUpperCase();

    if (type === 'CHAMPION_KILL' && typeof event.victimId === 'number') {
      const victimTeam = teamByParticipantId.get(event.victimId);
      const spells = new Set<number>();
      if (victimTeam && Array.isArray(event.victimDamageReceived)) {
        for (const damage of event.victimDamageReceived) {
          const attacker = damage?.participantId;
          const slot = damage?.spellSlot;
          if (!attacker || !teamByParticipantId.has(attacker) || teamByParticipantId.get(attacker) === victimTeam ||
              damage.basic !== false || slot == null || !Number.isInteger(slot) || slot < 0 || slot > 3) continue;
          if ([damage.magicDamage, damage.physicalDamage, damage.trueDamage].some(n => (numOrNull(n) ?? 0) > 0)) {
            spells.add(attacker * 4 + slot);
          }
        }
      }
      events.push({
        type: 'championKill',
        ...(spells.size && spells.size <= 20 ? { enemyAbilitySources: spells.size } : {}),
        timestampMs: ts,
        victimId: event.victimId,
        ...(typeof event.killerId === 'number' && Number.isInteger(event.killerId) && event.killerId >= 0
          ? {} : { killerIdKnown: false }),
        killerId: typeof event.killerId === 'number' && event.killerId > 0 ? event.killerId : null,
        assistingParticipantIds: Array.isArray(event.assistingParticipantIds)
          ? event.assistingParticipantIds.filter((id): id is number => typeof id === 'number')
          : null,
        position: normalizePos(event.position),
      });
    } else if (
      (type === 'CHAMPION_SPECIAL_KILL' || type === 'MULTIKILL') &&
      typeof event.multiKillLength === 'number' &&
      event.multiKillLength >= 2
    ) {
      const pid = event.killerId ?? event.participantId;
      if (typeof pid === 'number' && pid > 0) {
        events.push({
          type: 'multiKill',
          timestampMs: ts,
          participantId: pid,
          count: event.multiKillLength,
        });
      }
    } else if (type === 'ELITE_MONSTER_KILL') {
      const killerId =
        typeof event.killerId === 'number' && event.killerId > 0 ? event.killerId : null;
      const killerTeam = killerId === null ? undefined : teamByParticipantId.get(killerId);
      const reportedTeam = event.killerTeamId ?? event.teamId;
      const inferredTeam = reportedTeam === 100 || reportedTeam === 200 ? reportedTeam : killerTeam;
      if (inferredTeam === undefined) continue;
      // 争抢时名单可能包含双方。仅在最后一击与阵营相符时剔除敌方，未知身份不能当成敌方忽略。
      const ids = event.assistingParticipantIds;
      let assists = Array.isArray(ids) && ids.every((id) => teamByParticipantId.has(id)) ? ids : null;
      if (assists && killerTeam === inferredTeam) {
        assists = [...new Set(assists)].filter((id) => id !== killerId && teamByParticipantId.get(id) === killerTeam);
      }
      events.push({
        type: 'epicMonsterKill',
        timestampMs: ts,
        monster: normalizeMonster(event.monsterType, event.monsterSubType),
        teamId: inferredTeam,
        killerId,
        assistingParticipantIds: assists,
        stolen: typeof event.stolen === 'boolean' ? event.stolen : null,
      });
    } else if (type === 'BUILDING_KILL' && (event.teamId === 100 || event.teamId === 200)) {
      const buildingRaw = (event.buildingType ?? '').toUpperCase();
      const building: 'turret' | 'inhibitor' | 'nexus' =
        buildingRaw.includes('INHIBITOR')
          ? 'inhibitor'
          : buildingRaw.includes('NEXUS')
            ? 'nexus'
            : 'turret';
      events.push({
        type: 'buildingKill',
        timestampMs: ts,
        building,
        destroyedTeamId: toTeamId(event.teamId),
        lane: normalizeLane(event.laneType),
        killerId: typeof event.killerId === 'number' && event.killerId > 0 ? event.killerId : null,
      });
    } else if (type === 'GAME_END') {
      hasGameEnd = true;
      events.push({
        type: 'gameEnd',
        timestampMs: ts,
        winningTeamId: event.winningTeam !== undefined ? toTeamId(event.winningTeam) : winningTeamId,
      });
    }
  }

  if (!hasGameEnd) {
    events.push({ type: 'gameEnd', timestampMs: durationMs, winningTeamId });
  }

  frames.sort((a, b) => a.timestampMs - b.timestampMs);
  events.sort((a, b) => a.timestampMs - b.timestampMs);
  return { frames, events };
}

/** 检测国服 LCU 详情是否缺失关键字段（如 teamPosition 或 challenges），以决定是否降级拉取 SGP。 */
export function needsSgpFallback(raw: RawLcuMatch): boolean {
  const source = raw.info ?? raw;
  const participants = source.participants ?? [];
  if (participants.length < 10) return true;
  const missingRole = [100, 200].some((team) =>
    new Set(participants.filter((p) => p.teamId === team)
      .map((p) => normalizeRole(p).role).filter(Boolean)).size !== 5);
  const missingChallenges = participants.every((p) => {
    const ch = p.challenges ?? (p.stats?.challenges as Record<string, unknown> | undefined);
    return !ch || Object.keys(ch).length === 0;
  });
  return missingRole || missingChallenges;
}

/** Enrich existing rows by identity, retaining the LCU timeline's participant IDs. */
export function mergeMatchDetails(lcu: RawLcuMatch, sgp: RawLcuMatch): RawLcuMatch {
  const original = lcu.info ?? lcu;
  const extra = sgp.info ?? sgp;
  const defined = <T extends object>(record: T): Partial<T> =>
    Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined && value !== null)) as Partial<T>;
  if (!original.participants || original.participants.length < 10) return extra;
  const ids = new Map(original.participantIdentities?.map(({ participantId, player }) => [participantId, player?.puuid]));
  const enrich = new Map(extra.participants?.filter((p) => p.puuid).map((p) => [p.puuid, p]));
  const participants = original.participants.map((row) => {
    const supplemental = enrich.get(row.puuid ?? ids.get(row.participantId));
    if (!supplemental || supplemental.teamId !== row.teamId) return row;
    // Prefer an explicit SGP teamPosition to an inferred/duplicate legacy lane.
    return {
      ...defined(row), ...defined(supplemental), participantId: row.participantId,
      stats: { ...defined(row.stats ?? {}), ...defined(supplemental.stats ?? {}) },
      challenges: {
        ...defined(normalizeChallenges(row.challenges ?? row.stats?.challenges) ?? {}),
        ...defined(normalizeChallenges(supplemental.challenges ?? supplemental.stats?.challenges) ?? {}),
      },
    };
  });
  return {
    ...defined(original), ...defined(extra), participants,
    participantIdentities: original.participantIdentities,
  };
}

const EPIC_WEIGHTS = { baron: 2, elderDragon: 2, dragon: 1.2, herald: 1.2, voidGrub: 0.45, other: 0 };
const EPIC_CHALLENGES = {
  baronTakedowns: 2, elderDragonTakedowns: 2, dragonTakedowns: 1.2,
  riftHeraldTakedowns: 1.2, voidMonsterKill: 0.45,
} as const;

type EpicCategory = 'baron' | 'elderDragon' | 'dragon' | 'herald' | 'voidGrub';
const EPIC_CHALLENGE_TO_CATEGORY: Record<keyof typeof EPIC_CHALLENGES, EpicCategory> = {
  baronTakedowns: 'baron',
  elderDragonTakedowns: 'elderDragon',
  dragonTakedowns: 'dragon',
  riftHeraldTakedowns: 'herald',
  voidMonsterKill: 'voidGrub',
};

function timelineEpicParticipation(timeline: TimelineData, teamById: Map<number, TeamId>) {
  const byParticipant = new Map<number, number>();
  const byParticipantCategory = new Map<number, Partial<Record<EpicCategory, { count: number; weight: number }>>>();
  let opportunities = 0;
  let opportunityCount = 0;
  let unverified = false;
  let verifiedCount = 0;
  type EpicEvent = Extract<TimelineEvent, { type: 'epicMonsterKill' }>;
  let grubs: EpicEvent[] = [];
  const add = (event: EpicEvent, weight: number) => {
    opportunities += weight;
    const category = event.monster as EpicCategory;
    for (const id of new Set([event.killerId, ...(event.assistingParticipantIds ?? [])])) {
      if (id !== null) {
        byParticipant.set(id, (byParticipant.get(id) ?? 0) + weight);
        const map = byParticipantCategory.get(id) ?? {};
        const prev = map[category] ?? { count: 0, weight: 0 };
        map[category] = { count: prev.count + 1, weight: prev.weight + weight };
        byParticipantCategory.set(id, map);
      }
    }
  };
  const finishWave = () => {
    const perGrub = Math.min(EPIC_WEIGHTS.voidGrub, 0.9 / Math.max(1, grubs.length));
    if (grubs.length) opportunityCount++;
    for (const event of grubs) add(event, perGrub);
    grubs = [];
  };
  for (const event of timeline.events) {
    if (event.type !== 'epicMonsterKill' || event.monster === 'other') continue;
    if (event.killerId === null || teamById.get(event.killerId) !== event.teamId ||
        event.assistingParticipantIds === null ||
        event.assistingParticipantIds.some((id) => teamById.get(id) !== event.teamId)) {
      unverified = true;
      continue;
    }
    verifiedCount++;
    if (event.monster === 'voidGrub') {
      if (grubs.length && event.timestampMs - grubs[0]!.timestampMs > 90_000) finishWave();
      grubs.push(event);
    } else {
      opportunityCount++;
      add(event, EPIC_WEIGHTS[event.monster]);
    }
  }
  finishWave();
  return { opportunities, opportunityCount, byParticipant, byParticipantCategory, unverified, verifiedCount };
}

const KDA_FIELDS = ['kills', 'deaths', 'assists'] as const;

/** A partial timeline must not turn an unknown counter into a confirmed zero. */
function reconcileKda(players: MatchPlayer[], timeline: TimelineData) {
  if (!players.some((p) => p.stats.missingKda?.length)) return;
  const byId = new Map(players.filter((p) => p.participantIdKnown !== false).map((p) => [p.participantId, p]));
  if (players.length !== 10 || byId.size !== 10) return;
  const events = timeline.events.filter((e) => e.type === 'championKill');
  if (!events.length) return;
  const counts = new Map(players.map((p) => [p.participantId, { kills: 0, deaths: 0, assists: 0 }]));
  const incompleteAssists = new Set<TeamId>();
  for (const event of events) {
    const victim = byId.get(event.victimId);
    const killer = event.killerId === null ? null : byId.get(event.killerId);
    if (!victim || event.killerIdKnown === false ||
        (event.killerId !== null && (!killer || killer.teamId === victim.teamId))) return;
    counts.get(event.victimId)!.deaths++;
    if (!killer) continue;
    counts.get(killer.participantId)!.kills++;
    const assists = event.assistingParticipantIds;
    if (!assists || assists.some((id) =>
      id === killer.participantId || byId.get(id)?.teamId !== killer.teamId)) {
      incompleteAssists.add(killer.teamId);
      continue;
    }
    for (const id of new Set(assists)) counts.get(id)!.assists++;
  }
  const consistent = (p: MatchPlayer, field: (typeof KDA_FIELDS)[number]) =>
    p.stats.missingKda?.includes(field) || p.stats[field] === counts.get(p.participantId)![field];

  if (!players.every((p) => consistent(p, 'kills') && consistent(p, 'deaths'))) return;
  const observed = players.map((player) => ({ teamId: player.teamId, missing: player.stats.missingKda ?? [] }));
  for (const teamId of [100, 200] as const) {
    const team = players.filter((p) => p.teamId === teamId);
    if (!team.some((p) => !p.stats.missingKda?.includes('kills')) ||
        !team.some((p) => !p.stats.missingKda?.includes('deaths'))) continue;
    const opposing = observed.filter((p) => p.teamId !== teamId);
    const canVerify = {
      kills: opposing.every((p) => !p.missing.includes('deaths')),
      deaths: opposing.every((p) => !p.missing.includes('kills')),
      assists: !incompleteAssists.has(teamId) && team.every((p) => consistent(p, 'assists')),
    };
    for (const player of team) {
      const { stats } = player;
      const countsForPlayer = counts.get(player.participantId)!;
      if (!stats.missingKda) continue;
      stats.missingKda = stats.missingKda.filter((field) => {
        if (!canVerify[field]) return true;
        stats[field] = countsForPlayer[field];
        return false;
      });
      if (!stats.missingKda.length) delete stats.missingKda;
    }
  }
}

/** 将 LCU 或 SGP 原始对局详情 + 可选时间轴转换为共享契约 MatchSnapshot。 */
export function normalizeMatchSnapshot(params: {
  rawMatch: RawLcuMatch;
  rawTimeline: RawTimeline | null;
  premadePlayerIds: string[] | null;
  ourPuuid?: string;
}): MatchSnapshot {
  const source = params.rawMatch.info ?? params.rawMatch;
  const identityById = new Map<number, { puuid?: string; displayName?: string }>();
  const idsByPuuid = new Map<string, Set<number>>();
  for (const item of source.participantIdentities ?? []) {
    const id = item.participantId;
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) continue;
    const puuid = item.player?.puuid;
    if (puuid) {
      const ids = idsByPuuid.get(puuid) ?? new Set<number>();
      ids.add(id);
      idsByPuuid.set(puuid, ids);
    }
    identityById.set(id, { puuid, displayName: item.player?.gameName || item.player?.summonerName });
  }

  const rawParticipants = source.participants ?? [];
  const providerIds = rawParticipants.map((p) => {
    const explicit = p.participantId;
    const validExplicit = typeof explicit === 'number' && Number.isInteger(explicit) && explicit > 0 ? explicit : null;
    const matches = p.puuid ? idsByPuuid.get(p.puuid) : undefined;
    if (validExplicit !== null) {
      const identityPuuid = identityById.get(validExplicit)?.puuid;
      if (p.puuid && identityPuuid && identityPuuid !== p.puuid) return null;
      if (matches && (!matches.has(validExplicit) || matches.size > 1)) return null;
      return validExplicit;
    }
    return matches?.size === 1 ? [...matches][0]! : null;
  });
  const idCounts = new Map<number, number>();
  for (const id of providerIds) if (id !== null) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);

  const teamByParticipantId = new Map<number, TeamId>();
  const players: MatchPlayer[] = rawParticipants.map((p, index) => {
    const providerId = providerIds[index] ?? null;
    const participantIdKnown = providerId !== null && idCounts.get(providerId) === 1;
    // Negative IDs are local display keys and can never match a real timeline participant.
    const participantId = participantIdKnown ? providerId : -(index + 1);
    const teamId = toTeamId(p.teamId);
    if (participantIdKnown && (p.teamId === 100 || p.teamId === 200)) teamByParticipantId.set(participantId, teamId);
    const identity = participantIdKnown ? identityById.get(participantId) : undefined;
    const stats = p.stats ?? {};

    const playerId = p.puuid || identity?.puuid || `participant-${participantId}`;
    const displayName = playerDisplayName(
      p.riotIdGameName || p.summonerName || identity?.displayName || `玩家${index + 1}`,
    );

    const stat = (key: keyof RawLcuParticipant, ...aliases: (keyof RawLcuParticipant)[]) => {
      for (const name of [key, ...aliases]) {
        const value = numOrNull(p[name]) ?? numOrNull(stats[name]);
        if (value !== null && value >= 0) return value;
      }
      return null;
    };
    const missingKda = KDA_FIELDS.filter((key) => stat(key) === null);
    const kills = stat('kills') ?? 0;
    const deaths = stat('deaths') ?? 0;
    const assists = stat('assists') ?? 0;
    const protection = readProtection(p);
    const challenges = normalizeChallenges({
      ...normalizeChallenges(stats.challenges), ...normalizeChallenges(p.challenges),
      effectiveHealAndShielding: protection.combined,
    });
    const epicValues = Object.entries(EPIC_CHALLENGES)
      .flatMap(([key, weight]) => typeof challenges?.[key] === 'number'
        ? [(challenges[key] as number) * weight] : []);

    const afkFlag =
      typeof p.leaver === 'boolean'
        ? p.leaver
        : typeof stats.leaver === 'boolean'
          ? stats.leaver
          : false;

    return {
      playerId,
      displayName,
      participantId,
      participantIdKnown,
      teamId,
      ...normalizeRole(p),
      champion: p.championName || (p.championId ? `Champion#${p.championId}` : 'Unknown'),
      afk: afkFlag,
      stats: {
        ...(stat('pentakills', 'pentaKills') !== null ? { pentakills: stat('pentakills', 'pentaKills')! } : {}),
        kills,
        deaths,
        assists,
        ...(missingKda.length > 0 ? { missingKda } : {}),
        damageToChampions: stat('totalDamageDealtToChampions'),
        damageTaken: stat('totalDamageTaken'),
        turretDamage: stat('damageDealtToTurrets'),
        goldEarned: stat('goldEarned'),
        visionScore: stat('visionScore'),
        crowdControlSeconds: stat('timeCCingOthers'),
        allyHealing: protection.healing ?? null,
        allyShielding: protection.shielding ?? null,
        damageSelfMitigated: stat('damageSelfMitigated'),
        damageDealtToObjectives: stat('damageDealtToObjectives'),
        wardsPlaced: stat('wardsPlaced'),
        wardsKilled: stat('wardsKilled'),
        controlWardsBought: stat('controlWardsBought', 'visionWardsBoughtInGame'),
        minionsKilled: stat('minionsKilled', 'totalMinionsKilled'),
        neutralMinionsKilled: stat('neutralMinionsKilled'),
        champLevel: stat('champLevel'),
        timeDeadSeconds: stat('timeDeadSeconds', 'totalTimeSpentDead'),
        turretKills: stat('turretKills'),
        killParticipation: null,
        epicMonsterParticipation: epicValues.length > 0 ? epicValues.reduce((a, b) => a + b, 0) : null,
        ...(epicValues.length > 0 ? { epicMonsterSource: 'challenges' as const } : {}),
        challenges,
      },
    };
  });

  const rawDuration = numOrNull(source.gameDuration) ?? 0;
  // LCU gameDuration 通常为秒（< 100_000），若为毫秒则直接使用
  const durationMs = rawDuration > 100_000 ? rawDuration : rawDuration * 1000;
  if (source.mapId === 11) readRoleQuests(players, rawParticipants, rawTimelineEvents(params.rawTimeline), durationMs);

  const winningTeams = (source.teams ?? []).filter(
    (team) => (team.teamId === 100 || team.teamId === 200) &&
      (team.win === 'Win' || team.win === true),
  );
  const rawTimelineEnd = rawTimelineEvents(params.rawTimeline).reverse().find(event => event.type === 'GAME_END' &&
    (event.winningTeam === 100 || event.winningTeam === 200));
  const winningTeamEntry = winningTeams.length === 1 ? winningTeams[0] :
    rawTimelineEnd ? { teamId: rawTimelineEnd.winningTeam } : undefined;
  const winningTeamId: TeamId = winningTeamEntry ? toTeamId(winningTeamEntry.teamId) : 100;

  // 推断我方阵营：优先用大厅缓存的 premadePlayerIds 或当前玩家 puuid
  const premadeSet = new Set(params.premadePlayerIds ?? []);
  const ourMember =
    players.find((p) => params.ourPuuid && p.playerId === params.ourPuuid) ??
    players.find((p) => premadeSet.has(p.playerId));
  const premadeTeams = new Set(players.filter((p) => premadeSet.has(p.playerId)).map(p => p.teamId));
  const ourTeamKnown = Boolean(ourMember && rawParticipants.every((p) => p.teamId === 100 || p.teamId === 200) &&
    premadeTeams.size <= 1 &&
    (premadeTeams.size === 0 || premadeTeams.has(ourMember.teamId)));
  const ourTeamId: TeamId = ourMember?.teamId ?? 100;

  const creation = numOrNull(source.gameCreation);
  const end = numOrNull(source.gameEndTimestamp) ?? (creation === null ? null : creation + durationMs);
  const endedAtKnown = end !== null && end > 0 && end <= 8.64e15;
  const endedAtMs = endedAtKnown ? end : Date.now();

  const matchId = String(source.matchId ?? source.gameId ?? `match-${endedAtMs}`);
  const timeline = params.rawTimeline
    ? normalizeTimeline(params.rawTimeline, durationMs, winningTeamId, teamByParticipantId)
    : null;

  if (timeline) {
    reconcileKda(players, timeline);
    const epic = timelineEpicParticipation(timeline, teamByParticipantId);
    const timelineContradictsChallenges = players.some((player) => {
      if (player.participantIdKnown === false) return false;
      const ch = player.stats.challenges;
      if (!ch) return false;
      const tlCats = epic.byParticipantCategory.get(player.participantId);
      return (Object.keys(EPIC_CHALLENGES) as (keyof typeof EPIC_CHALLENGES)[]).some((key) => {
        const chCount = ch[key];
        if (typeof chCount !== 'number' || !Number.isFinite(chCount) || chCount <= 0) return false;
        const tlCount = tlCats?.[EPIC_CHALLENGE_TO_CATEGORY[key]]?.count ?? 0;
        return chCount > tlCount;
      });
    });
    for (const player of players) {
      const { stats } = player;
      if (player.participantIdKnown === false) continue;
      if (epic.unverified || timelineContradictsChallenges) stats.epicMonsterParticipationComplete = false;
      if (timelineContradictsChallenges) {
        const tlCats = epic.byParticipantCategory.get(player.participantId);
        let merged = 0;
        let hasAny = stats.epicMonsterParticipation !== null || epic.verifiedCount > 0;
        for (const [key, unitWeight] of Object.entries(EPIC_CHALLENGES) as [keyof typeof EPIC_CHALLENGES, number][]) {
          const category = EPIC_CHALLENGE_TO_CATEGORY[key];
          const chRaw = stats.challenges?.[key];
          const chWeight = typeof chRaw === 'number' && Number.isFinite(chRaw) && chRaw >= 0 ? chRaw * unitWeight : 0;
          const tlWeight = tlCats?.[category]?.weight ?? 0;
          merged += Math.max(chWeight, tlWeight);
        }
        if (hasAny) {
          stats.epicMonsterParticipation = merged;
          stats.epicMonsterSource = 'challenges';
        }
      } else if (epic.verifiedCount || (!epic.unverified && stats.epicMonsterParticipation === null)) {
        stats.epicMonsterOpportunities = epic.opportunities;
        stats.epicMonsterOpportunityCount = epic.opportunityCount;
        stats.epicMonsterParticipation = epic.byParticipant.get(player.participantId) ?? 0;
        stats.epicMonsterSource = 'timeline';
      }
    }
  }

  for (const teamId of [100, 200] as const) {
    const team = players.filter((p) => p.teamId === teamId);
    const completeKills = team.length === 5 && team.every((p) => !p.stats.missingKda?.includes('kills'));
    const teamKills = team.reduce((sum, p) => sum + p.stats.kills, 0);
    for (const player of team) {
      const s = player.stats;
      const provided = s.challenges?.killParticipation;
      const derived = completeKills && !s.missingKda?.includes('assists')
        ? teamKills > 0 ? (s.kills + s.assists) / teamKills : 0 : null;
      const kp = typeof provided === 'number' ? provided : derived;
      s.killParticipation = kp === null ? null : Math.min(1, Math.max(0, kp));
    }
  }

  return {
    matchId,
    endedAt: new Date(endedAtMs).toISOString(),
    endedAtKnown,
    durationMs,
    mapId: numOrNull(source.mapId) ?? 0,
    gameMode: typeof source.gameMode === 'string' ? source.gameMode : 'UNKNOWN',
    queueId: numOrNull(source.queueId),
    ourTeamId,
    winningTeamId,
    winningTeamKnown: Boolean(winningTeamEntry),
    ourTeamKnown,
    premadePlayerIds: params.premadePlayerIds ? [...params.premadePlayerIds] : null,
    players,
    timeline,
  };
}
