/**
 * T02 · 国服 LCU / SGP 100% 纯只读赛后采集器（浏览器安全，可注入底层 GET 客户端）。
 *
 * ACE 反作弊红线保障：
 * - 仅允许白名单只读路径发起 GET 请求，禁止任何写入操作。
 * - 严禁对局进行中（InProgress）轮询任何接口。
 * - 赛前只从组队名单核验五排，在进入 EndOfGame 时低频触发详情 + 时间轴拉取（最多重试 3 次）。
 */
import type { MatchPlayerRef, MatchSnapshot } from '../shared';
import { validateFiveStackMatch, SOLO_DUO_QUEUE_ID, type MatchEligibility } from './filter';
import {
  enrichFromEndOfGame,
  needsSgpFallback,
  normalizeMatchSnapshot,
  normalizeTimelineFrames,
  rawTimelineEvents,
  rawTimelineFrames,
  mergeMatchDetails,
  type RawEogBlock,
  type RawLcuMatch,
  type RawLcuParticipant,
  type RawLcuParticipantIdentity,
  type RawTimeline,
  type RawTimelineEvent,
} from './normalize';

export type GameflowPhase =
  | 'None'
  | 'Lobby'
  | 'Matchmaking'
  | 'ReadyCheck'
  | 'ChampSelect'
  | 'GameStart'
  | 'InProgress'
  | 'WaitingForStats'
  | 'PreEndOfGame'
  | 'EndOfGame'
  | 'Reconnect'
  | string;

const ALLOWED_LCU_GET_PREFIXES = [
  '/lol-gameflow/v1/gameflow-phase',
  '/lol-lobby/v2/lobby',
  '/lol-lobby/v2/lobby/members',
  '/lol-summoner/v1/current-summoner',
  '/lol-end-of-game/v1/eog-stats-block',
  '/lol-match-history/v1/games/',
  '/lol-match-history/v1/game-timelines/',
  '/lol-match-history/v1/products/lol/',
  '/entitlements/v1/token',
] as const;

export function assertReadOnlyLcuPath(path: string): void {
  const allowed = !/(?:\.\.|%2e|%2f|%5c|\\|:\/\/)/i.test(path) &&
    ALLOWED_LCU_GET_PREFIXES.some((prefix) => prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix);
  if (!allowed) {
    throw new Error(`拒绝访问非白名单只读 LCU 路径: ${path}`);
  }
}

export interface LcuReadOnlyClient {
  /** 强制仅允许 GET 只读请求。 */
  getJson<T = unknown>(path: string): Promise<T>;
}

export interface SgpReadOnlyClient {
  getMatchDetail(gameId: string): Promise<RawLcuMatch | null>;
  getMatchTimeline(gameId: string): Promise<RawTimeline | null>;
}

export interface CollectorOptions {
  lcu: LcuReadOnlyClient;
  sgp?: SgpReadOnlyClient;
  nativeLive?: boolean;
  /** 时间轴延迟重试次数（PRD 要求最多 3 次）。 */
  timelineMaxRetries?: number;
  /** 重试退避间隔（ms，PRD 默认 2000ms）。 */
  retryDelayMs?: number;
  wait?: (ms: number) => Promise<void>;
  /** 可注入时钟，供测试与历史补录时间校验。 */
  now?: () => number;
  /** 脱敏落盘钩子（供桌面端或探针脚本落盘至 fixtures/private/）。 */
  onSnapshotSaved?: (snapshot: MatchSnapshot) => Promise<void> | void;
}

export interface CollectResult {
  status: 'collected' | 'ignored' | 'manual_review' | 'error';
  eligibility?: MatchEligibility;
  snapshot?: MatchSnapshot;
  source?: 'lcu' | 'sgp';
  timelineDegraded?: boolean;
  /** Automatic fallback only if we could not observe a roster at all. */
  unverifiedPreview?: true;
  reason?: string;
}

interface RawLobby {
  members?: {
    puuid?: string;
    summonerName?: string;
    gameName?: string;
  }[];
}

