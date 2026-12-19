import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { reconcileReceipts } from '../billing/ledger';
import { wechatReport } from '../notifier/wechat';
import { scoringExample } from './mock/example';
import { evaluateMatch, resolveArbitration } from '../billing';
import { createReadOnlyCollector, type GameflowPhase, type ReadOnlyMatchCollector, type RecentMatchSummary } from '../lcu';
import type { OpeningClaimSession, VotingSession, VotingState } from '../notifier';
import type { AppConfig, MatchPlayerRef, MatchSnapshot, NightAmounts, Role, ArbitrationDecision, PlayAdjustment } from '../shared';
import { PlayReview } from './components/PlayReview';
import { LaneReview } from './components/LaneReview';
import type { QuestEdits } from '../scoring/laning';
import { ProtectionReview } from './components/ProtectionReview';
import { RolePicker } from './components/RolePicker';
import { resolveMatchRoles, type RoleAssignments } from '../scoring/roles';
import { completeLineup, rolesChanged, type RoleConfirmation } from './runtime/role-review';
import type { ProtectionEdits } from '../scoring/protection';
import { AmountBar, NightSettings, loadPreferences, savePreferences, type KookPreferences } from './components/NightSettings';
import { NightBill } from './components/NightBill';
import { ArbitrationCard, formatArbitrationClock, ScoreBoard, SimulationControls, VerdictSummary } from './components/RoundView';
import { DropArea, RoundActions, ScenarioNav } from './components/MatchControls';
import { History, historyEntries, HistoryRows } from './components/History';
import {
  clearLocalHistory, historyEnabled, historyKey, readLocalHistory, rememberLocalMatch, setHistoryEnabled,
} from './runtime/local-history';
import { buildScoredMatch, effectiveScenario, findScenario } from './mock/adapter';
import { mergeReplayFiles, readReplayFiles, type ReplayEntry } from './runtime/match-files';
import {
  ARBITRATION_TIMEOUT_MS, applyRoundSettings, asJsonReplay, authorizeHostDecision, buildSessionNightLedger, canSupplementLiveMatch,
  createRuntimeClipboard, createRuntimeVotingSession, createSessionNotifiers, createSessionOpeningCards, finalizeActiveRound,
  hostCanDecide, isRoundArbitrating, nightLedgerToPlainText, processMatchSnapshot, recordableRound, verdictToPlainText,
  updateReceiptForIdentity, votingForGateway, type ActiveRound, type LockedRoundRecord,
} from './runtime/session';
import {
  createTauriLcuClient, discoverNativeLcu, isTauriRuntime, startNativeKookGateway, startNativeLcuWatcher,
  type NativeKookGatewayHandle, type NativeLcuWatcherHandle,
} from './runtime/tauri-bridge';

const NAV = [
  { id: 'desk', label: '当前对局' }, { id: 'history', label: '往局复盘' },
  { id: 'ledger', label: '今晚账单' }, { id: 'settings', label: '规则与连接' },
] as const;
type Tab = (typeof NAV)[number]['id'] | 'home';
type Selection = { kind: 'current' } | { kind: 'locked'; index: number } | { kind: 'replay'; id: string }
  | { kind: 'scenario'; id: string; from: 'home' | 'settings' };
const EXAMPLE = scoringExample();
type Reviews = ReadonlyMap<string, PlayAdjustment>;
interface LiveReview {
  snapshot: MatchSnapshot;
  config: AppConfig;
  label: string;
  consecutiveLossesBefore: number;
  reviews: Reviews;
  roleDraft?: RoleAssignments;
  confirmedRoles?: RoleConfirmation;
  protection?: ProtectionEdits;
  quests?: QuestEdits;
}
function updateReviews(previous: Reviews | undefined, playerId: string, value: PlayAdjustment | null): Reviews {
  const next = new Map(previous);
  if (value) next.set(playerId, value);
  else next.delete(playerId);
  return next;
}
const CURRENT: Selection = { kind: 'current' };
const DEFAULT_DECISION: ArbitrationDecision = { kind: 'useDefault' };
const IN_GAME = ['InProgress', 'GameStart', 'Reconnect'];
const phaseIsPreMatch = (phase: string) => ['Lobby', 'Matchmaking', 'ReadyCheck', 'ChampSelect'].includes(phase);

