import { BREAKTHROUGH_BELOW } from '../billing/bands';
import { consolationPlan, withBillingImmunity } from '../billing/rules';
import { playerDisplayName } from '../shared';
/**
 * T05B · KOOK 频道按钮投票 + 房主桌面兜底（供 T06 注入 IO）。
 *
 * - 频道优先：一局只发 1 次 message/create 待投票卡；锁定后用同一 msg_id 走
 *   message/update 改成 T05 的最终卡（无按钮），不另发频道结果。
 * - 频道不可用（连接断开 / 无合格映射 / create 明确失败或送达未知）才允许房主代点，
 *   沿用同一局的 5 分钟截止，不开第二轮；切兜底后频道按钮点击一律忽略。
 * - 实时 WebSocket 由 T06 原生接入：handleEvent 只接收已解析的官方事件，
 *   noteDisconnected 只接收掉线通知；本模块不创建连接、不内置定时器、不宣称已实发。
 * - 身份 / 频道 / 原消息 ID / 按钮值 / 截止全部校验，结果只输出短码，
 *   绝不输出 Bot Token、请求或响应原文。
 * - 竞态修复检查点：publishPending 跟踪 create，结果揭晓前不宣称未发布/不补发；
 *   晚到成功只记 msg_id 走原卡 update，晚到 unknown 保留本地，明确被拒才补发；
 *   settle/retryUpdate 等结果稳定；首次合法结算快照锁定并校验 matchId===roundId；
 *   at>=deadline 统一超时。产出 voting.ts/voting.test.ts（A1~A4、B 共 5 项回归）；
 *   检查 npm test 32/32、npm run build 通过；剩余步骤/阻塞：无。
 */
import type {
  AppConfig, ArbitrationDecision, ScoredMatch,
  ArbitrationRequest,
  MatchPlayerRef,
  VerdictCard,
} from '../shared';
import {
  buildVerdictCardMessage,
  buildVotingCardMessage,
  KOOK_CARD_MESSAGE_TYPE,
  KOOK_MESSAGE_CREATE_URL,
  KOOK_MESSAGE_UPDATE_URL,
  type KookCardMessage,
  type KookUserMap,
  type VotingCardButton,
} from './cards';
import type { FetchLike, FetchResponseLike } from './notifier';
import { verdictToPlainText } from './text';

export const VOTING_WINDOW_MS = 300_000;
export const KOOK_BUTTON_CLICK_EVENT_TYPE = 'message_btn_click';
const DEFAULT_TIMEOUT_MS = 8_000;
const NUMERIC_ID = /^\d+$/;

export interface VotingSessionOptions {
  /** T04 给出的共享仲裁请求。 */
  request: ArbitrationRequest;
  scored?: ScoredMatch;
  amounts?: AppConfig['amounts'];
  highlightImmunity?: boolean;
  /** 游戏 playerId → KOOK userId 映射。 */
  userIdsByPlayerId: KookUserMap;
  /** 当局五人。 */
  players: MatchPlayerRef[];
  channelId: string;
  /** 开局当前时间（ms）：截止 = nowMs + windowMs。 */
  nowMs: number;
  /** 唯一完整的一局标识，建议 matchId；会编入每个按钮的 value。 */
  roundId: string;
  /** 只用于 Authorization 头，不进入任何输出。 */
  botToken: string;
  windowMs?: number;
}

export interface VotingSessionDeps {
  fetch: FetchLike;
  timeoutMs?: number;
}

/** 已解析的官方按钮事件：s=0，d.extra.type=message_btn_click，body 四个字段。 */
export interface KookButtonClickBody {
  msg_id?: unknown;
  user_id?: unknown;
  value?: unknown;
  target_id?: unknown;
}
export interface KookButtonClickEvent {
  s?: unknown;
  d?: {
    extra?: ({ type?: unknown; body?: unknown } & KookButtonClickBody) | null;
  } & KookButtonClickBody;
}

export type VotingPhase = 'idle' | 'channel' | 'fallback' | 'locked';
/** unknown 单独保留，绝不当作未发布。 */
export type VotingPublishStatus = 'idle' | 'delivered' | 'failed' | 'unknown' | 'unpublished';
export type VotingUpdateStatus = 'none' | 'updated' | 'failed' | 'unknown' | 'skipped';