function partyMembers(rows: NonNullable<RawLobby['members']>) {
  const members: MatchPlayerRef[] = [];
  if (rows.length > 5) return members;
  for (const row of rows) {
    const id = typeof row?.puuid === 'string' ? row.puuid.trim() : '';
    if (!id || /^0[-0]*$/.test(id) || members.some(p => p.playerId === id)) continue;
    members.push({ playerId: id, displayName: row.gameName || row.summonerName || '队友 ' + (members.length + 1) });
  }
  return members;
}

interface RawHistoryEntry {
  gameId?: number | string;
  gameCreation?: number;
  gameDuration?: number;
  gameMode?: string;
  mapId?: number;
  queueId?: number;
  participants?: RawLcuParticipant[];
  participantIdentities?: RawLcuParticipantIdentity[];
}

const defaultWait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export interface RecentMatchSummary {
  gameId: string;
  gameCreationMs: number;
  durationMs: number;
  gameMode: string;
  mapId: number;
  queueId: number;
  won: boolean | null;
}

export interface RecentMatchListResult {
  ourPuuid: string | null;
  matches: RecentMatchSummary[];
}

export interface CollectHistoricalOptions {
  ourPuuid?: string;
}

export interface ReadOnlyMatchCollector {
  /** 赛前读取并缓存大厅名单。 */
  captureLobbyPremade(): Promise<MatchPlayerRef[]>;
  getCachedPremade(): MatchPlayerRef[];
  isInGame(): boolean;
  /** 监听 gameflow-phase：对局中零请求；赛前缓存五排、EndOfGame 采集战绩。 */
  handleGameflowPhase(phase: GameflowPhase): Promise<CollectResult | null>;
  /** 根据 gameId 手动执行一次只读采集（含 LCU→SGP 降级与时间轴 3 次重试）。 */
  collectMatchById(gameId: string, ourPuuid?: string): Promise<CollectResult>;
  /** 纯只读拉取当前召唤师最近 N 场历史对局摘要（默认 10，上限 20）。 */
  listRecentMatches(limit?: number): Promise<RecentMatchListResult>;
  /** 拉取指定历史对局并按规则校验（以已缓存大厅名单核验五排）。 */
  collectHistoricalMatch(gameId: string, options?: CollectHistoricalOptions): Promise<CollectResult>;
}

