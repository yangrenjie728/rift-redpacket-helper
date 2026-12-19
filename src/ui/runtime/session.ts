/**
 * T06 · 桌面端真实模块接线层（纯 TypeScript，浏览器安全）。
 * 串起 T02 过滤、T03 评分与脱节判定、T04 账单状态机与总账单、T05/T05C KOOK 卡片与剪贴板保底。
 */
import { distinguishPlayer, playerDisplayName } from '../../shared';
import type {
  AppConfig,
  ArbitrationDecision,
  MatchPlayerRef,
  MatchSnapshot,
  NightLedger,
  PlayAdjustment,
  ScoredMatch,
  Role,
  VerdictCard,
} from '../../shared';
import { isDemonstrationSnapshot, validateFiveStackMatch, type MatchEligibility } from '../../lcu';
import { scoreMatch } from '../../scoring';
import type { ProtectionEdits } from '../../scoring/protection';
import type { QuestEdits } from '../../scoring/laning';
import { completeLineup, type RoleConfirmation } from './role-review';
import {
  ARBITRATION_TIMEOUT_MS,
  evaluateMatch,
  resolveArbitration,
  summarizeNightLedger,
  type BillingDraft,
} from '../../billing';
import {
  createNotifier,
  createOpeningClaimSession,
  createVotingSession,
  nightLedgerToPlainText,
  verdictToPlainText,
  type ClipboardAdapter,
  type FetchLike,
  type Notifier,
  type OpeningClaimSession,
  type OpeningSyncResult,
  type VotingSession,
} from '../../notifier';
import {
  createTauriClipboard,
  createTauriKookFetch,
  isTauriRuntime,
} from './tauri-bridge';

export interface ActiveRound {
  index: number;
  endedAtMs?: number;
  snapshot?: MatchSnapshot;
  label: string;
  source: 'snapshot' | 'scenario' | 'replay';
  lockedConfig: AppConfig;
  scored: ScoredMatch;
  draft: BillingDraft;
  card: VerdictCard | null;
  secondsLeft: number;
  deadlineMs: number | null;
  note: string;
  deliveryNote: string;
}

export interface LockedRoundRecord {
  index: number;
  card: VerdictCard;
  scored: ScoredMatch;
  endedAtMs?: number;
  snapshot?: MatchSnapshot;
}

const HISTORY_GRACE_MS = 5 * 60_000;

export interface SupplementSession {
  startedAtMs: number | null;
  latestLockedEndMs: number | null;
  latestLockedEndKnown?: boolean;
  matchIds: ReadonlySet<string>;
  nowMs: number;
}

export function canSupplementLiveMatch(snapshot: MatchSnapshot, session: SupplementSession): boolean {
  const endedAtMs = Date.parse(snapshot.endedAt);
  const matchStartedAtMs = endedAtMs - snapshot.durationMs;
  return snapshot.origin === 'lcu-history' && snapshot.premadeVerified === true &&
    snapshot.endedAtKnown !== false && snapshot.ourTeamKnown === true && snapshot.winningTeamKnown === true &&
    !snapshot.anonymized && !isDemonstrationSnapshot(snapshot) &&
    !snapshot.players.some((p) => /^anon(?:ymized)?[-_]/i.test(p.playerId)) &&
    session.startedAtMs !== null && snapshot.premadeVerifiedAt !== undefined &&
    snapshot.premadeVerifiedAt >= session.startedAtMs - HISTORY_GRACE_MS &&
    snapshot.premadeVerifiedAt <= session.nowMs && Number.isFinite(endedAtMs) &&
    snapshot.premadeVerifiedAt <= matchStartedAtMs + 60_000 && snapshot.premadeVerifiedAt < endedAtMs &&
    endedAtMs >= session.startedAtMs - HISTORY_GRACE_MS && endedAtMs <= session.nowMs &&
    session.latestLockedEndKnown !== false && (session.latestLockedEndMs === null || endedAtMs >= session.latestLockedEndMs) &&
    !session.matchIds.has(snapshot.matchId) && validateFiveStackMatch(snapshot).eligible;
}

export function asJsonReplay(snapshot: MatchSnapshot): MatchSnapshot {
  return {
    ...snapshot, origin: 'json-import', premadeVerified: false, premadePlayerIds: null,
    premadeVerifiedAt: undefined, panelOnlyTrusted: undefined, localVerifiedCapture: undefined, scoringMode: undefined,
    players: snapshot.players.map((p) => ({ ...p, displayName: playerDisplayName(p.displayName) })),
  };
}

export type SnapshotIntakeResult =
  | { ok: true; draft: BillingDraft; replayDraft?: BillingDraft; scored: ScoredMatch; eligibility: MatchEligibility }
  | { ok: false; eligibility: MatchEligibility };