export interface VotingVote {
  playerId: string;
  value: string;
  choice: VotingChoiceKind;
}
export type VotingChoiceKind = 'approve' | 'reject';

export interface VotingState {
  roundId: string;
  channelId: string;
  windowMs: number;
  deadlineMs: number;
  phase: VotingPhase;
  publish: VotingPublishStatus;
  publishReason: string | null;
  fallbackReason: string | null;
  msgId: string | null;
  /** 仅明确未发布时为 true：T06 可用已有 createNotifier 发最终卡。 */
  maySendFinalCard: boolean;
  expectedButtonValues: string[];
  eligiblePlayerIds: string[];
  votes: VotingVote[];
  decision: ArbitrationDecision | null;
  lockedReason: string | null;
  updateStatus: VotingUpdateStatus;
  updateReason: string | null;
  /** 更新失败时保留同一 msg_id，供上层安全重试。 */
  pendingUpdateMsgId: string | null;
  /** 本地结果：create 送达未知 / 更新失败时永不丢弃。 */
  finalPayload: KookCardMessage | null;
  localText: string | null;
}

export interface VotingStartResult {
  status: 'published' | 'create_failed' | 'create_unknown' | 'fallback_unpublished' | 'skipped_disconnected' | 'skipped_expired' | 'already_started';
  reason?: string;
  state: VotingState;
}
export interface VotingActionResult {
  accepted: boolean;
  reason: string;
  state: VotingState;
}
export interface VotingSettleResult {
  status: 'updated' | 'update_failed' | 'update_unknown' | 'already_updated' | 'skipped_create_unknown' | 'send_final_via_notifier' | 'not_locked' | 'not_retryable' | 'wrong_round_id';
  reason?: string;
  state: VotingState;
}

export interface VotingSession {
  /** 一局仅一次 create POST；重复调用返回 already_started。 */
  start(): Promise<VotingStartResult>;
  /** T06 把官方解析后的事件喂进来；nowMs 缺省 Date.now()。 */
  handleEvent(event: KookButtonClickEvent, nowMs?: number): VotingActionResult;
  /** T06 原生 WebSocket 掉线通知。 */
  noteDisconnected(): VotingState;
  /** 仅 fallback 状态可用，且必须是本局合法 ArbitrationDecision。 */
  submitHostDecision(decision: ArbitrationDecision, nowMs?: number): VotingActionResult;
  /** T06 可自行计时调用；到点未决锁 useDefault，不重复定时。 */
  tick(nowMs: number): VotingState;
  /** 锁定后传入 T04 的 VerdictCard：更新原卡（无按钮）；重复调用即同 msg_id 安全重试。 */
  settle(finalCard: VerdictCard): Promise<VotingSettleResult>;
  retryUpdate(): Promise<VotingSettleResult>;
  getState(): VotingState;
}

interface Choice {
  kind: VotingChoiceKind;
}
interface ExpectedButton {
  value: string;
  choice: Choice;
}
interface Voter {
  playerId: string;
  kookUserId: string;
  displayName: string;
}

interface ParsedClick {
  msgId: string;
  userId: string;
  value: string;
  targetId: string;
}

function parseClick(event: KookButtonClickEvent): ParsedClick | null {
  if (!event || typeof event !== 'object' || event.s !== 0) return null;
  const d = event.d;
  if (!d || typeof d !== 'object') return null;
  const extra = d.extra;
  if (!extra || typeof extra !== 'object' || extra.type !== KOOK_BUTTON_CLICK_EVENT_TYPE) return null;
  const body: KookButtonClickBody = extra.body && typeof extra.body === 'object'
    ? (extra.body as KookButtonClickBody)
    : extra;
  const { msg_id, user_id, value, target_id } = body;
  if (![msg_id, user_id, value, target_id].every((f) => typeof f === 'string' && f.length > 0)) return null;
  return { msgId: msg_id as string, userId: user_id as string, value: value as string, targetId: target_id as string };
}

interface PostResult {
  status: 'delivered' | 'failed' | 'unknown';
  reason?: string;
  msgId?: string;
}

function shortCode(code: unknown): string {
  return typeof code === 'number' && Number.isFinite(code)
    ? `api_code_${Number.isInteger(code) ? code : 'invalid'}`
    : 'api_code_invalid';
}