export function App() {
  const nativeMode = isTauriRuntime();
  const [preferences] = useState(loadPreferences);
  const [reviewFirst, setReviewFirst] = useState(preferences.reviewFirst);
  const [review, setReview] = useState<LiveReview | null>(null);
  const [waitingForReview, setWaitingForReview] = useState(false);
  const [editingProtection, setEditingProtection] = useState(false);
  const [editingQuest, setEditingQuest] = useState(false);
  const [trialQuests, setTrialQuests] = useState(new Map<MatchSnapshot, QuestEdits>());
  const [trialProtection, setTrialProtection] = useState(new Map<MatchSnapshot, ProtectionEdits>());
  const reviewingId = useRef<string | null>(null);
  const [trialReviews, setTrialReviews] = useState(new Map<MatchSnapshot, Reviews>());
  const [judgePlayer, setJudgePlayer] = useState<{ match: MatchSnapshot; playerId: string }>();
  const [theme, setTheme] = useState(preferences.theme);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const [config, setConfig] = useState<AppConfig>(preferences.config);
  const [kookPrefs, setKookPrefs] = useState(preferences.kook);
  const [token, setToken] = useState('');
  const [tab, setTab] = useState<Tab>('home');
  const [selection, setSelection] = useState<Selection>(CURRENT);
  const [watchMenu, setWatchMenu] = useState(false);
  const [checkingRoster, setCheckingRoster] = useState(false);
  const rosterCooldown = useRef(0);
  const [roundFocus, setRoundFocus] = useState(0);
  const main = useRef<HTMLElement>(null);
  const restoreScenario = useRef<string | null>(null);
  const lastFocusedRound = useRef(0);
  const [editAmounts, setEditAmounts] = useState(false);
  const [saveLocal, setSaveLocal] = useState(() => nativeMode && historyEnabled());
  const [cacheMessage, setCacheMessage] = useState('');
  const [replays, setReplays] = useState<ReplayEntry[]>(() => nativeMode ? readLocalHistory() : []);
  const replayRef = useRef<ReplayEntry[]>(replays);
  const [backlog, setBacklog] = useState<MatchSnapshot[]>([]);
  const modifiedReplays = useRef(new Set<string>());
  const [overrides, setOverrides] = useState<Record<string, Partial<Record<string, Role>>>>({});
  const [simulation, setSimulation] = useState<{ key: string; decision: ArbitrationDecision } | null>(null);
  const [importStatus, setImportStatus] = useState<{ message: string; details: string[] } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const [sessionId, setSessionId] = useState(() => 'night-' + Date.now());
  const notifierFor = useMemo(() => createSessionNotifiers(sessionId), [sessionId]);
  const notifier = useMemo(() => notifierFor(config), [notifierFor, config]);
  const openingCardFor = useMemo(() => createSessionOpeningCards(sessionId), [sessionId]);
  const [players, setPlayers] = useState<MatchPlayerRef[]>([]);
  const [lobbyPlayers, setLobbyPlayers] = useState<MatchPlayerRef[]>([]);
  const [round, setRound] = useState<ActiveRound | null>(null);
  const [rounds, setRounds] = useState<LockedRoundRecord[]>([]);
  const [deliveryNotes, setDeliveryNotes] = useState<Record<number, string>>({});
  const [consecutiveLosses, setConsecutiveLosses] = useState(0);
  const [receipts, setReceipts] = useState<Record<string, number | null>>({});
  const [openingStatus, setOpeningStatus] = useState('');
  const [intakeError, setIntakeError] = useState('');
  const [votingState, setVotingState] = useState<VotingState | null>(null);
  const [watching, setWatching] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [clientPhase, setClientPhase] = useState<GameflowPhase | null>(null);
  const [clientStatus, setClientStatus] = useState('');
  const [recentMatches, setRecentMatches] = useState<RecentMatchSummary[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const roundCounter = useRef(1);
  const currentRoundRef = useRef<ActiveRound | null>(null);
  currentRoundRef.current = round;
  const launchedIds = useRef(new Set<string>());
  const sessionStartedAt = useRef<number | null>(null);
  const latestLockedEnd = useRef<number | null>(null);
  const latestLockedEndKnown = useRef(true);
  const nightEpoch = useRef(0);
  const gatewayStatus = useRef<{ token?: string; state: 'connecting' | 'connected' | 'unavailable' }>({ state: 'unavailable' });
  const gatewayEpoch = useRef(0);
  const gatewayWork = useRef(Promise.resolve());
  const voteBinding = useRef<{ session: VotingSession; epoch: number } | null>(null);
  const deliveredRoundRef = useRef(new Set<number>());
  const openingSessionRef = useRef<OpeningClaimSession | null>(null);
  const votingSessionRef = useRef<VotingSession | null>(null);
  const votingRoundIndexRef = useRef<number | null>(null);
  const lcuWatcherRef = useRef<NativeLcuWatcherHandle | null>(null);
  const lcuCollectorRef = useRef<ReadOnlyMatchCollector | null>(null);
  const watcherEpoch = useRef(0);
  const phaseRef = useRef<GameflowPhase | null>(null);
  const connection = useRef<Promise<ReadOnlyMatchCollector | null> | null>(null);
  const historyPuuid = useRef<string | null>(null);
  const intakeLive = useRef<(snapshot: MatchSnapshot, label: string) => void>(() => {});
  const lobbyRefresh = useRef<number | undefined>(undefined);

  const syncVoting = (session: VotingSession) => {
    if (votingSessionRef.current === session) setVotingState(session.getState());
  };
  const startVote = (session: VotingSession) => {
    void session.start().finally(() => syncVoting(session));
    syncVoting(session);
  };

  useEffect(() => {
    if (tab !== 'desk' || roundFocus === lastFocusedRound.current) return;
    const frame = window.requestAnimationFrame(() => {
      const title = main.current?.querySelector<HTMLElement>('h1[tabindex="-1"]');
      if (title) {
        title.focus({ preventScroll: true });
        lastFocusedRound.current = roundFocus;
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [tab, roundFocus]);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setSystemDark(media.matches);
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  useEffect(() => savePreferences(theme, config, kookPrefs, reviewFirst), [theme, config, kookPrefs, reviewFirst]);
  useEffect(() => {
    if (!nativeMode) return;
    let current = true;
    void discoverNativeLcu().then((probe) => {
      if (current && watcherEpoch.current === 0) setClientStatus(probe.status === 'ready' ? '已找到英雄联盟客户端' :
        probe.status === 'permission_denied' ? '请以管理员身份打开助手' : '打开英雄联盟客户端后即可连接');
    }).catch(() => {});
    return () => {
      current = false;
      watcherEpoch.current++;
      void lcuWatcherRef.current?.stop();
      void lcuCollectorRef.current?.handleGameflowPhase('InProgress');
      window.clearTimeout(lobbyRefresh.current);
      window.clearTimeout(rosterCooldown.current);
    };
  }, [nativeMode]);

  // Tauri 桌面端自动接入 KOOK 官方 WebSocket 网关，实时驱动 T05C 开盘认领与 T05B 5 分钟频道投票。
  useEffect(() => {
    const token = config.kook?.botToken;
    const epoch = ++gatewayEpoch.current;
    let cancelled = false;
    let handle: NativeKookGatewayHandle | null = null;
    const isCurrent = () => !cancelled && gatewayEpoch.current === epoch;
    gatewayStatus.current = { token, state: nativeMode && token ? 'connecting' : 'unavailable' };


    const onConnection = (connected: boolean) => {
      if (!isCurrent()) return;

      gatewayStatus.current = { token, state: connected ? 'connected' : 'unavailable' };
      const session = votingForGateway(voteBinding.current, epoch);
      if (session) {
        if (connected && session.getState().phase === 'idle') startVote(session);
        if (!connected) {
          session.noteDisconnected();
          syncVoting(session);
        }
      }
    };

    gatewayWork.current = gatewayWork.current.then(async () => {
      if (!isCurrent() || !nativeMode || !token) return;
      try {
        handle = await startNativeKookGateway({
          botToken: token,
          onStatus: (status) => onConnection(status.connected),
          onButtonClick: (evt) => {
            if (!isCurrent()) return;
            // 1. 尝试交由 T05C 开盘认领会话处理并原地更新开盘卡
            const openSession = openingSessionRef.current;
            if (openSession) {
              const res = openSession.handleEvent(evt);
              if (res.accepted) {
                const persisted = openSession.getPersistentBindings();
                setConfig((prev) =>
                  prev.kook
                    ? { ...prev, kook: { ...prev.kook, userIdsByPlayerId: persisted } }
                    : prev,
                );
                setKookPrefs((previous) => ({ ...previous, bindings: persisted }));
                setOpeningStatus('开盘卡已更新，队友绑定已记住。');
                void openSession.syncCard();
                return;
              }
            }
            // 2. 尝试交由 T05B 5 分钟投票会话处理，锁定后立即结算并原地更新投票卡
            const voteSession = votingForGateway(voteBinding.current, epoch);
            if (voteSession) {
              const receivedAt = Date.now();
              const res = voteSession.handleEvent(evt, receivedAt);
              if (res.accepted || res.state.phase === 'locked') syncVoting(voteSession);
              if (res.state.phase === 'locked' && res.state.decision) {
                const lockedDecision = res.state.decision;
                setRound((prev) =>
                  prev && prev.draft.matchId === res.state.roundId && !prev.card
                    ? finalizeActiveRound(prev, lockedDecision, res.state.lockedReason === 'timeout', receivedAt)
                    : prev,
                );
              }
            }
          },
        });
      } catch {
        onConnection(false);
      }
    });

    return () => {
      cancelled = true;
      // The native stop command is shared. Wait for this instance before starting its replacement.
      gatewayWork.current = gatewayWork.current.then(() => handle?.stop()).catch(() => {});
    };
  }, [nativeMode, config.kook?.botToken]);

  // 5 分钟倒计时：同步驱动 UI 倒计时与 T05B VotingSession.tick，超时按 T04 铁律自动锁定。
  useEffect(() => {
    if (!round || round.card || round.deadlineMs === null) return;
    const deadlineMs = round.deadlineMs;
    const pendingMatchId = round.draft.matchId;
    const tick = () => {
      const now = Date.now();
      const vote = votingSessionRef.current;
      const state = vote?.tick(now);
      if (vote && state?.phase === 'locked') syncVoting(vote);
      const left = Math.max(0, Math.ceil((deadlineMs - now) / 1000));
      setRound((prev) => {
        if (!prev || prev.card || prev.draft.matchId !== pendingMatchId || prev.deadlineMs !== deadlineMs) return prev;
        if (state?.roundId === prev.draft.matchId && state.decision && state.lockedReason !== 'timeout') {
          // The channel already validated this decision against the deadline when it arrived.
          return finalizeActiveRound(prev, state.decision, false, Math.min(now, deadlineMs - 1));
        }
        if (left === 0) return finalizeActiveRound(prev, { kind: 'useDefault' }, true, now);
        return prev.secondsLeft === left ? prev : { ...prev, secondsLeft: left };
      });
    };
    const id = window.setInterval(tick, 250);
    return () => window.clearInterval(id);
  }, [round?.deadlineMs, round?.card, round?.draft.matchId]);

  // 卡片一经锁定即刻写入本晚记录、更新连败计数，并走 T05B 原卡更新或 T05 Notifier 推送最终卡。
  useEffect(() => {
    const record = recordableRound(round);
    if (!round || !record) return;
    const { card, index } = record;
    const { draft } = round;
    const epoch = nightEpoch.current;
    const lockedNotifier = notifierFor(round.lockedConfig);
    if (deliveredRoundRef.current.has(index)) return;
    deliveredRoundRef.current.add(index);
    latestLockedEndKnown.current = record.endedAtMs !== undefined;
    if (record.endedAtMs !== undefined) {
      latestLockedEnd.current = Math.max(latestLockedEnd.current ?? -Infinity, record.endedAtMs);
    }
    setRounds((prev) => [...prev, record]);

    setConsecutiveLosses(draft.nextConsecutiveLosses);

    const activeVoting =
      votingRoundIndexRef.current === index ? votingSessionRef.current : null;

    const reportDelivery = (message: string) => {
      if (nightEpoch.current !== epoch) return;
      setDeliveryNotes((prev) => ({ ...prev, [index]: message }));
    };

    const deliver = async () => {
      if (activeVoting) {
        const settleRes = await activeVoting.settle(card);
        if (settleRes.status === 'updated' || settleRes.status === 'already_updated') {
          const clip = createRuntimeClipboard();
          if (round.lockedConfig.copyToClipboard && clip?.available) {
            await clip.copy(wechatReport(card, { round: index }));
          }
          reportDelivery('已在 KOOK 原投票卡更新最终判决。');
          return;
        }
        if (settleRes.status === 'skipped_create_unknown') {
          reportDelivery('投票卡送达状态未知，可复制本地判决。');
          return;
        }
        // 仅明确未发布（send_final_via_notifier）时才降级调用 T05 发送最终卡
        if (settleRes.status !== 'send_final_via_notifier') {
          reportDelivery('KOOK 投票卡更新未确认，可复制战报发群。');
          return;
        }
      }

      const res = await lockedNotifier.notifyVerdict(card, {
        copyToClipboard: round.lockedConfig.copyToClipboard, wechatRound: index, userIdsByPlayerId: round.lockedConfig.kook?.userIdsByPlayerId,
      });
      const text =
        res.send.status === 'delivered'
          ? '已发送到 KOOK。'
          : res.send.status === 'disabled'
            ? res.clipboard.status === 'copied'
              ? '已复制微信战报，粘贴到群里即可。'
              : res.clipboard.status === 'skipped' ? '' : '未能自动复制，请打开战报预览手动复制。'
            : 'KOOK 发送未确认，可复制战报发群。';
      reportDelivery(text);
    };

    void deliver().catch(() => reportDelivery('交付失败，可手动复制最终判决。'));
  }, [round?.card, round?.index]);

  const launchRoundFromDraft = (params: {
    label: string;
    endedAtMs?: number;
    snapshot: MatchSnapshot;
    participants: MatchPlayerRef[];
    lockedConfig: AppConfig;
    scored: ActiveRound['scored'];
    draft: ActiveRound['draft'];
  }) => {
    const index = roundCounter.current++;
    launchedIds.current.add(params.draft.matchId);
    const needsArbitration = params.draft.lockedCard === null && params.draft.request !== null;
    const base: ActiveRound = {
      index,
      label: params.label,
      endedAtMs: params.endedAtMs,
      source: 'snapshot',
      snapshot: params.snapshot,
      lockedConfig: params.lockedConfig,
      scored: params.scored,
      draft: params.draft,
      card: params.draft.lockedCard,
      secondsLeft: needsArbitration ? Math.ceil(ARBITRATION_TIMEOUT_MS / 1000) : 0,
      deadlineMs: params.draft.deadlineMs,
      note: '',
      deliveryNote: '',
    };

    votingSessionRef.current = null;
    voteBinding.current = null;
    votingRoundIndexRef.current = null;
    setVotingState(null);
    if (needsArbitration && params.lockedConfig.kook) {
      const voteSession = createRuntimeVotingSession({
        draft: params.draft,
        config: params.lockedConfig,
        players: params.participants,
        nowMs: Date.now(),
      });
      if (voteSession) {
        votingSessionRef.current = voteSession;
        votingRoundIndexRef.current = index;
        const gateway = gatewayStatus.current;
        const currentToken = gateway.token === params.lockedConfig.kook?.botToken;
        voteBinding.current = { session: voteSession, epoch: gatewayEpoch.current + (currentToken ? 0 : 1) };
        if (!nativeMode || (currentToken && gateway.state === 'unavailable')) voteSession.noteDisconnected();
        else if (currentToken && gateway.state === 'connected') startVote(voteSession);
        syncVoting(voteSession);
      }
    }

    currentRoundRef.current = base;
    setRound(base);
    selectRound(CURRENT);
  };

  const supplementContext = () => {
    const current = currentRoundRef.current;
    const currentLockedEnd = current?.source === 'snapshot' && current.card ? current.endedAtMs : undefined;
    const latest = Math.max(latestLockedEnd.current ?? -Infinity, currentLockedEnd ?? -Infinity);
    return {
      startedAtMs: sessionStartedAt.current,
      latestLockedEndMs: Number.isFinite(latest) ? latest : null,
      latestLockedEndKnown: current?.source === 'snapshot' && current.card
        ? currentLockedEnd !== undefined : latestLockedEndKnown.current,
      nowMs: Date.now(),
      matchIds: launchedIds.current,
    };
  };

  const decide = (decision: ArbitrationDecision) => {
    const now = Date.now();
    const activeVoting = votingSessionRef.current;
    const current = currentRoundRef.current;
    if (!current || current.card || !authorizeHostDecision(activeVoting, current.draft, decision, now)) return;
    if (activeVoting) syncVoting(activeVoting);
    setRound((prev) => {
      if (!prev || prev.card || prev.draft.matchId !== current.draft.matchId) return prev;
      return finalizeActiveRound(prev, decision, false, now);
    });
  };

  const [armed, setArmed] = useState(false);
  const armTonight = () => {
    sessionStartedAt.current ??= Date.now();
    setArmed(true);
  };

  function acceptLive(snapshot: MatchSnapshot, label: string, confirmed?: LiveReview) {
    const current = currentRoundRef.current;
    if (!sessionStartedAt.current || isRoundArbitrating(current) || IN_GAME.includes(phaseRef.current ?? '')) return;
    if (launchedIds.current.has(snapshot.matchId)) return;
    if (confirmed && (confirmed.roleDraft || confirmed.snapshot !== snapshot ||
        waitingForReview || editingProtection || editingQuest)) return;
    if (reviewingId.current !== (confirmed?.snapshot.matchId ?? null)) {
      if (reviewingId.current !== snapshot.matchId) setIntakeError('请先确认上一局评分，再从最近战绩核对本局。');
      return;
    }
    const session = confirmed ?? {
      snapshot, config, label, reviews: new Map<string, PlayAdjustment>(),
      consecutiveLossesBefore: current?.draft.nextConsecutiveLosses ?? consecutiveLosses,
    };
    const result = processMatchSnapshot({
      ...session, mode: 'live',
      supplementSession: snapshot.origin === 'lcu-history' ? supplementContext() : undefined,
    });
    if (!result.ok) {
      setIntakeError(result.eligibility.message);
      return;
    }
    setIntakeError('');
    const checkRoles = result.scored.billingEligibility?.roleConflict || result.scored.roleNotice;
    if (!confirmed && nativeMode && (reviewFirst || checkRoles)) {
      reviewingId.current = snapshot.matchId;
      setReview(checkRoles ? { ...session, roleDraft: resolveMatchRoles(snapshot).roles } : session);
      selectRound(CURRENT);
      return;
    }
    reviewingId.current = null;
    setReview(null);
    const participants = snapshot.players.filter((p) => p.teamId === snapshot.ourTeamId);
    if (!phaseIsPreMatch(phaseRef.current ?? '')) setPlayers(participants);
    launchRoundFromDraft({
      label, snapshot, participants, lockedConfig: session.config, scored: result.scored, draft: result.draft,
      endedAtMs: snapshot.endedAtKnown === false ? undefined : Date.parse(snapshot.endedAt),
    });
  }
  function keepLocal(snapshot: MatchSnapshot) {
    if (nativeMode && historyEnabled() && !rememberLocalMatch(snapshot)) {
      setCacheMessage('本局未能写入本机缓存。退出前可手动导出脱敏战绩。');
    }
  }
  // A second result can arrive while the host is still reviewing the first.
  // Consume in order so a missing confirmation cannot lose a match or reset a streak.
  intakeLive.current = (snapshot, label) => {
    if (sessionStartedAt.current === null || launchedIds.current.has(snapshot.matchId) ||
        reviewingId.current === snapshot.matchId || backlog.some(s => s.matchId === snapshot.matchId)) return;
    keepLocal(snapshot);
    if (!snapshot.premadeVerified) {
      if (snapshot.ourTeamKnown === true && processMatchSnapshot({
        snapshot, config, mode: 'replay', consecutiveLossesBefore: 0,
      }).ok) {
        addHistoryEntry(snapshot, '未核验五排 · 仅复盘', !reviewingId.current && !isRoundArbitrating(currentRoundRef.current));
        setIntakeError('赛前未能核实五排。本局已保留在「往局复盘」，不计入账单。');
      } else setIntakeError('未能核对本局队伍或战绩，请在赛后刷新客户端战绩。');
      return;
    }
    if (backlog.length || reviewingId.current || isRoundArbitrating(currentRoundRef.current)) {
      setBacklog(previous => previous.some(s => s.matchId === snapshot.matchId) ? previous : [...previous, snapshot]);
      return;
    }
    acceptLive(snapshot, label);
  };
  useEffect(() => {
    const next = backlog[0];
    if (!next || review || isRoundArbitrating(round) || IN_GAME.includes(clientPhase ?? '')) return;
    setBacklog(previous => previous.filter(s => s !== next));
    acceptLive(next, '排队复核');
  }, [backlog, review, round, clientPhase]);

  function connectClient(): Promise<ReadOnlyMatchCollector | null> {
    if (connection.current) return connection.current;
    if (lcuCollectorRef.current && lcuWatcherRef.current && phaseRef.current !== null) {
      return Promise.resolve(lcuCollectorRef.current);
    }
    const epoch = ++watcherEpoch.current;
    const isCurrent = () => watcherEpoch.current === epoch;
    setConnecting(true);
    setClientStatus('正在连接大厅…');
    phaseRef.current = null;
    let ready: () => void = () => {};
    const firstPhase = new Promise<void>((resolve) => { ready = resolve; });
    let timeout: number | undefined;
    const onPhase = (phase: GameflowPhase) => {
      const collector = lcuCollectorRef.current;
      if (!isCurrent() || !collector) return;
      phaseRef.current = phase;
      setClientPhase(phase);
      ready();
      const result = collector.handleGameflowPhase(phase);
      if (phaseIsPreMatch(phase)) setLobbyPlayers(collector.getCachedPremade());
      else if (phase === 'None') setLobbyPlayers([]);
      void result.then((collected) => {
        if (!isCurrent()) return;
        if (phaseRef.current === phase) {
          if (phaseIsPreMatch(phase)) setLobbyPlayers(collector.getCachedPremade());
          else if (phase === 'None') setLobbyPlayers([]);
        }
        if (collected?.snapshot && (collected.status === 'collected' || collected.unverifiedPreview)) {
          intakeLive.current(collected.snapshot, '实时结算');
        }
        if (collected?.status === 'error') setIntakeError('赛后数据未就绪，请在「往局复盘」刷新客户端最近战绩。');
        if (collected?.status === 'manual_review' && collected.eligibility) setIntakeError(collected.eligibility.message);
      }).catch(() => {
        if (isCurrent() && !collector.isInGame()) setIntakeError('读取对局未完成，请在最近战绩中查看。');
      });
    };

    const work = (async () => {
      try {
        if (lcuWatcherRef.current) await lcuWatcherRef.current.stop();
        const handle = await startNativeLcuWatcher({
          onCredentials: (credentials) => {
            if (isCurrent()) lcuCollectorRef.current = createReadOnlyCollector({
              lcu: createTauriLcuClient(credentials), nativeLive: true,
            });
          },
          onPhase,
          onLobbyChanged: () => {
            if (!isCurrent() || phaseRef.current !== 'Lobby') return;
            window.clearTimeout(lobbyRefresh.current);
            lobbyRefresh.current = window.setTimeout(() => {
              if (phaseRef.current === 'Lobby') onPhase('Lobby');
            }, 160);
          },
          onStatus: (status) => {
            if (!isCurrent()) return;
            if (!status.connected) {
              void lcuCollectorRef.current?.handleGameflowPhase('InProgress');
              lcuCollectorRef.current = null;
              phaseRef.current = null;
              setClientPhase(null);
              setLobbyPlayers([]);
              setClientStatus(status.hint || '大厅尚未连接，请打开客户端后重试');
              ready();
            }
            setWatching(status.connected);
          },
        });
        if (!isCurrent()) { await handle.stop(); return null; }
        lcuWatcherRef.current = handle;
        if (!handle.status.connected || !lcuCollectorRef.current) {
          setWatching(false);
          if (!handle.status.connected) setClientStatus(handle.status.hint || '客户端尚未连接，请重试。');
          return null;
        }
        setWatching(true);
        timeout = window.setTimeout(ready, 5_500);
        await firstPhase;
        if (!isCurrent()) return null;
        if (phaseRef.current === null) {
          setClientStatus('已连上客户端，暂未读到所处阶段。请重试连接。');
          return null;
        }
        return lcuCollectorRef.current;
      } catch {
        if (isCurrent()) setClientStatus('连接大厅失败，请重试');
        return null;
      } finally {
        window.clearTimeout(timeout);
        if (isCurrent()) { connection.current = null; setConnecting(false); }
      }
    })();
    connection.current = work;
    return work;
  }

  async function startTonight() {
    setIntakeError('');
    armTonight();
    if (!watching || phaseRef.current === null) await connectClient();
  }
  async function checkDraftRoster() {
    const collector = lcuCollectorRef.current;
    if (!collector || checkingRoster || phaseRef.current !== 'ChampSelect') return;
    setCheckingRoster(true);
    setIntakeError('');
    try {
      const list = await collector.captureLobbyPremade();
      if (collector === lcuCollectorRef.current && phaseRef.current === 'ChampSelect') setLobbyPlayers(list);
    } catch {
      if (collector === lcuCollectorRef.current && phaseRef.current === 'ChampSelect') {
        setIntakeError('未能读到组队名单。赛后仍会尝试保留复盘。');
      }
    } finally {
      rosterCooldown.current = window.setTimeout(() => setCheckingRoster(false), 2000);
    }
  }
  async function toggleWatcher() {
    setWatchMenu(false);
    if (!watching) { await startTonight(); return; }
    const handle = lcuWatcherRef.current;
    watcherEpoch.current++;
    void lcuCollectorRef.current?.handleGameflowPhase('InProgress');
    lcuWatcherRef.current = null;
    lcuCollectorRef.current = null;
    phaseRef.current = null;
    setClientPhase(null);
    setWatching(false);
    setConnecting(false);
    setClientStatus('已暂停监听');
    connection.current = null;
    setLobbyPlayers([]);
    await handle?.stop();
  }

  function selectRound(next: Selection) {
    setSelection(next);
    setSimulation(null);
    setIntakeError('');
    setTab('desk');
    window.scrollTo({ top: 0, behavior: 'instant' });
    setWatchMenu(false);
    setRoundFocus((previous) => previous + 1);
  }
  function openTab(next: Tab) {
    setTab(next);
    setWatchMenu(false);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
  const example = tab === 'desk' && selection.kind === 'scenario' ? selection : null;
  function leaveExample() {
    if (!example) return;
    restoreScenario.current = example.id;
    setSelection(CURRENT);
    setSimulation(null);
    openTab(example.from);
  }
  useLayoutEffect(() => {
    const id = restoreScenario.current;
    if (!id) return;
    restoreScenario.current = null;
    const entry = main.current?.querySelector<HTMLButtonElement>(`button[data-scenario="${id}"]`);
    if (!entry) return;
    entry.focus({ preventScroll: true });
    (entry.closest('details') ?? entry).scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }, [tab]);
  function addHistoryEntry(snapshot: MatchSnapshot, label = '客户端战绩', open = true) {
    replayRef.current = replayRef.current.filter(e => !e.local || e.snapshot.matchId !== historyKey(snapshot));
    const existing = replayRef.current.find((entry) => entry.snapshot.matchId === snapshot.matchId);
    if (!existing) {
      replayRef.current = [...replayRef.current, { snapshot, label }]
        .sort((a, b) => Date.parse(a.snapshot.endedAt) - Date.parse(b.snapshot.endedAt));
      setReplays(replayRef.current);
    } else if (existing.snapshot.origin === 'json-import') {
      replayRef.current = replayRef.current.map((entry) => entry === existing ? { ...entry, snapshot } : entry);
      setReplays(replayRef.current);
    }
    if (open) selectRound({ kind: 'replay', id: snapshot.matchId });
  }

  async function loadRecentHistory() {
    if (IN_GAME.includes(phaseRef.current ?? '') || historyLoading) return;
    setHistoryLoading(true);
    setIntakeError('');
    try {
      const collector = await connectClient();
      if (!collector) { setIntakeError(lcuWatcherRef.current?.status.connected ? '等待客户端更新大厅状态后再读战绩。' : '大厅尚未连接。'); return; }
      const recent = await collector.listRecentMatches(10);
      historyPuuid.current = recent.ourPuuid;
      setRecentMatches(recent.matches);
      if (!recent.matches.length) setIntakeError('最近未找到战绩。');
    } catch {
      setIntakeError(lcuCollectorRef.current?.isInGame() ? '这局打完后就能读取往局。' : '读取最近战绩失败，请重试。');
    } finally { setHistoryLoading(false); }
  }

  async function collectHistory(gameId: string) {
    const locked = rounds.find((record) => record.card.matchId === gameId);
    if (locked) { selectRound({ kind: 'locked', index: locked.index }); return; }
    const cached = replayRef.current.find((entry) => entry.snapshot.matchId === gameId);
    if (cached?.snapshot.origin === 'lcu-history') { selectRound({ kind: 'replay', id: gameId }); return; }
    if (IN_GAME.includes(phaseRef.current ?? '') || historyLoading) return;
    setHistoryLoading(true);
    setIntakeError('');
    try {
      const collector = await connectClient();
      if (!collector) { setIntakeError(lcuWatcherRef.current?.status.connected ? '等待客户端更新大厅状态后再读战绩。' : '大厅尚未连接。'); return; }
      const result = await collector.collectHistoricalMatch(gameId, { ourPuuid: historyPuuid.current ?? undefined });
      if (result.snapshot && (result.status === 'collected' || result.eligibility?.reason === 'not_five_stack')) {
        if (processMatchSnapshot({ snapshot: result.snapshot, mode: 'replay', config, consecutiveLossesBefore: 0 }).ok) {
          keepLocal(result.snapshot);
          addHistoryEntry(result.snapshot);
        } else setIntakeError('该场不符合复盘条件。');
      } else setIntakeError(result.eligibility?.message ?? '暂时无法读取这场战绩，请重试。');
    } catch {
      setIntakeError(lcuCollectorRef.current?.isInGame() ? '这局打完后就能读取往局。' : '读取这场战绩失败，请重试。');
    } finally { setHistoryLoading(false); }
  }

  async function importFiles(files: File[]) {
    if (!files.length) return;
    const incoming = await readReplayFiles(files);
    const result = mergeReplayFiles(replayRef.current, incoming, (snapshot) =>
      processMatchSnapshot({ snapshot, config, mode: 'replay', consecutiveLossesBefore: 0 }).ok);
    replayRef.current = result.entries;
    setReplays(result.entries);
    const { imported, duplicate, broken, unsupported } = result.counts;
    setImportStatus({ message: '成功 ' + imported + ' 份 · 重复 ' + duplicate + ' 份 · 损坏 ' + broken + ' 份' +
      (unsupported ? ' · 无法试算 ' + unsupported + ' 份' : ''), details: result.details });
    if (result.latestId) selectRound({ kind: 'replay', id: result.latestId });
  }

  function resetTonight() {
    if (reviewingId.current !== null || isRoundArbitrating(currentRoundRef.current) || backlog.length) return;
    nightEpoch.current++;
    setSessionId('night-' + Date.now());
    setRound(null);
    if (!phaseIsPreMatch(phaseRef.current ?? '')) setPlayers([]);
    currentRoundRef.current = null;
    roundCounter.current = 1;
    sessionStartedAt.current = Date.now();
    setArmed(true);
    latestLockedEnd.current = null;
    latestLockedEndKnown.current = true;
    launchedIds.current.clear();
    deliveredRoundRef.current.clear();
    votingSessionRef.current = null;
    votingRoundIndexRef.current = null;
    voteBinding.current = null;
    openingSessionRef.current = null;
    setVotingState(null);
    setRounds([]);
    if (nativeMode) {
      const existing = replayRef.current.filter(e => !e.local);
      const keys = new Set(existing.map(e => historyKey(e.snapshot)));
      replayRef.current = [...existing, ...readLocalHistory().filter(e => !keys.has(e.snapshot.matchId))];
      setReplays(replayRef.current);
    }
    setDeliveryNotes({});
    setConsecutiveLosses(0);
    setReceipts({});
    setOpeningStatus('');
    selectRound(CURRENT);
  }

  function applySettings(next: AppConfig) {
    if (reviewingId.current !== null) return false;
    return applyRoundSettings(currentRoundRef.current, next, setConfig);
  }
  function applyAmounts(amounts: NightAmounts) {
    if (applySettings({ ...config, amounts })) setEditAmounts(false);
  }
  function updateKook(prefs: KookPreferences, nextToken: string) {
    const next = prefs.enabled && prefs.channelId && nextToken ? {
      channelId: prefs.channelId, botToken: nextToken, userIdsByPlayerId: prefs.bindings,
    } : undefined;
    if (!applySettings({ ...config, kook: next })) return;
    setKookPrefs(prefs);
    setToken(nextToken);
    if (next && next.channelId === config.kook?.channelId) {
      openingSessionRef.current?.updateSettings(config.amounts, prefs.bindings, { botToken: next.botToken });
    } else {
      openingSessionRef.current = null;
      setOpeningStatus('');
    }
  }
  async function sendOpeningCard() {
    if (isRoundArbitrating(currentRoundRef.current) || lobbyPlayers.length !== 5) return;
    const entry = openingCardFor(config, lobbyPlayers);
    if (!entry) return;
    const { session } = entry;
    openingSessionRef.current = session;
    setOpeningStatus('正在发送认领卡…');
    try {
      const result = await entry.send();
      if (openingSessionRef.current !== session) return;
      if (result.status === 'delivered') setOpeningStatus('认领卡已发到 KOOK。');
      else if (result.status === 'updated') setOpeningStatus('已更新原开盘卡。');
      else if (result.state.publish === 'unknown') setOpeningStatus('首张开盘卡送达状态待确认，请查看 KOOK 频道。');
      else if (result.state.publish === 'delivered') setOpeningStatus('原开盘卡更新未确认，请查看 KOOK 频道。');
      else setOpeningStatus('认领卡未送达，请检查频道和机器人权限。');
    } catch {
      if (openingSessionRef.current === session) setOpeningStatus('认领卡操作未完成，请查看 KOOK 频道。');
    }
  }

  const arbitrating = isRoundArbitrating(round);
  const pending = arbitrating || review !== null || backlog.length > 0;
  const currentPending = arbitrating && selection.kind === 'current';
  const activeReview = selection.kind === 'current' ? review : null;
  const reviewResult = useMemo(() => activeReview && processMatchSnapshot({
    ...activeReview, mode: 'live', nowMs: 0,
    supplementSession: activeReview.snapshot.origin === 'lcu-history' ? supplementContext() : undefined,
  }), [activeReview]);
  const selectedRecord = selection.kind === 'locked' ? rounds.find((r) => r.index === selection.index) : undefined;
  const replay = selection.kind === 'replay' ? replays.find((entry) => entry.snapshot.matchId === selection.id) : undefined;
  const roleOverrides = replay ? overrides[replay.snapshot.matchId] : activeReview?.confirmedRoles?.roles;
  const hasOverrides = replay && modifiedReplays.current.has(replay.snapshot.matchId);
  // History navigation needs only match metadata. Re-score the visible trial,
  // never all cached timelines on startup or when one player is edited.
  const previewResult = useMemo(() => replay && processMatchSnapshot({
    snapshot: replay.snapshot, config: { ...config, scoringVersion: 'v2' }, mode: 'replay', consecutiveLossesBefore: 0, nowMs: 0,
    roleOverrides,
    reviews: trialReviews.get(replay.snapshot),
    protection: trialProtection.get(replay.snapshot),
    quests: trialQuests.get(replay.snapshot),
  }), [replay, config, roleOverrides, trialReviews, trialProtection, trialQuests]);
  const oldPreview = useMemo(() => replay && config.scoringVersion === 'v1' ? processMatchSnapshot({
    snapshot: replay.snapshot, config, mode: 'replay', consecutiveLossesBefore: 0,
  }) : undefined, [replay, config]);
  const isExample = selection.kind === 'scenario' && selection.id === 'panel-example';
  const exampleResult = useMemo(() => isExample ? processMatchSnapshot({
    snapshot: EXAMPLE, mode: 'replay', config: { ...config, scoringVersion: 'v2' }, consecutiveLossesBefore: 0, nowMs: 0,
    reviews: trialReviews.get(EXAMPLE),
    protection: trialProtection.get(EXAMPLE),
    quests: trialQuests.get(EXAMPLE),
  }) : null, [isExample, config, trialReviews, trialProtection, trialQuests]);
  const scenario = !isExample && selection.kind === 'scenario' ? effectiveScenario(findScenario(selection.id), config.features) : null;
  const scenarioDraft = scenario && evaluateMatch({
    matchId: 'example-' + scenario.id, config, scored: buildScoredMatch(scenario, config.features),
    won: scenario.won, consecutiveLossesBefore: scenario.id === 'fuse' ? 2 : 0, nowMs: 0,
  });
  const previewDraft = scenarioDraft || (exampleResult?.ok && exampleResult.replayDraft) || (previewResult && previewResult.ok ? previewResult.replayDraft : undefined);
  const previewKey = previewDraft?.matchId ?? '';
  const decision = simulation?.key === previewKey ? simulation.decision : DEFAULT_DECISION;
  const card = activeReview ? null : previewDraft ? resolveArbitration(previewDraft, decision, { nowMs: 0 }) :
    selectedRecord?.card ?? (selection.kind === 'current' ? round?.card : null);
  const scored = reviewResult ? (reviewResult.ok ? reviewResult.scored : undefined)
    : previewDraft?.scored ?? selectedRecord?.scored ?? (selection.kind === 'current' ? round?.scored : undefined);
  const snapshot = activeReview?.snapshot ?? (isExample ? EXAMPLE : replay?.snapshot ?? selectedRecord?.snapshot ?? (selection.kind === 'current' ? round?.snapshot : undefined));
  const protection = activeReview ? activeReview.protection : snapshot ? trialProtection.get(snapshot) : undefined;
  const quests = activeReview ? activeReview.quests : snapshot ? trialQuests.get(snapshot) : undefined;
  const hasTrial = replay && (trialReviews.get(replay.snapshot)?.size || protection?.size || quests?.size);
  function changeQuests(playerId: string, quests: QuestEdits) {
    if (!snapshot || IN_GAME.includes(phaseRef.current ?? '') || waitingForReview) return;
    if (activeReview) {
      setReview(previous => previous?.snapshot === snapshot ? {
        ...previous, quests, reviews: updateReviews(previous.reviews, playerId, null),
      } : previous);
    } else if (replay || isExample) {
      setTrialQuests(previous => new Map(previous).set(snapshot, quests));
      setTrialReviews(previous => new Map(previous).set(snapshot, updateReviews(previous.get(snapshot), playerId, null)));
      setSimulation(null);
    }
  }
  function changeProtection(next: ProtectionEdits) {
    if (!snapshot) return;
    if (activeReview) {
      setReview(previous => previous?.snapshot === snapshot ? { ...previous, protection: next } : previous);
    } else if (replay || isExample) {
      setTrialProtection(previous => new Map(previous).set(snapshot, next));
      setSimulation(null);
    }
  }
  function changeReview(playerId: string, value: PlayAdjustment | null) {
    if (!snapshot) return;
    if (activeReview) {
      setReview(previous => previous?.snapshot === snapshot
        ? { ...previous, reviews: updateReviews(previous.reviews, playerId, value) } : previous);
    } else if (replay || isExample) {
      setTrialReviews(previous => new Map(previous).set(snapshot, updateReviews(previous.get(snapshot), playerId, value)));
      setSimulation(null);
    }
  }
  const previewMode = scenario || isExample ? 'scenario' : replay ? 'replay' : undefined;
  const canSupplement = !pending && !hasOverrides && replay && !IN_GAME.includes(clientPhase ?? '') &&
    canSupplementLiveMatch(replay.snapshot, supplementContext());
  const roundNumber = previewMode ? undefined : activeReview ? roundCounter.current : selectedRecord?.index ?? round?.index;
  const viewedId = previewMode ? previewMode + '-' + previewKey : 'official-' + roundNumber;
  const groupText = card ? wechatReport(card, { mode: previewMode, round: roundNumber }) : '';
  const plainText = card ? verdictToPlainText(card, { mode: previewMode }) : '';
  const officialPlayers = Array.from(new Map(rounds.flatMap((r) => r.scored.scores).map((p) => [p.playerId, p])).values());
  const ledger = buildSessionNightLedger({
    sessionId, players: officialPlayers, rounds, receiptsFenByPlayerId: receipts, userIdsByPlayerId: kookPrefs.bindings,
  });
  const inGame = clientPhase !== null && IN_GAME.includes(clientPhase);
  const roleConflict = scored?.billingEligibility?.roleConflict;
  function jumpTo(target: 'play-review' | 'review-status' | 'quest-panel' | 'scores') {
    window.requestAnimationFrame(() => {
      const section = main.current?.querySelector<HTMLElement>('.round-view:not([hidden]) .' + target);
      if (!section) return;
      section.tabIndex = -1;
      section.focus({ preventScroll: true });
      section.scrollIntoView({ block: 'start' });
    });
  }
  const reviewPlayer = nativeMode && snapshot && !inGame && !roleConflict && !waitingForReview && !editingQuest &&
    (activeReview || replay || isExample) ? (playerId: string) => {
      setJudgePlayer({ match: snapshot, playerId });
      jumpTo('play-review');
    } : undefined;
  function editRoles(roleDraft?: RoleAssignments) {
    if (!activeReview || IN_GAME.includes(phaseRef.current ?? '') || waitingForReview) return;
    setReview(previous => previous === activeReview ? { ...previous, roleDraft } : previous);
  }
  function applyRoles() {
    if (!activeReview?.roleDraft || IN_GAME.includes(phaseRef.current ?? '') || waitingForReview) return;
    const { snapshot, roleDraft, confirmedRoles } = activeReview;
    if (!completeLineup(snapshot, roleDraft)) return;
    const changed = rolesChanged(snapshot, confirmedRoles, roleDraft);
    setReview(previous => previous === activeReview ? {
      ...previous, confirmedRoles: { snapshot, roles: roleDraft }, roleDraft: undefined,
      reviews: changed ? new Map() : previous.reviews,
      quests: changed ? undefined : previous.quests,
    } : previous);
  }
  const inDraft = clientPhase === 'ChampSelect';
  const rosterReady = lobbyPlayers.length === 5;
  const lastPhase = useRef(clientPhase);
  useEffect(() => {
    const changed = lastPhase.current !== clientPhase;
    lastPhase.current = clientPhase;
    if (changed && (inDraft || inGame) && tab === 'desk' && selection.kind === 'current' &&
        round?.card && !review) openTab('home');
  }, [clientPhase, inDraft, inGame, tab, selection, round, review]);
  const lobbyState = !watching || !clientPhase ? clientStatus
    : !armed ? '仅连接客户端。点击「开始今晚开黑」开启自动记录。'
    : inGame ? rosterReady ? '五排已核实，结束后自动算分' : '赛前未核实五排，赛后可查看战绩'
    : phaseIsPreMatch(clientPhase) ? (inDraft ? '选人中' : '组队中') + (rosterReady ? ' · 已核实 5 人，赛后自动算分'
      : inDraft ? ' · 暂未核实完整五排，赛后仍可复盘' : ' · 已看到 ' + lobbyPlayers.length + '/5 人，等待队友进房')
    : '监听中 · 组队或选人时自动核实五排';
  const history = useMemo(() => historyEntries(rounds, replays), [rounds, replays]);
  const last = history[0];
  const viewingHistory = tab === 'desk' && !!(selectedRecord || replay);
  const activeTab = viewingHistory ? 'history' : example?.from === 'settings' ? 'settings' : tab === 'home' ? 'desk' : tab;
  const showingHome = tab === 'home' || (tab === 'desk' && !card && !currentPending && !activeReview);
  function openCurrent() {
    if (inGame || (!round && !review)) openTab('home');
    else selectRound(CURRENT);
  }
  function clearHistory() {
    if (!clearLocalHistory()) { setCacheMessage('没有清除成功，请重试。'); return; }
    if (replay?.local) setSelection(CURRENT);
    replayRef.current = replayRef.current.filter(e => !e.local);
    setReplays(replayRef.current);
    setCacheMessage('本机脱敏缓存已清除，当前会话记录和账单保留。');
  }
  const dark = theme === 'dark' || (theme === 'system' && systemDark);

  async function shareLedger() {
    if (reviewingId.current !== null) return '请先确认本局评分。';
    if (isRoundArbitrating(currentRoundRef.current)) return '本局尚未锁定，请等仲裁结束。';
    if (reconcileReceipts(ledger).blocked) return '请先核对已填的到账金额。';
    if (!config.kook) {
      const copied = await createRuntimeClipboard()?.copy(nightLedgerToPlainText(ledger));
      return copied ? '已复制收队总账单。' : '剪贴板暂不可用，请展开下方战报手动复制。';
    }
    const delivered = await notifier.notifyNightLedger(ledger, { copyToClipboard: config.copyToClipboard });
    if (delivered.send.status === 'delivered') return '收队总账单已发送到 KOOK。';
    if (delivered.send.status === 'already-delivered') {
      const copied = delivered.clipboard.status === 'copied' || await createRuntimeClipboard()?.copy(nightLedgerToPlainText(ledger));
      return copied ? 'KOOK 已有收队总账单，当前账单已复制。' : 'KOOK 已有收队总账单。';
    }
    if (delivered.clipboard.status === 'copied') return 'KOOK 发送未确认，已复制收队总账单。';
    return 'KOOK 发送未确认，请检查连接。';
  }

  return <div className="app" data-theme={theme}
    onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
    onDrop={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}>
    <header className="topbar">
      <div className="topbar-inner">
        <button className="brand" onClick={() => openTab('home')} aria-label="今晚有吗，返回首页" title="返回首页，保持当前监听">
          <span className="brand-mark" aria-hidden="true" /><strong>今晚有吗</strong>
        </button>
        <nav className="segments" aria-label="主导航" style={{ '--tab': NAV.findIndex((item) => item.id === activeTab) } as CSSProperties}>
          {NAV.map((item) => <button key={item.id} aria-current={activeTab === item.id ? 'page' : undefined}
            onClick={() => item.id === 'desk' ? openCurrent() :
              item.id === 'settings' && example?.from === 'settings' ? leaveExample() : openTab(item.id)}>{item.label}
            {item.id === 'history' && history.length > 0 && <span className="nav-count">{history.length}</span>}
            {item.id === 'ledger' && rounds.length > 0 && <span className="nav-count">{rounds.length}</span>}</button>)}
        </nav>
        <div className="top-actions">
          {nativeMode && <button className="btn small quiet connect" disabled={connecting}
            aria-expanded={watchMenu} onClick={() => {
              if (!watching || !clientPhase) void startTonight();
              else {
                if (!watchMenu) window.scrollTo({ top: 0, behavior: 'instant' });
                setWatchMenu(!watchMenu);
              }
            }}>
            {watching && <i className="online-dot" aria-hidden="true" />}<span>{connecting ? '连接中' : !watching ? '连接客户端'
              : !clientPhase ? '重试连接' : !armed ? '仅查看' : inGame ? '对局中' : inDraft ? '选人中' : '监听中'}</span>
          </button>}
          <button className="btn quiet icon theme-button" aria-label={dark ? '切换浅色' : '切换深色'}
            title={dark ? '切换浅色' : '切换深色'} onClick={() => setTheme(dark ? 'light' : 'dark')}>
            {dark ? '☀' : '☾'}
          </button>
          {theme !== 'system' && <button className="btn quiet icon system-button" title="主题跟随系统" aria-label="主题跟随系统"
            onClick={() => setTheme('system')}>◐</button>}
        </div>
      </div>
    </header>

    <input className="file-input" aria-label="导入战绩文件" ref={fileInput} type="file" accept=".json,application/json" multiple
      onChange={(event) => { void importFiles(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />

    <main ref={main} className="main" id="main-content">
      {watchMenu && watching && <section className="banner blue spread">
        <span>{lobbyState}</span>
        <div className="actions">
          {!armed && <button className="btn small primary" onClick={() => { armTonight(); setWatchMenu(false); }}>开启自动记录</button>}
          {!inGame && <button className="btn small secondary" onClick={() => void toggleWatcher()}>暂停监听</button>}
          <button className="btn small quiet" onClick={() => setWatchMenu(false)}>收起</button>
        </div>
      </section>}
      {inGame && !showingHome && <div className="banner blue spread"><span>对局进行中 · 仅查看本机记录</span>
        <button className="btn small quiet" onClick={() => openTab('home')}>返回首页</button></div>}
      {backlog.length > 0 && <div className="banner blue">已收录后续 {backlog.length} 局，上一局结算后按顺序复核。</div>}
      {review && (tab !== 'desk' || !activeReview) && <div className="banner amber spread">
        <span>上局待确认，尚未结算</span><button className="btn small quiet" onClick={() => selectRound(CURRENT)}>返回复核</button>
      </div>}
      {arbitrating && round && (tab !== 'desk' || !currentPending) && <div className="banner amber spread">
        <span>第 {round.index} 局仲裁中 · 剩余 <time>{formatArbitrationClock(round.secondsLeft)}</time></span><button className="btn small quiet" onClick={() => selectRound(CURRENT)}>返回仲裁</button>
      </div>}
      {importStatus && <div className="banner import-report">
        <details><summary><span role="status">{importStatus.message}</span></summary><ul>{importStatus.details.map((item, i) => <li key={i}>{item}</li>)}</ul></details>
        <button className="btn icon quiet" aria-label="关闭导入反馈" onClick={() => setImportStatus(null)}>×</button>
      </div>}
      {intakeError && <div className="banner amber" role="status">{intakeError}</div>}
      {cacheMessage && <div className="banner blue spread"><span role="status">{cacheMessage}</span>
        <button className="btn small quiet" onClick={() => setCacheMessage('')}>知道了</button></div>}
      {showingHome && <>
        <DropArea className={'card welcome' + (armed || last ? ' compact' : '')} onFiles={(files) => void importFiles(files)}>
          <div className="hero-mark brand-mark" aria-hidden="true" />
          <h1 tabIndex={-1}>{inGame ? '对局进行中' : inDraft ? '正在选择英雄' : '今晚有吗'}</h1>
          <p>{armed && watching ? lobbyState : '组队、匹配或选人时均可连接，赛后核对评分'}</p>
          <AmountBar amounts={config.amounts} disabled={pending} editing={editAmounts && !pending} onApply={applyAmounts}
            onToggle={() => setEditAmounts(!editAmounts)} />
          {nativeMode ? <>
            <label className="toggle-row">赛后先复核，再结算（可选 AI 判分）
              <input role="switch" type="checkbox" disabled={pending} checked={reviewFirst} onChange={event => setReviewFirst(event.target.checked)} />
            </label>
            {!watching || !armed || !clientPhase ? <button className="btn primary launch" disabled={connecting}
              onClick={() => void startTonight()}>{connecting ? '正在连接客户端…' : armed ? '重试连接' : '开始今晚开黑（自动算分）'}</button> : null}
            {(!armed || !watching) && lobbyState && <p className="connection-note" role="status">{lobbyState}</p>}
            {inDraft && !rosterReady && <button className="btn secondary" disabled={connecting || checkingRoster}
              onClick={() => void checkDraftRoster()}>{checkingRoster ? '正在核对…' : '重新核对五排'}</button>}
            <div className="actions centered">
              {last && <button className="btn primary" onClick={() => selectRound(last.target)}>看上一局</button>}
              <button className="btn secondary" onClick={() => { openTab('history'); if (!inGame && !last) void loadRecentHistory(); }}>查看最近战绩</button>
              <button className="btn quiet" onClick={() => fileInput.current?.click()}>导入战绩文件</button>
              <button className="btn quiet" data-scenario="panel-example"
                onClick={() => selectRound({ kind: 'scenario', id: 'panel-example', from: 'home' })}>看个示例局</button>
            </div>
          </> : <div className="actions centered">
            <button className="btn primary launch" onClick={() => fileInput.current?.click()}>导入战绩文件试算</button>
            <button className="btn secondary" data-scenario="panel-example"
              onClick={() => selectRound({ kind: 'scenario', id: 'panel-example', from: 'home' })}>看个示例局</button>
          </div>}
          <small className="drop-hint">也可以拖入一份或多份战绩文件</small>
        </DropArea>
        {last && <section className="card history-home">
          <div className="spread"><h2>最近对局</h2><button className="btn small quiet" onClick={() => openTab('history')}>全部往局 ›</button></div>
          <HistoryRows entries={history.slice(0, 3)} onPick={selectRound} />
        </section>}
      </>}
      {(card || currentPending || activeReview) && <div className="round-view" hidden={tab !== 'desk'}>
          {example && <ScenarioNav from={example.from} label={scenario?.label ?? '评分示例'} onBack={leaveExample} />}
          {viewingHistory && <div className="spread history-heading">
            <button className="btn small quiet" onClick={() => openTab('history')}>‹ 全部往局</button>
            <strong>{selectedRecord ? '第 ' + selectedRecord.index + ' 局 · 已锁单' : replay?.label}</strong>
          </div>}
          {!currentPending && <AmountBar amounts={config.amounts} editing={editAmounts && !pending} disabled={pending}
            onToggle={() => setEditAmounts(!editAmounts)} onApply={applyAmounts} />}
          <div className={'round-stack' + (activeReview ? ' live-review' : previewMode ? ' trial-view' : '')} key={viewedId}>
            {previewMode === 'replay' && <div className="banner blue spread preview-banner">
              <span>离线试算 · 不计入今晚账单，不用发包</span>
              <button className="btn quiet small" onClick={openCurrent}>返回当前对局</button>
              {canSupplement && replay && !!hasTrial &&
                <span>撤销全部试算调整后可补录。正式复核需单独确认。</span>}
              {canSupplement && replay && !hasTrial && <button className="btn small secondary" onClick={() => {
                if (canSupplementLiveMatch(replay.snapshot, supplementContext()) && !isRoundArbitrating(currentRoundRef.current)) {
                  acceptLive(replay.snapshot, '本晚补录');
                  selectRound(CURRENT);
                }
              }}>补录计入今晚</button>}
            </div>}
            <div className="round-verdict">
            {activeReview && <section className="card review-status">
              <h2>第 {roundNumber} 局 · 赛后复核</h2>
              <p>本局尚未记账。确认评分后才会进入仲裁或锁单。</p>
              {!activeReview.roleDraft && !roleConflict && <div className="review-links">
                <button type="button" onClick={() => jumpTo('scores')}>五人评分</button>
                {snapshot?.players.every(p => p.participantIdKnown !== false && p.participantId > 0) && scored?.resultKnown !== false &&
                  <button type="button" onClick={() => jumpTo('quest-panel')}>分线任务</button>}
                {!inGame && <button type="button" onClick={() => jumpTo('play-review')}>AI 判分与录像</button>}
              </div>}
              {inGame && <p className="banner amber">正在对局，结束后可继续复核。</p>}
              {activeReview.roleDraft ? <p className="banner blue" role="status">
                请先核对双方位置。确认分路只会重新算分，之后仍可补录或请 AI 判分。
              </p> : roleConflict ? <p className="banner amber" role="status">
                分路还没确认，无法结算评分。请点「确认分路」补齐双方位置。
              </p> : scored?.roleNotice && <p className="banner blue" role="status">{scored.roleNotice}</p>}
              {!activeReview.roleDraft && !roleConflict && scored?.billingEligibility?.eligible === false &&
                <p className="banner amber">按当前证据将免单 · {scored.billingEligibility.reasons.join('、')}</p>}
              {waitingForReview && <p className="fine-print">请先在下方处理 AI 建议，再确认评分。</p>}
              {editingProtection && <p className="fine-print">请先确认补录或关闭保护数据面板。</p>}
              {editingQuest && <p className="fine-print">请先确认双方任务时间或取消修改。</p>}
              <button className="btn primary" disabled={!reviewResult?.ok || inGame || !!activeReview.roleDraft || waitingForReview || editingProtection || editingQuest}
                onClick={() => acceptLive(activeReview.snapshot, activeReview.label, activeReview)}>
                {activeReview.roleDraft ? '等待确认分路' : roleConflict ? '分路无法核实，按 0 元免单'
                  : activeReview.confirmedRoles || activeReview.reviews.size || protection?.size || quests?.size ? '确认评分，进入结算' : '按自动分结算'}</button>
              {reviewResult && !reviewResult.ok && <p role="alert">{reviewResult.eligibility.message}</p>}
            </section>}
            {snapshot && scored && !activeReview?.roleDraft && (activeReview || replay || isExample) &&
              <LaneReview key={JSON.stringify(['quests', snapshot.origin, snapshot.matchId, roleOverrides])}
                snapshot={snapshot} scored={scored} overrides={roleOverrides} edits={quests} disabled={inGame || waitingForReview}
                onChange={changeQuests} onReview={reviewPlayer} onHold={activeReview ? setEditingQuest : undefined} />}
            {snapshot && scored && (activeReview || replay || isExample) &&
              <ProtectionReview key={JSON.stringify(['protection', snapshot.origin, snapshot.matchId, inGame])}
                snapshot={snapshot} desktop={nativeMode} disabled={inGame} overrides={roleOverrides}
                rolesPending={!!activeReview?.roleDraft || roleConflict}
                value={protection} onChange={changeProtection} onHold={activeReview ? setEditingProtection : undefined} />}
            {nativeMode && snapshot && scored && !roleConflict && (activeReview || replay || isExample) &&
              <div hidden={!!activeReview?.roleDraft}>
              <PlayReview snapshot={snapshot} scored={scored} onChange={changeReview} disabled={inGame}
                active={tab === 'desk' && !activeReview?.roleDraft}
                selected={judgePlayer?.match === snapshot ? judgePlayer.playerId : undefined}
                onSelect={playerId => setJudgePlayer({ match: snapshot, playerId })}
                onHold={activeReview ? setWaitingForReview : undefined}
                key={JSON.stringify([snapshot.origin, snapshot.matchId, roleOverrides, [...(protection ?? [])], [...(quests ?? [])]])} />
              {activeReview && <button type="button" className="btn small quiet back-review" onClick={() => jumpTo('review-status')}>
                ↑ 返回评分确认</button>}
              </div>}
            {currentPending && round && <ArbitrationCard round={round} vote={votingState} allowHost={hostCanDecide(votingSessionRef.current)} onDecide={decide} />}
            {card && <>
              <VerdictSummary card={card} preview={Boolean(previewMode)}>
                {previewDraft && <SimulationControls draft={previewDraft} decision={decision}
                  onChange={(next) => setSimulation({ key: previewKey, decision: next })} />}
              </VerdictSummary>
              <RoundActions key={card.matchId} text={plainText} wechat={groupText} preview={Boolean(previewMode)}
                snapshot={isExample ? undefined : snapshot} desktop={nativeMode} />
              {nativeMode && !previewMode && snapshot && <div className="actions">
                <button className="btn small secondary" onClick={() => {
                  const entry = replays.find(e => e.snapshot.matchId === snapshot.matchId);
                  if (entry) selectRound({ kind: 'replay', id: entry.snapshot.matchId });
                  else addHistoryEntry(asJsonReplay(snapshot), '原始战绩 · 复盘试算');
                }}>用原始战绩复盘试算</button>
                <span className="fine-print">可核对分线和录像，不改已锁账单。</span>
              </div>}
              {selection.kind === 'current' && round && deliveryNotes[round.index] && <p className="fine-print delivery">{deliveryNotes[round.index]}</p>}
            </>}
            </div>
            {activeReview?.roleDraft ? <RolePicker snapshot={activeReview.snapshot} roles={activeReview.roleDraft}
              disabled={inGame || waitingForReview} notice={activeReview.confirmedRoles ? undefined : scored?.roleNotice}
              clearReviews={!!(activeReview.reviews.size || activeReview.quests?.size) && rolesChanged(activeReview.snapshot, activeReview.confirmedRoles, activeReview.roleDraft)}
              onChange={editRoles} onApply={applyRoles}
              onCancel={activeReview.confirmedRoles || roleConflict || !scored?.roleNotice ? () => editRoles() : undefined} />
              : scored && <ScoreBoard preview={Boolean(previewMode)} scored={scored} snapshot={snapshot} overrides={roleOverrides} card={card ?? undefined}
              rolesDisabled={inGame || waitingForReview || editingQuest} onReview={reviewPlayer}
              onEditRoles={activeReview ? () => editRoles(activeReview.confirmedRoles?.roles ?? resolveMatchRoles(activeReview.snapshot).roles) : undefined}
              context={(previewMode ? '模拟复盘 · 不发包' : '第' + roundNumber + '局' + (currentPending || activeReview ? ' · 待定' : '')) +
                (scored.billingEligibility?.eligible === false ? ' · 仅供参考' : '')}
              previousScores={oldPreview?.ok ? oldPreview.scored.scores : undefined}
              onOverride={replay ? (value) => {
                setSimulation(null);
                setTrialQuests(previous => {
                  const next = new Map(previous);
                  next.delete(replay.snapshot);
                  return next;
                });
                setTrialReviews(previous => {
                  const next = new Map(previous);
                  next.delete(replay.snapshot);
                  return next;
                });
                if (Object.keys(value).length) modifiedReplays.current.add(replay.snapshot.matchId);
                setOverrides((previous) => ({ ...previous, [replay.snapshot.matchId]: value }));
              } : undefined} />}
          </div>
        {history.length > 1 && <nav className="quick-switch" aria-label="快捷切局">
          {history.slice(0, 5).map(({ key, target, ended, title, won, amount }) => {
            const locked = target.kind === 'locked';
            const pressed = locked ? selectedRecord?.index === target.index ||
              (!activeReview && selection.kind === 'current' && round?.index === target.index)
              : replay?.snapshot.matchId === target.id;
            return <button className="btn secondary small" key={key} title={title}
              aria-pressed={pressed} onClick={() => selectRound(target)}>
              {locked ? '第 ' + target.index + ' 局' : '试算 ' + (ended ? new Date(ended).toLocaleTimeString('zh-CN',
                { hour: '2-digit', minute: '2-digit' }) : '')} {won === null ? '待核' : won ? '胜' : '负'}
              {amount !== undefined && ' ¥' + amount}
            </button>;
          })}
          {history.length > 5 && <button className="btn small quiet" onClick={() => openTab('history')}>全部往局 ›</button>}
        </nav>}
      </div>}
      {tab === 'history' && <History entries={history} onPick={selectRound} onImport={() => fileInput.current?.click()}
        onFiles={files => void importFiles(files)} native={nativeMode} inGame={inGame}
        recent={recentMatches.filter(item => !history.some(entry => entry.snapshot?.matchId === item.gameId))}
        busy={historyLoading} onRefresh={() => void loadRecentHistory()} onFetch={id => void collectHistory(id)}
        saving={saveLocal} onSave={enabled => {
          if (setHistoryEnabled(enabled)) setSaveLocal(enabled);
          else setCacheMessage('暂时无法更新本机缓存设置。');
        }} onClear={clearHistory} />}
      {tab === 'ledger' && <NightBill key={sessionId} ledger={ledger} reportText={nightLedgerToPlainText(ledger)} count={rounds.length} connected={Boolean(config.kook)} locked={pending}
        reviewing={!!review} onBack={() => selectRound(CURRENT)} onReceipt={(id, fen) => setReceipts((previous) =>
          updateReceiptForIdentity(previous, id, fen, officialPlayers, kookPrefs.bindings))}
        onShare={shareLedger} onReset={resetTonight} />}
      {/* Keep the expanded exercise list and unsaved form fields during this round trip only. */}
      {(tab === 'settings' || example?.from === 'settings') && <div hidden={tab !== 'settings'}>
        <NightSettings config={config} locked={pending}
        review={nativeMode ? { enabled: reviewFirst, pending: !!review, set: setReviewFirst } : undefined}
        players={lobbyPlayers.length ? lobbyPlayers : players} openingReady={lobbyPlayers.length === 5}
        kook={kookPrefs} token={token}
        onApply={applySettings} onKook={updateKook} onOpening={() => void sendOpeningCard()}
        onScenario={(id) => selectRound({ kind: 'scenario', id, from: 'settings' })}
        openingStatus={openingStatus} />
      </div>}
    </main>

  </div>;
}