/**
 * 正式赛后入口：校验五排有效性（T02）→ 五路评分与坐标脱节检测（T03）→ 账单状态机初审（T04）。
 */
export function processMatchSnapshot(params: {
  snapshot: MatchSnapshot;
  config: AppConfig;
  consecutiveLossesBefore: number;
  nowMs?: number;
  mode?: 'live' | 'replay';
  supplementSession?: SupplementSession;
  roleOverrides?: Partial<Record<string, Role>>;
  confirmedRoles?: RoleConfirmation;
  reviews?: ReadonlyMap<string, PlayAdjustment>;
  protection?: ProtectionEdits;
  quests?: QuestEdits;
}): SnapshotIntakeResult {
  const { snapshot, config, consecutiveLossesBefore, nowMs = Date.now() } = params;
  const replay = params.mode === 'replay';
  if (!replay && (Object.keys(params.roleOverrides ?? {}).length > 0 || snapshot.origin === 'json-import' || snapshot.anonymized ||
      (snapshot.origin === 'lcu-history' && (!params.supplementSession ||
        !canSupplementLiveMatch(snapshot, params.supplementSession))))) {
    return { ok: false, eligibility: {
      eligible: false, reason: 'not_five_stack', requiresManualReview: false,
      message: '该快照不符合本晚补录条件，仅可复盘。',
    } };
  }

  const eligibility = validateFiveStackMatch(snapshot);
  const ourPlayers = snapshot.players.filter((p) => p.teamId === snapshot.ourTeamId);
  const unverifiedReplay = replay && eligibility.reason === 'not_five_stack' &&
    ourPlayers.length > 0 && ourPlayers.length <= 5 && ourPlayers.every((p) => p.afk !== true);
  if (!eligibility.eligible && !unverifiedReplay) return { ok: false, eligibility };

  // A replay's overrides are never accepted in live mode, even for the same match ID.
  // Confirm the exact pending capture, both rosters and the existing five-stack checks.
  const confirmed = params.confirmedRoles;
  if (confirmed && (replay || confirmed.snapshot !== snapshot || snapshot.premadeVerified !== true ||
      (snapshot.origin !== 'live-lobby' && snapshot.origin !== 'lcu-history') ||
      isDemonstrationSnapshot(snapshot) || !completeLineup(snapshot, confirmed.roles))) {
    return { ok: false, eligibility: {
      eligible: false, reason: 'not_five_stack', requiresManualReview: true,
      message: '请在本局复核页核对双方分路，每队五个位置各选一人。',
    } };
  }

  const scored = scoreMatch(snapshot, {
    version: replay ? config.scoringVersion ?? 'v2' : 'v2',
    billingConfig: config,
    consecutiveLossesBefore: replay ? 0 : consecutiveLossesBefore,
    roleCalibration: config.roleCalibration,
    roleWeights: config.roleWeights,
    highlightImmunity: config.features.highlightImmunity,
    requireCompleteEvidence: !replay,
    allowStructuralPanelFallback: replay || (snapshot.origin === 'live-lobby' && snapshot.panelOnlyTrusted === true && snapshot.premadeVerified === true),
    roleOverrides: replay ? params.roleOverrides : confirmed?.roles,
    reviews: params.reviews,
    protection: params.protection,
    quests: params.quests,
  });

  if (confirmed) scored.roleNotice = '房主已确认双方分路';

  const draft = evaluateMatch({
    matchId: snapshot.matchId,
    won: snapshot.winningTeamId === snapshot.ourTeamId,
    scored,
    config,
    consecutiveLossesBefore: params.mode === 'replay' ? 0 : consecutiveLossesBefore,
    nowMs,
  });

  if (replay) {
    const preview = resolveArbitration(draft, { kind: 'useDefault' }, { nowMs });
    return {
      ok: true, scored, eligibility, replayDraft: { ...draft, previewOnly: true },
      draft: { ...draft, previewOnly: true, lockedCard: { ...preview, title: `复盘预览 · ${preview.title}` },
        request: null, deadlineMs: null, nextConsecutiveLosses: consecutiveLossesBefore },
    };
  }
  return { ok: true, draft, scored, eligibility };
}