export function createVotingSession(
  options: VotingSessionOptions,
  deps: VotingSessionDeps,
): VotingSession {
  const {
    request, amounts, userIdsByPlayerId, players, channelId, nowMs, roundId, botToken,
    windowMs = VOTING_WINDOW_MS,
  } = options;
  const scored = options.scored && withBillingImmunity(options.scored, options.highlightImmunity ?? true);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadlineMs = nowMs + windowMs;

  const expected = new Map<string, ExpectedButton>();
  const voters: Voter[] = [];
  let setupError: string | null = null;

  const buttonValue = (name: string): string => `t05b|${roundId}|${channelId}|${name}`;
  const addButton = (name: string, label: string, choice: Choice, theme?: VotingCardButton['theme']) => {
    const value = buttonValue(name);
    if (expected.has(value)) setupError = 'duplicate_button_value';
    expected.set(value, { value, choice });
    return { value, label, theme };
  };

  const buttons: VotingCardButton[] = [];
  const lines: string[] = [];
  const ids = new Set(players.map((p) => p.playerId));
  const validSetup = typeof roundId === 'string' && roundId.length > 0
    && NUMERIC_ID.test(channelId)
    && typeof botToken === 'string' && botToken.length > 0
    && Number.isFinite(nowMs) && windowMs > 0
    && players.length === 5 && ids.size === 5;

  const mappedId = (playerId: string): string | null => {
    const id = userIdsByPlayerId[playerId];
    return typeof id === 'string' && NUMERIC_ID.test(id) ? id : null;
  };

  let title = request.verdict === 'atonement' ? '战犯公审 · 5 分钟投票' : '功过相抵 · 5 分钟投票';
  const theme = 'warning';
  const others = players.filter((p) => p.playerId !== request.subject.playerId);
  lines.push(`${playerDisplayName(request.subject.displayName)} 是当事人，其他 4 人各投一票，投完不能改。`);
  const subjectScore = scored?.scores.find((p) => p.playerId === request.subject.playerId);
  if (subjectScore) {
    const low = subjectScore.normalizedScore < BREAKTHROUGH_BELOW;
    const trigger = low ? `最终分低于 ${BREAKTHROUGH_BELOW} 分` : '终局孤身脱节';
    const evidence = subjectScore.reasons?.find((r) => r.includes(low ? '扣分' : '脱节'));
    lines.push(`触发规则 · ${trigger}${evidence ? ` · ${evidence}` : ''}`);
  }
  let zeroPool = false;
  if (amounts && request.verdict === 'atonement') {
    zeroPool = amounts.atonementYuan === 0;
    lines.push(zeroPool ? '赎罪包额度为 0 元，通过后也无需发包。'
      : `通过后 · ${playerDisplayName(request.subject.displayName)} 发 ${amounts.atonementYuan} 元 / 4 包，限其余四人抢。`);
  } else if (amounts) {
    const { payers, immune } = consolationPlan(others, scored?.scores ?? []);
    const amount = amounts.consolationPerPlayerYuan;
    zeroPool = !payers.length || amount === 0;
    if (!amount) lines.push('安慰包额度为 0 元，通过后也无需发包。');
    else if (!payers.length) lines.push('四名队友均高光免死，通过后也无需发包（共 0 元）。');
    else {
      if (immune.length) lines.push(`${immune.map((p) => playerDisplayName(p.displayName)).join('、')} 高光免死，仍需投票，无需发包。`);
      lines.push(`通过后 · ${payers.length} 人各发 ${amount} 元给 ${playerDisplayName(request.subject.displayName)}（共 ${payers.length * amount} 元）。`);
    }
  }
  if (!zeroPool) lines.push('4 人都同意才发包。有人点免单，或者 5 分钟内没凑齐 4 票，这把就不用发。');
  for (const player of others) {
    const kookUserId = mappedId(player.playerId);
    if (!kookUserId) { setupError = 'mapping_invalid'; continue; }
    voters.push({ playerId: player.playerId, kookUserId, displayName: player.displayName });
  }
  if (others.length !== 4 || voters.length !== 4 || !ids.has(request.subject.playerId)) {
    setupError = 'mapping_invalid';
  }
  buttons.push(addButton('approve', zeroPool ? '同意判定' : '同意发包', { kind: 'approve' }, 'primary'));
  buttons.push(addButton('reject', '本局免单', { kind: 'reject' }, 'danger'));
  const mappedPlayers = players.flatMap(({ playerId }) => {
    const userId = mappedId(playerId);
    return userId === null ? [] : [userId];
  });
  if (new Set(mappedPlayers).size !== mappedPlayers.length) setupError = 'mapping_invalid';
  if (!validSetup) setupError = 'invalid_setup';

  if (scored?.algorithmVersion) title += ` · ${scored.algorithmVersion.toUpperCase()}`;
  const votingCard = setupError ? null : buildVotingCardMessage({ title, lines, buttons, theme, scoreBoard: scored?.scores });

  let phase: VotingPhase = 'idle';
  let publish: VotingPublishStatus = 'idle';
  let publishReason: string | null = null;
  let fallbackReason: string | null = null;
  let msgId: string | null = null;
  let maySendFinalCard = false;
  let started = false;
  /** create 正在发布中的 promise：结果揭晓且合并完状态后才 resolve。 */
  let publishPending: Promise<VotingStartResult> | null = null;
  let decision: ArbitrationDecision | null = null;
  let lockedReason: string | null = null;
  let updateStatus: VotingUpdateStatus = 'none';
  let updateReason: string | null = null;
  let pendingUpdateMsgId: string | null = null;
  let finalPayload: KookCardMessage | null = null;
  let localText: string | null = null;
  const votes: VotingVote[] = [];

  function snapshot(): VotingState {
    return {
      roundId, channelId, windowMs, deadlineMs, phase, publish, publishReason, fallbackReason,
      msgId, maySendFinalCard,
      expectedButtonValues: [...expected.keys()],
      eligiblePlayerIds: voters.map((v) => v.playerId),
      votes: votes.map((v) => ({ ...v })),
      decision, lockedReason, updateStatus, updateReason, pendingUpdateMsgId,
      finalPayload, localText,
    };
  }

  function lock(next: ArbitrationDecision, reason: string): void {
    if (phase === 'locked') return;
    decision = next;
    lockedReason = reason;
    phase = 'locked';
  }

  function toFallback(reason: string, unpublished: boolean): void {
    if (phase === 'locked') return;
    phase = 'fallback';
    fallbackReason = reason;
    maySendFinalCard = unpublished;
  }

  function buildInit(url: string, body: Record<string, unknown>) {
    return {
      method: 'POST' as const,
      headers: {
        Authorization: `Bot ${botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error' as const,
      signal: AbortSignal.timeout(timeoutMs),
    };
  }

  async function post(url: string, body: Record<string, unknown>, wantMsgId: boolean): Promise<PostResult> {
    let response: FetchResponseLike;
    try {
      response = await deps.fetch(url, buildInit(url, body));
    } catch {
      return { status: 'unknown', reason: 'network_error' };
    }
    const status = response.status;
    // 429 已被限流明确拒绝，视为明确失败；不盲重试，直接交给房主兜底。
    if (status === 429) return { status: 'failed', reason: 'http_429' };
    if (status >= 500) return { status: 'unknown', reason: `http_${status}` };
    if (status === 408) return { status: 'unknown', reason: 'http_408' };
    if (status >= 400) return { status: 'failed', reason: `http_${status}` };
    if (status < 200 || status >= 300 || !response.ok) {
      return { status: 'unknown', reason: 'unexpected_http_status' };
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      return { status: 'unknown', reason: 'response_lost' };
    }
    if (!json || typeof json !== 'object') return { status: 'unknown', reason: 'invalid_response' };
    const root = json as Record<string, unknown>;
    if (typeof root.code !== 'number' || !Number.isFinite(root.code)) {
      return { status: 'unknown', reason: 'invalid_response' };
    }
    if (root.code !== 0) return { status: 'failed', reason: shortCode(root.code) };
    if (!wantMsgId) return { status: 'delivered' };
    const data = root.data && typeof root.data === 'object'
      ? (root.data as Record<string, unknown>)
      : null;
    const id = data?.msg_id;
    if (typeof id !== 'string' || id.length === 0) {
      return { status: 'unknown', reason: 'missing_msg_id' };
    }
    return { status: 'delivered', msgId: id };
  }

  /** 合并 create 结果；若结果晚到（已切兜底/已锁定），绝不重开频道、绝不改变既有结果。 */
  function applyCreateResult(result: PostResult): VotingStartResult {
    publishReason = result.reason ?? null;
    const interrupted = phase !== 'idle';
    if (result.status === 'delivered' && result.msgId) {
      publish = 'delivered';
      msgId = result.msgId;
      maySendFinalCard = false;
      // 晚到成功只记录 msg_id：保留 fallback/locked，用原卡 update，不重开待投票卡。
      if (!interrupted) phase = 'channel';
      return { status: 'published', state: snapshot() };
    }
    if (result.status === 'unknown') {
      // 送达未知：卡可能已经发出，绝不另发频道结果，也绝不把 unknown 当未发布。
      publish = 'unknown';
      maySendFinalCard = false;
      if (!interrupted) toFallback('create_unknown', false);
      return { status: 'create_unknown', reason: result.reason, state: snapshot() };
    }
    publish = 'failed';
    // 明确被拒才允许补发最终卡（晚到失败同样适用）。
    maySendFinalCard = true;
    if (!interrupted) toFallback('create_failed', true);
    return { status: 'create_failed', reason: result.reason, state: snapshot() };
  }

  async function start(): Promise<VotingStartResult> {
    if (started) return { status: 'already_started', state: snapshot() };
    started = true;
    if (setupError) {
      publish = 'unpublished';
      publishReason = setupError;
      toFallback(setupError, true);
      return { status: 'fallback_unpublished', reason: setupError, state: snapshot() };
    }
    if (phase === 'locked') {
      // 截止已由 tick 提前锁定：不再发待投票卡，也不开第二轮。
      publish = 'unpublished';
      publishReason = 'timeout';
      maySendFinalCard = true;
      return { status: 'skipped_expired', reason: 'timeout', state: snapshot() };
    }
    if (phase === 'fallback') {
      publish = 'unpublished';
      return { status: 'skipped_disconnected', reason: fallbackReason ?? 'kook_disconnected', state: snapshot() };
    }
    const pending = (async () => {
      const result = await post(KOOK_MESSAGE_CREATE_URL, {
        type: KOOK_CARD_MESSAGE_TYPE,
        target_id: channelId,
        content: JSON.stringify(votingCard),
      }, true);
      const startResult = applyCreateResult(result);
      publishPending = null;
      return startResult;
    })();
    publishPending = pending;
    return pending;
  }

  function legalDecision(candidate: ArbitrationDecision): boolean {
    if (!candidate || typeof candidate !== 'object') return false;
    return candidate.kind === 'useDefault' || candidate.kind === 'unanimousApproval';
  }

  function handleEvent(event: KookButtonClickEvent, at = Date.now()): VotingActionResult {
    const parsed = parseClick(event);
    if (!parsed) return { accepted: false, reason: 'ignored_bad_event', state: snapshot() };
    if (phase !== 'channel' || publish !== 'delivered' || !msgId) {
      return { accepted: false, reason: 'ignored_not_channel', state: snapshot() };
    }
    if (parsed.msgId !== msgId) return { accepted: false, reason: 'ignored_wrong_msg_id', state: snapshot() };
    if (parsed.targetId !== channelId) return { accepted: false, reason: 'ignored_wrong_channel', state: snapshot() };
    if (at >= deadlineMs) {
      lock({ kind: 'useDefault' }, 'timeout');
      return { accepted: false, reason: 'ignored_expired', state: snapshot() };
    }
    const button = expected.get(parsed.value);
    if (!button) return { accepted: false, reason: 'ignored_unknown_value', state: snapshot() };
    const voter = voters.find((v) => v.kookUserId === parsed.userId);
    if (!voter) return { accepted: false, reason: 'ignored_not_voter', state: snapshot() };
    if (votes.some((v) => v.playerId === voter.playerId)) {
      return { accepted: false, reason: 'ignored_duplicate', state: snapshot() };
    }
    votes.push({ playerId: voter.playerId, value: button.value, choice: button.choice.kind });

    if (button.choice.kind === 'reject') {
      lock({ kind: 'useDefault' }, 'rejected');
      return { accepted: true, reason: 'accepted_locked', state: snapshot() };
    }
    if (votes.length === 4) {
      lock({ kind: 'unanimousApproval' }, 'all_approved');
      return { accepted: true, reason: 'accepted_locked', state: snapshot() };
    }
    return { accepted: true, reason: 'accepted_pending', state: snapshot() };
  }

  function submitHostDecision(candidate: ArbitrationDecision, at = Date.now()): VotingActionResult {
    if (phase === 'locked') return { accepted: false, reason: 'ignored_locked', state: snapshot() };
    if (phase !== 'fallback') return { accepted: false, reason: 'ignored_not_fallback', state: snapshot() };
    if (at >= deadlineMs) {
      lock({ kind: 'useDefault' }, 'timeout');
      return { accepted: false, reason: 'ignored_expired', state: snapshot() };
    }
    if (!legalDecision(candidate)) {
      return { accepted: false, reason: 'ignored_illegal_decision', state: snapshot() };
    }
    lock(candidate, 'host');
    return { accepted: true, reason: 'accepted_locked', state: snapshot() };
  }

  function tick(at: number): VotingState {
    if (phase !== 'locked' && at >= deadlineMs) lock({ kind: 'useDefault' }, 'timeout');
    return snapshot();
  }

  function noteDisconnected(): VotingState {
    if (phase === 'locked' || phase === 'fallback') return snapshot();
    // create 结果揭晓前不得宣称未发布、不得允许补发；结果晚到时由 applyCreateResult 定夺。
    if (!publishPending && phase === 'idle') publish = 'unpublished';
    // 已发布过卡时保留 msgId：原卡仍可更新，但频道按钮点击从此不再改结果。
    toFallback('kook_disconnected', !publishPending && publish !== 'delivered');
    return snapshot();
  }

  async function doUpdate(): Promise<VotingSettleResult> {
    if (!finalPayload || !msgId) {
      return { status: 'not_retryable', state: snapshot() };
    }
    if (updateStatus === 'updated') return { status: 'already_updated', state: snapshot() };
    const result = await post(KOOK_MESSAGE_UPDATE_URL, {
      msg_id: msgId,
      content: JSON.stringify(finalPayload),
    }, false);
    updateReason = result.reason ?? null;
    if (result.status === 'delivered') {
      updateStatus = 'updated';
      pendingUpdateMsgId = null;
      return { status: 'updated', state: snapshot() };
    }
    updateStatus = result.status;
    pendingUpdateMsgId = msgId;
    return { status: result.status === 'unknown' ? 'update_unknown' : 'update_failed', reason: result.reason, state: snapshot() };
  }

  async function settle(finalCard: VerdictCard): Promise<VotingSettleResult> {
    // create 结果未揭晓，绝不补发；等它稳定后再决定 update / 补发 / 本地保留。
    if (publishPending) await publishPending;
    // 错 roundId 的卡一律不采信，也不改任何已锁定的本地结果。
    if (!finalCard || finalCard.matchId !== roundId) {
      return { status: 'wrong_round_id', reason: 'round_id_mismatch', state: snapshot() };
    }
    if (phase !== 'locked' || !decision) return { status: 'not_locked', state: snapshot() };
    // 仅首次合法结算采快照；后续同局（含 settle 重试）只用该快照，不覆盖账单。
    if (!finalPayload) {
      finalPayload = buildVerdictCardMessage(finalCard, userIdsByPlayerId);
      localText = verdictToPlainText(finalCard);
    }
    if (publish === 'unknown') {
      // create 送达未知：不再发任何频道结果，保留本地结果。
      updateStatus = 'skipped';
      return { status: 'skipped_create_unknown', state: snapshot() };
    }
    if (publish !== 'delivered' || !msgId) {
      return { status: maySendFinalCard ? 'send_final_via_notifier' : 'not_retryable', state: snapshot() };
    }
    return doUpdate();
  }

  async function retryUpdate(): Promise<VotingSettleResult> {
    if (publishPending) await publishPending;
    if (publish !== 'delivered' || !msgId || !finalPayload || phase !== 'locked') {
      return { status: 'not_retryable', state: snapshot() };
    }
    return doUpdate();
  }

  return { start, handleEvent, noteDisconnected, submitHostDecision, tick, settle, retryUpdate, getState: snapshot };
}