export function createReadOnlyCollector(options: CollectorOptions): ReadOnlyMatchCollector {
  const {
    lcu,
    sgp,
    nativeLive = false,
    timelineMaxRetries = 3,
    retryDelayMs = 2_000,
    wait = defaultWait,
    now = Date.now,
    onSnapshotSaved,
  } = options;

  let cachedPremade: MatchPlayerRef[] = [];
  let rosterSize = 0;
  let premadeCapturedAt: number | undefined;
  let lastCollectedGameId: string | null = null;
  // A result can be published later than the conclusion screen. Only this
  // exact game can reuse its pre-game proof during a manual history retry.
  let pendingResult: { gameId: string; cachedIds: string[]; capturedAt: number } | undefined;

  let gameflowPhase: GameflowPhase = 'None';
  let phaseSequence = 0;
  let restricted = new AbortController();
  let lobbyRead: Promise<MatchPlayerRef[]> | null = null;
  let lobbyReadSequence = -1;
  const isInGame = () => ['InProgress', 'GameStart', 'Reconnect'].includes(gameflowPhase);
  const guard = (signal: AbortSignal) => {
    if (signal.aborted || isInGame()) throw new Error('对局进行中，战绩将在结束后读取。');
  };

  async function whileAllowed<T>(signal: AbortSignal, request: () => Promise<T>): Promise<T> {
    guard(signal);
    let abort: (() => void) | undefined;
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(new Error('对局进行中，战绩将在结束后读取。'));
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const value = await Promise.race([request(), stopped]);
      guard(signal);
      return value;
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
    }
  }

  function safeGet<T>(path: string, signal = restricted.signal): Promise<T> {
    assertReadOnlyLcuPath(path);
    return whileAllowed(signal, () => lcu.getJson<T>(path));
  }

  async function fetchTimelineWithRetries(gameId: string, signal: AbortSignal): Promise<RawTimeline | null> {
    const attempts = Math.max(1, Math.min(3, Math.floor(timelineMaxRetries) || 1));
    const id = encodeURIComponent(gameId);
    const partial: { latest: RawTimeline | null } = { latest: null };
    const observedEvents = new Map<string, RawTimelineEvent>();
    const inspect = (value: RawTimeline | null) => {
      if (!value) return false;
      if (normalizeTimelineFrames(value).length > 0) return true;
      const events = rawTimelineEvents(value);
      if (events.length || rawTimelineFrames(value).some((frame) =>
        (typeof frame?.timestamp === 'number' && Number.isFinite(frame.timestamp) && frame.timestamp >= 0) ||
        (frame?.participantFrames && Object.keys(frame.participantFrames).length > 0))) {
        partial.latest = value;
        for (const event of events) observedEvents.set(JSON.stringify(event), event);
      }
      return false;
    };
    const mergeObserved = (value: RawTimeline): RawTimeline => {
      if (observedEvents.size === 0) return value;
      const existing = new Set([
        ...rawTimelineEvents(value).map((event) => JSON.stringify(event)),
        ...(value.events ?? []).map((event) => JSON.stringify(event)),
      ]);
      const extra: RawTimelineEvent[] = [];
      for (const [key, event] of observedEvents) {
        if (!existing.has(key)) {
          existing.add(key);
          extra.push(event);
        }
      }
      return extra.length ? { ...value, events: [...(value.events ?? []), ...extra] } : value;
    };
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      for (const path of [`/lol-match-history/v1/game-timelines/${id}`, `/lol-match-history/v1/games/${id}/timeline`]) {
        guard(signal);
        try {
          const timeline = await safeGet<RawTimeline | null>(path, signal);
          if (inspect(timeline)) return mergeObserved(timeline!);
        } catch {
          guard(signal);
        }
      }
      if (sgp) {
        guard(signal);
        try {
          const timeline = await whileAllowed(signal, () => sgp.getMatchTimeline(gameId));
          if (inspect(timeline)) return mergeObserved(timeline!);
        } catch {
          guard(signal);
        }
      }
      if (attempt < attempts && retryDelayMs > 0) {
        await whileAllowed(signal, () => wait(retryDelayMs));
      }
    }
    return partial.latest && { ...partial.latest, events: [...observedEvents.values()] };
  }

  function captureBatch(origin: 'live-lobby' | 'lcu-history', fromEndOfGame = false) {
    return {
      origin, fromEndOfGame, rosterSize, cachedIds: cachedPremade.map((p) => p.playerId),
      capturedAt: premadeCapturedAt, signal: restricted.signal,
    };
  }

  async function collectMatchInternal(
    gameId: string,
    opts: CollectHistoricalOptions,
    batch: ReturnType<typeof captureBatch> & { eog?: RawEogBlock },
  ): Promise<CollectResult> {
    const { origin, fromEndOfGame, cachedIds, capturedAt, signal, eog } = batch;
    guard(signal);
    let rawMatch: RawLcuMatch | null = null;
    let source: 'lcu' | 'sgp' = 'lcu';

    const tries = fromEndOfGame ? 3 : 1;
    for (let attempt = 0; attempt < tries; attempt++) {
      if (attempt && retryDelayMs > 0) await whileAllowed(signal, () => wait(retryDelayMs));
      try {
        const raw = await safeGet<RawLcuMatch>(
          `/lol-match-history/v1/games/${encodeURIComponent(gameId)}`, signal,
        );
        const detail = raw?.info ?? raw;
        if (!detail || !Array.isArray(detail.participants) || !detail.participants.length) continue;
        if ((nativeLive || fromEndOfGame) && detail.gameId != null && String(detail.gameId) !== gameId) continue;
        rawMatch = raw;
        break;
      } catch {
        guard(signal);
      }
    }

    if ((!rawMatch || needsSgpFallback(rawMatch)) && sgp) {
      try {
        const sgpMatch = await whileAllowed(signal, () => sgp.getMatchDetail(gameId));
        if (sgpMatch) {
          rawMatch = rawMatch ? mergeMatchDetails(rawMatch, sgpMatch) : sgpMatch;
          source = 'sgp';
        }
      } catch {
        guard(signal);
      }
    }

    if (!rawMatch) {
      return { status: 'error', reason: 'match_detail_unavailable' };
    }

    if (eog) rawMatch = enrichFromEndOfGame(rawMatch, eog, gameId);
    const rawTimeline = await fetchTimelineWithRetries(gameId, signal);
    guard(signal);
    const normalized = normalizeMatchSnapshot({
      rawMatch,
      rawTimeline,
      premadePlayerIds: origin === 'lcu-history' && opts.ourPuuid ? null : cachedIds,
      ourPuuid: opts.ourPuuid,
    });
    // Use the client game ID for both live and history, including any SGP fallback for this game.
    const withLobby: MatchSnapshot = { ...normalized, matchId: gameId, origin, premadePlayerIds: cachedIds };
    const ourTeamIds = new Set(withLobby.players.filter((p) => p.teamId === withLobby.ourTeamId).map((p) => p.playerId));
    const endedAtMs = Date.parse(normalized.endedAt);
    const matchStartedAtMs = endedAtMs - normalized.durationMs;
    const lobbyCapturedBeforeStart = (origin === 'live-lobby' && !nativeLive) || (
      normalized.endedAtKnown !== false &&
      Number.isFinite(endedAtMs) &&
      Number.isFinite(matchStartedAtMs) &&
      capturedAt !== undefined &&
      capturedAt <= matchStartedAtMs + 60_000 &&
      capturedAt < endedAtMs
    );
    const verified = normalized.ourTeamKnown === true && capturedAt !== undefined && lobbyCapturedBeforeStart &&
      withLobby.queueId !== SOLO_DUO_QUEUE_ID && withLobby.players.filter((p) => p.teamId === withLobby.ourTeamId).length === 5 &&
      ourTeamIds.size === 5 && cachedIds.length === 5 && new Set(cachedIds).size === 5 &&
      cachedIds.every((id) => ourTeamIds.has(id));
    const snapshot: MatchSnapshot = {
      ...withLobby, premadePlayerIds: verified ? cachedIds : null,
      premadeVerified: verified, premadeVerifiedAt: verified ? capturedAt : undefined,
      ...(nativeLive && verified && origin === 'live-lobby' && fromEndOfGame && eog
        ? { panelOnlyTrusted: true } : {}),
    };

    const eligibility = validateFiveStackMatch(snapshot);
    if (!eligibility.eligible) {
      return {
        status: eligibility.requiresManualReview ? 'manual_review' : 'ignored',
        ...(fromEndOfGame && eligibility.reason === 'not_five_stack' && cachedIds.length < 5 &&
          (batch.rosterSize === 0 || batch.rosterSize === 5) &&
          snapshot.queueId !== SOLO_DUO_QUEUE_ID && { unverifiedPreview: true as const }),
        eligibility,
        snapshot,
        source,
        timelineDegraded: snapshot.timeline === null,
      };
    }

    if (onSnapshotSaved) {
      await onSnapshotSaved(snapshot);
    }

    return {
      status: 'collected',
      eligibility,
      snapshot,
      source,
      timelineDegraded: snapshot.timeline === null,
    };
  }

  const collector: ReadOnlyMatchCollector = {
    isInGame,
    async captureLobbyPremade(): Promise<MatchPlayerRef[]> {
      const sequence = phaseSequence;
      if (lobbyRead && lobbyReadSequence === sequence) return lobbyRead;
      const request = (async () => {
        const signal = restricted.signal;
        const champSelect = gameflowPhase === 'ChampSelect';
        let rows: RawLobby['members'];
        try {
          rows = (await safeGet<RawLobby>('/lol-lobby/v2/lobby', signal))?.members;
        } catch (error) {
          if (!champSelect) throw error;
          guard(signal);
        }
        // Some clients only return the separate party roster during draft.
        // Never infer a premade from the five matchmade players in myTeam.
        const members = Array.isArray(rows) ? partyMembers(rows) : [];
        if (champSelect && sequence === phaseSequence && (!Array.isArray(rows) ||
            (!rows.length && !cachedPremade.length) || (rows.length === 5 && members.length < 5))) {
          try {
            const roster = await safeGet<RawLobby['members']>('/lol-lobby/v2/lobby/members', signal);
            if (Array.isArray(roster)) rows = roster;
          } catch {
            guard(signal);
          }
        }
        if (!Array.isArray(rows)) throw new Error('大厅未返回有效的组队名单。');
        if (sequence === phaseSequence) {
          rosterSize = rows.length;
          cachedPremade = partyMembers(rows);
          premadeCapturedAt = cachedPremade.length === 5 ? now() : undefined;
        }
        return [...cachedPremade];
      })();
      lobbyReadSequence = sequence;
      lobbyRead = request;
      try { return await request; }
      finally { if (lobbyRead === request) lobbyRead = null; }
    },

    getCachedPremade(): MatchPlayerRef[] {
      return [...cachedPremade];
    },

    async collectMatchById(gameId: string, ourPuuid?: string): Promise<CollectResult> {
      return collectMatchInternal(gameId, { ourPuuid }, captureBatch('live-lobby'));
    },

    async collectHistoricalMatch(
      gameId: string,
      opts: CollectHistoricalOptions = {},
    ): Promise<CollectResult> {
      const batch = captureBatch('lcu-history');
      const proof = pendingResult?.gameId === gameId ? pendingResult : undefined;
      return collectMatchInternal(gameId, opts, proof ? { ...batch, cachedIds: proof.cachedIds, capturedAt: proof.capturedAt } : batch);
    },

    async listRecentMatches(limit = 10): Promise<RecentMatchListResult> {
      const signal = restricted.signal;
      const clamped = Math.max(1, Math.min(20, Math.floor(limit)));
      const current = await safeGet<{ puuid?: string }>('/lol-summoner/v1/current-summoner', signal);
      const ourPuuid = typeof current?.puuid === 'string' && current.puuid.length > 0 ? current.puuid : null;
      if (!ourPuuid) {
        return { ourPuuid: null, matches: [] };
      }
      const rawHistory = await safeGet<{
        games?:
          | { games?: RawHistoryEntry[] }
          | RawHistoryEntry[];
      }>(
        `/lol-match-history/v1/products/lol/${encodeURIComponent(ourPuuid)}/matches?begIndex=0&endIndex=${clamped}`, signal,
      );
      const entries: RawHistoryEntry[] = Array.isArray(rawHistory?.games)
        ? rawHistory.games
        : Array.isArray(rawHistory?.games?.games)
          ? rawHistory.games.games
          : [];

      const matches: RecentMatchSummary[] = entries
        .filter((g) => g && g.gameId !== undefined && g.gameId !== null)
        .map((g) => {
          const durationSec = typeof g.gameDuration === 'number' ? g.gameDuration : 0;
          const durationMs = durationSec > 100_000 ? durationSec : durationSec * 1000;
          const identities = g.participantIdentities ?? [];
          const identityIds = new Set(identities.filter((row) => row.player?.puuid === ourPuuid)
            .map((row) => row.participantId).filter((id) => id !== undefined && Number.isInteger(id) && id > 0));
          const identityConflict = identityIds.size > 1 || identities.some((row) =>
            row.participantId !== undefined && identityIds.has(row.participantId) &&
            typeof row.player?.puuid === 'string' && row.player.puuid.length > 0 && row.player.puuid !== ourPuuid) ||
            (identityIds.size === 1 && g.participants?.some((row) => row.puuid && row.participantId !== undefined &&
              (row.puuid === ourPuuid) !== identityIds.has(row.participantId)));
          const matched = identityConflict ? [] : g.participants?.filter((row) => row.puuid === ourPuuid ||
            (!row.puuid && row.participantId !== undefined && identityIds.has(row.participantId)));
          const win = matched?.length === 1 ? matched[0]?.stats?.win ?? matched[0]?.win : undefined;
          const won = typeof win === 'boolean' ? win : null;
          return {
            gameId: String(g.gameId),
            gameCreationMs: typeof g.gameCreation === 'number' ? g.gameCreation : 0,
            durationMs,
            gameMode: typeof g.gameMode === 'string' ? g.gameMode : 'UNKNOWN',
            mapId: typeof g.mapId === 'number' ? g.mapId : 0,
            queueId: typeof g.queueId === 'number' ? g.queueId : 0,
            won,
          };
        })
        .sort((a, b) => b.gameCreationMs - a.gameCreationMs)
        .slice(0, clamped);

      return { ourPuuid, matches };
    },

    async handleGameflowPhase(phase: GameflowPhase): Promise<CollectResult | null> {
      const previous = gameflowPhase;
      gameflowPhase = phase;
      if (phase !== previous) phaseSequence++;
      if (isInGame()) {
        restricted.abort();
        return null;
      }
      if (restricted.signal.aborted) restricted = new AbortController();
      const signal = restricted.signal;
      if (phase === 'Lobby' || (['Matchmaking', 'ReadyCheck', 'ChampSelect'].includes(phase) && phase !== previous)) {
        if (phase === 'Lobby' && previous !== 'Lobby') {
          cachedPremade = [];
          rosterSize = 0;
          premadeCapturedAt = undefined;
        }
        try {
          await collector.captureLobbyPremade();
        } catch {
          if (!signal.aborted && phase === 'Lobby' && gameflowPhase === 'Lobby' && previous !== 'Lobby') {
            cachedPremade = [];
          }
        }
        return null;
      }
      if (phase === 'None') {
        cachedPremade = [];
        rosterSize = 0;
        premadeCapturedAt = undefined;
      }
      if (phase !== 'EndOfGame' || previous === 'EndOfGame') return null;

      const batch = captureBatch('live-lobby', true);
      const endSequence = phaseSequence;
      let gameId: string | null = null;
      let ourPuuid: string | undefined;
      let eog: RawEogBlock | undefined;

      try {
        const current = await safeGet<{ puuid?: string }>('/lol-summoner/v1/current-summoner', signal);
        if (typeof current?.puuid === 'string') ourPuuid = current.puuid;
      } catch {
        // 可继续从 cachedPremade 推断我方阵营
      }

      // The phase event can arrive before the end screen has a game ID.
      for (let attempt = 0; attempt < 3 && !gameId; attempt++) {
        if (signal.aborted || (attempt && phaseSequence !== endSequence)) return null;
        try {
          if (attempt && retryDelayMs > 0) await whileAllowed(signal, () => wait(retryDelayMs));
          if (attempt && phaseSequence !== endSequence) return null;
          eog = await safeGet<RawEogBlock>('/lol-end-of-game/v1/eog-stats-block', signal);
          const id = String(eog?.gameId ?? '').trim();
          if (id && id !== '0' && (id !== lastCollectedGameId || attempt === 2)) gameId = id;
        } catch {
          if (signal.aborted) return null;
        }
      }

      if (signal.aborted) return null;
      if (!gameId) {
        return { status: 'error', reason: 'eog_game_id_missing' };
      }
      if (gameId === lastCollectedGameId) {
        return { status: 'ignored', reason: 'duplicate_game_id' };
      }

      pendingResult = batch.cachedIds.length === 5 && batch.capturedAt !== undefined
        ? { gameId, cachedIds: batch.cachedIds, capturedAt: batch.capturedAt } : undefined;
      const result = await collectMatchInternal(gameId, { ourPuuid }, { ...batch, eog });
      if (result.status !== 'error' && pendingResult?.gameId === gameId) pendingResult = undefined;
      if (result.status === 'collected' || result.status === 'manual_review' ||
          result.eligibility?.reason === 'not_five_stack') {
        lastCollectedGameId = gameId;
      }
      return result;
    },
  };

  return collector;
}