/** 构造浏览器/Tauri 通用剪贴板适配器。 */
export function createBrowserClipboard(): ClipboardAdapter | undefined {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return undefined;
  return {
    available: true,
    async copy(text: string): Promise<boolean> {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** 构造浏览器/Tauri 通用 fetch 适配器。 */
export function createBrowserFetch(): FetchLike {
  return async (url, init) => {
    const res = await fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: init.redirect,
      signal: init.signal,
    });
    return {
      ok: res.ok,
      status: res.status,
      headers: { get: (name: string) => res.headers.get(name) },
      json: () => res.json(),
    };
  };
}

/** 自动按运行环境选择网络通道：Tauri 桌面端走 Rust 原生 HTTP 代理，纯浏览器走 fetch。 */
export function createRuntimeFetch(): FetchLike {
  return isTauriRuntime() ? createTauriKookFetch() : createBrowserFetch();
}

/** 自动按运行环境选择剪贴板通道：Tauri 桌面端走 Rust 原生 clip.exe/pbcopy，纯浏览器走 navigator.clipboard。 */
export function createRuntimeClipboard(): ClipboardAdapter | undefined {
  return isTauriRuntime() ? createTauriClipboard() : createBrowserClipboard();
}

export function createRuntimeNotifier(
  config: AppConfig,
  deps?: { fetch?: FetchLike; clipboard?: ClipboardAdapter },
): Notifier {
  return createNotifier(config, {
    fetch: deps?.fetch ?? createRuntimeFetch(),
    clipboard: deps?.clipboard ?? createRuntimeClipboard(),
  });
}

export function createSessionNotifiers(sessionId: string, deps?: Parameters<typeof createRuntimeNotifier>[1]) {
  const connections = new Map<string, Notifier>();
  return (config: AppConfig): Notifier => {
    const key = JSON.stringify([sessionId, config.kook?.channelId ?? '']);
    const existing = connections.get(key);
    if (existing) {
      existing.updateConfig?.(config);
      return existing;
    }
    const notifier = createRuntimeNotifier(config, deps);
    connections.set(key, notifier);
    return notifier;
  };
}

export function createRuntimeOpeningSession(params: {
  sessionId: string;
  config: AppConfig;
  players: MatchPlayerRef[];
  fetch?: FetchLike;
}): OpeningClaimSession | null {
  if (!params.config.kook) return null;
  return createOpeningClaimSession(
    {
      sessionId: params.sessionId,
      channelId: params.config.kook.channelId,
      botToken: params.config.kook.botToken,
      amounts: params.config.amounts,
      players: params.players,
      initialBindings: params.config.kook.userIdsByPlayerId,
    },
    { fetch: params.fetch ?? createRuntimeFetch() },
  );
}

export function createSessionOpeningCards(sessionId: string, fetch?: FetchLike) {
  const entries = new Map<string, {
    session: OpeningClaimSession;
    pending?: Promise<OpeningSyncResult>;
    send: () => Promise<OpeningSyncResult>;
  }>();

  return (config: AppConfig, players: MatchPlayerRef[]) => {
    const { kook } = config;
    const playerIds = players.map(({ playerId }) => playerId).sort();
    if (!kook || playerIds.length !== 5 || new Set(playerIds).size !== 5) return null;
    const key = JSON.stringify([sessionId, kook.channelId]);
    const existing = entries.get(key);
    if (existing) {
      if (!existing.pending) {
        existing.session.updateSettings(config.amounts, kook.userIdsByPlayerId, { players, botToken: kook.botToken });
      }
      return existing;
    }
    const session = createRuntimeOpeningSession({ sessionId, config, players, fetch });
    if (!session) return null;
    const entry = {
      session,
      pending: undefined as Promise<OpeningSyncResult> | undefined,
      send(): Promise<OpeningSyncResult> {
        if (entry.pending) return entry.pending;
        const state = session.getState();
        if (state.publish === 'unknown') {
          return Promise.resolve({ status: 'unknown', reason: 'already_unknown_no_repeat', state });
        }
        entry.pending = (state.publish === 'delivered' ? session.syncCard() : session.start())
          .finally(() => { entry.pending = undefined; });
        return entry.pending;
      },
    };
    entries.set(key, entry);
    return entry;
  };
}

export function createRuntimeVotingSession(params: {
  draft: BillingDraft;
  config: AppConfig;
  players: MatchPlayerRef[];
  nowMs: number;
  fetch?: FetchLike;
}): VotingSession | null {
  if (params.draft.previewOnly || !params.config.kook || !params.draft.request || params.draft.lockedCard ||
      params.draft.deadlineMs === null) return null;
  return createVotingSession(
    {
      request: params.draft.request,
      scored: params.draft.scored,
      amounts: params.draft.config.amounts,
      highlightImmunity: params.draft.config.features.highlightImmunity,
      userIdsByPlayerId: params.config.kook.userIdsByPlayerId,
      players: params.players,
      channelId: params.config.kook.channelId,
      nowMs: params.nowMs,
      windowMs: params.draft.deadlineMs - params.nowMs,
      roundId: params.draft.matchId,
      botToken: params.config.kook.botToken,
    },
    { fetch: params.fetch ?? createRuntimeFetch() },
  );
}

export function recordableRound(round: ActiveRound | null): LockedRoundRecord | null {
  return round?.card && round.source === 'snapshot' && !round.draft.previewOnly
    ? { index: round.index, card: round.card, scored: round.scored, endedAtMs: round.endedAtMs, snapshot: round.snapshot } : null;
}

export function hostCanDecide(session: VotingSession | null): boolean {
  return session === null || session.getState().phase === 'fallback';
}

export function isRoundArbitrating(round: ActiveRound | null): boolean {
  return Boolean(round && !round.card && round.draft.request);
}

export function applyRoundSettings(
  round: ActiveRound | null, config: AppConfig, apply: (config: AppConfig) => void,
): boolean {
  if (isRoundArbitrating(round)) return false;
  apply(config);
  return true;
}

export function votingForGateway(
  binding: { session: VotingSession; epoch: number } | null, eventEpoch: number,
): VotingSession | null {
  return binding?.epoch === eventEpoch ? binding.session : null;
}

export function authorizeHostDecision(
  session: VotingSession | null, draft: BillingDraft, decision: ArbitrationDecision, nowMs: number,
): boolean {
  const request = draft.request;
  if (!request || draft.lockedCard || draft.deadlineMs === null || nowMs >= draft.deadlineMs ||
      !hostCanDecide(session)) return false;
  const legal = decision.kind === 'useDefault' || decision.kind === 'unanimousApproval';
  return legal && (session?.submitHostDecision(decision, nowMs).accepted ?? true);
}

export function finalizeActiveRound(
  prev: ActiveRound,
  decision: ArbitrationDecision,
  timedOut: boolean,
  nowMs = Date.now(),
): ActiveRound {
  if (prev.card) return prev;
  const expired = timedOut || (prev.draft.deadlineMs !== null && nowMs >= prev.draft.deadlineMs);
  const card = resolveArbitration(prev.draft, decision, { nowMs, timedOut: expired });
  const note = expired
    ? '5 分钟超时，未获 4/4 全票，按 0 元免单锁定。'
    : prev.draft.request && decision.kind === 'unanimousApproval'
      ? '4/4 全票通过，按通过方案锁定。'
      : '按默认规则锁定（每局最多 1 次表决）。';
  return { ...prev, card, deadlineMs: null, secondsLeft: 0, note };
}

function ledgerIdentities(players: MatchPlayerRef[], userIdsByPlayerId?: Record<string, string>): Record<string, string> {
  return Object.fromEntries(players.flatMap(({ playerId }) => {
    const kookId = userIdsByPlayerId?.[playerId];
    return kookId && /^\d+$/.test(kookId) ? [[playerId, kookId]] : [];
  }));
}

export function updateReceiptForIdentity(
  receipts: Record<string, number | null>, targetId: string, fen: number | null,
  players: MatchPlayerRef[], userIdsByPlayerId?: Record<string, string>,
): Record<string, number | null> {
  const identityByPlayerId = ledgerIdentities(players, userIdsByPlayerId);
  const targetIdentity = identityByPlayerId[targetId] ?? targetId;
  const next = Object.fromEntries(Object.entries(receipts)
    .filter(([id]) => (identityByPlayerId[id] ?? id) !== targetIdentity));
  next[targetId] = fen;
  return next;
}

export function buildSessionNightLedger(params: {
  sessionId: string;
  players: MatchPlayerRef[];
  rounds: LockedRoundRecord[];
  receiptsFenByPlayerId: Record<string, number | null>;
  userIdsByPlayerId?: Record<string, string>;
}): NightLedger {
  const { sessionId, players, rounds, receiptsFenByPlayerId, userIdsByPlayerId } = params;
  // 若配置了有效数字 KOOK ID，同一 KOOK 用户下的大号/小号自动归并，否则按原 playerId 汇总
  const identityByPlayerId = ledgerIdentities(players, userIdsByPlayerId);
  // For namesakes, keep the first position seen this evening even if they swap lanes later.
  const firstSeen = new Map<string, MatchPlayerRef>();
  for (const round of rounds) for (const p of round.scored.scores) {
    if (!firstSeen.has(p.playerId)) firstSeen.set(p.playerId, p);
  }
  const byIdentity = new Map<string, MatchPlayerRef>();
  for (const player of players) {
    const key = identityByPlayerId[player.playerId] ?? player.playerId;
    if (!byIdentity.has(key)) byIdentity.set(key, firstSeen.get(player.playerId) ?? player);
  }
  const roster = Array.from(byIdentity.values());
  const displayNameByIdentity = Object.fromEntries(Array.from(byIdentity,
    ([key, player]) => [key, distinguishPlayer(player, roster)]));
  return summarizeNightLedger({
    sessionId,
    players,
    cards: rounds.map((r) => r.card),
    receiptsFenByPlayerId,
    identityByPlayerId,
    displayNameByIdentity,
  });
}

export { ARBITRATION_TIMEOUT_MS, verdictToPlainText, nightLedgerToPlainText };
