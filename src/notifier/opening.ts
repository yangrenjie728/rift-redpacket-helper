/**
 * T05C · KOOK 开盘公告卡与小号自助认领（纯状态机 + 可注入 fetch，无浏览器不兼容依赖）。
 *
 * - 开黑启动确认金额后，发 1 张【今晚开盘 & 小号自助认领卡】：
 *   展示四档金额、本局 5 个游戏账号归属、认领按钮（按每组 <= 4 个自动拆 action-group）。
 * - 队友在 KOOK 点自己游戏名按钮，自动绑定 `playerId (puuid) → KOOK user_id`
 *   （保留历史所有大号/小号映射，实现一人多号自动记忆）并原地 update 原卡。
 * - 房主随时可在桌面端调用 `overrideBinding` 兜底修正点错或频道不可用时的绑定。
 */
import { BAND_SUMMARY } from '../billing/bands';
import type { MatchPlayerRef, NightAmounts } from '../shared';
import {
  escapeKMarkdown,
  KOOK_BUTTONS_PER_GROUP,
  KOOK_CARD_MESSAGE_TYPE,
  KOOK_CONTENT_MAX,
  KOOK_HEADER_MAX,
  KOOK_MESSAGE_CREATE_URL,
  KOOK_MESSAGE_UPDATE_URL,
  KOOK_MODULES_MAX,
  truncate,
  type KookButton,
  type KookCardMessage,
  type KookModule,
  type KookUserMap,
} from './cards';
import type { FetchLike } from './notifier';
import { KOOK_BUTTON_CLICK_EVENT_TYPE, type KookButtonClickBody, type KookButtonClickEvent } from './voting';

const NUMERIC_ID = /^\d+$/;
const DEFAULT_TIMEOUT_MS = 8_000;

export interface OpeningCardSpec {
  sessionId: string;
  channelId: string;
  amounts: NightAmounts;
  players: MatchPlayerRef[];
  userIdsByPlayerId: KookUserMap;
}

export function openingButtonValue(sessionId: string, channelId: string, playerId: string): string {
  return `t05c|${sessionId}|${channelId}|${playerId}`;
}

/** 构造【今晚开盘 & 小号自助认领卡】，5 人按钮自动拆成 4 + 1 两组 action-group。 */
export function buildOpeningCardMessage(spec: OpeningCardSpec): KookCardMessage {
  const { sessionId, channelId, amounts, players, userIdsByPlayerId } = spec;

  const amountLine =
    `微躺 ¥${amounts.lightYuan} · 突破口 ¥${amounts.heavyYuan}（封顶） · ` +
    `战犯赎罪 ¥${amounts.atonementYuan}（4包） · 安慰包 ¥${amounts.consolationPerPlayerYuan}/人`;

  const bindingLines = players.map((player, index) => {
    const kookId = userIdsByPlayerId[player.playerId];
    const bound = typeof kookId === 'string' && NUMERIC_ID.test(kookId);
    const label = bound ? `(met)${kookId}(met)` : '待认领';
    return `${index + 1}. **${escapeKMarkdown(player.displayName)}** → ${label}`;
  });

  const modules: KookModule[] = [
    {
      type: 'header',
      text: { type: 'plain-text', content: truncate('今晚开盘 · 金额公示 & 小号自助认领', KOOK_HEADER_MAX) },
    },
    {
      type: 'section',
      text: { type: 'plain-text', content: `今晚档位 ${amountLine}\n${BAND_SUMMARY}败局优先公审未免死的最低分突破口，须其余 4 人全票通过。` },
    },
    {
      type: 'section',
      text: {
        type: 'kmarkdown',
        content: `**本局账号归属（老号已自动带出，换小号请点下方按钮认领）**\n${bindingLines.join('\n')}`,
      },
    },
    { type: 'divider' },
  ];

  const buttons: KookButton[] = players.map((player) => {
    const kookId = userIdsByPlayerId[player.playerId];
    const bound = typeof kookId === 'string' && NUMERIC_ID.test(kookId);
    return {
      type: 'button',
      theme: bound ? 'secondary' : 'primary',
      click: 'return-val',
      value: openingButtonValue(sessionId, channelId, player.playerId),
      text: {
        type: 'plain-text',
        content: truncate(`${bound ? '改绑' : '认领'}：${player.displayName}`, 40),
      },
    };
  });

  for (let i = 0; i < buttons.length; i += KOOK_BUTTONS_PER_GROUP) {
    modules.push({
      type: 'action-group',
      elements: buttons.slice(i, i + KOOK_BUTTONS_PER_GROUP),
    });
  }

  if (modules.length > KOOK_MODULES_MAX) {
    throw new Error('KOOK 开盘卡片模块超过 50 个上限');
  }
  const message: KookCardMessage = [{ type: 'card', theme: 'primary', size: 'lg', modules }];
  if (JSON.stringify(message).length > KOOK_CONTENT_MAX) {
    throw new Error('KOOK 开盘卡片 content 超过 8000 字符上限');
  }
  return message;
}

export interface OpeningClaimOptions {
  sessionId: string;
  channelId: string;
  botToken: string;
  amounts: NightAmounts;
  players: MatchPlayerRef[];
  /** 历史持久化绑定（支持同一 KOOK user_id 对应多个 puuid）。 */
  initialBindings?: KookUserMap;
}

export interface OpeningClaimDeps {
  fetch: FetchLike;
  timeoutMs?: number;
}

export type OpeningPublishStatus = 'idle' | 'delivered' | 'failed' | 'unknown';

export interface OpeningClaimState {
  sessionId: string;
  channelId: string;
  publish: OpeningPublishStatus;
  msgId: string | null;
  lastError: string | null;
  /** 包含历史小号 + 本晚认领的完整映射，可直接写回 AppConfig.kook.userIdsByPlayerId。 */
  bindings: KookUserMap;
  /** 本局 5 位玩家的未认领列表。 */
  unclaimedPlayerIds: string[];
  cardPayload: KookCardMessage;
}

export interface OpeningClaimActionResult {
  accepted: boolean;
  reason: string;
  playerId?: string;
  kookUserId?: string | null;
  state: OpeningClaimState;
}

export interface OpeningSyncResult {
  status: 'delivered' | 'updated' | 'failed' | 'unknown' | 'already_started' | 'not_published';
  reason?: string;
  state: OpeningClaimState;
}

export interface OpeningClaimSession {
  start(): Promise<OpeningSyncResult>;
  handleEvent(event: KookButtonClickEvent): OpeningClaimActionResult;
  /** 房主桌面兜底：随时修改或清空某个游戏账号的 KOOK 归属。 */
  overrideBinding(playerId: string, kookUserId: string | null): OpeningClaimActionResult;
  /** 把最新归属原地同步更新到已发布的 KOOK 开盘卡。 */
  syncCard(): Promise<OpeningSyncResult>;
  updateSettings(
    amounts: NightAmounts,
    userIdsByPlayerId: KookUserMap,
    extra?: { players?: MatchPlayerRef[]; botToken?: string },
  ): void;
  getPersistentBindings(): KookUserMap;
  getState(): OpeningClaimState;
}

function parseOpeningClick(
  event: KookButtonClickEvent,
): { msgId: string; userId: string; value: string; targetId: string } | null {
  if (!event || typeof event !== 'object' || event.s !== 0) return null;
  const d = event.d;
  if (!d || typeof d !== 'object') return null;
  const extra = d.extra;
  if (!extra || typeof extra !== 'object' || extra.type !== KOOK_BUTTON_CLICK_EVENT_TYPE) {
    return null;
  }
  const body: KookButtonClickBody =
    extra.body && typeof extra.body === 'object' ? (extra.body as KookButtonClickBody) : extra;
  const { msg_id, user_id, value, target_id } = body;
  if (![msg_id, user_id, value, target_id].every((f) => typeof f === 'string' && f.length > 0)) {
    return null;
  }
  return {
    msgId: msg_id as string,
    userId: user_id as string,
    value: value as string,
    targetId: target_id as string,
  };
}

export function createOpeningClaimSession(
  options: OpeningClaimOptions,
  deps: OpeningClaimDeps,
): OpeningClaimSession {
  const { sessionId, channelId } = options;
  let botToken = options.botToken;
  let players = [...options.players];
  let amounts = options.amounts;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const bindings: KookUserMap = {};
  if (options.initialBindings) {
    for (const [playerId, kookId] of Object.entries(options.initialBindings)) {
      if (playerId && typeof kookId === 'string' && NUMERIC_ID.test(kookId)) {
        bindings[playerId] = kookId;
      }
    }
  }

  const playerIds = new Set<string>();
  const valueToPlayerId = new Map<string, string>();
  const rebuildPlayers = (nextPlayers: MatchPlayerRef[]) => {
    players = [...nextPlayers];
    playerIds.clear();
    valueToPlayerId.clear();
    for (const player of players) {
      playerIds.add(player.playerId);
      valueToPlayerId.set(openingButtonValue(sessionId, channelId, player.playerId), player.playerId);
    }
  };
  rebuildPlayers(players);

  let publish: OpeningPublishStatus = 'idle';
  let msgId: string | null = null;
  let lastError: string | null = null;
  let started = false;

  const currentCard = (): KookCardMessage =>
    buildOpeningCardMessage({
      sessionId,
      channelId,
      amounts,
      players,
      userIdsByPlayerId: bindings,
    });

  const snapshot = (): OpeningClaimState => ({
    sessionId,
    channelId,
    publish,
    msgId,
    lastError,
    bindings: { ...bindings },
    unclaimedPlayerIds: players
      .filter((p) => !bindings[p.playerId])
      .map((p) => p.playerId),
    cardPayload: currentCard(),
  });

  async function postJson(
    url: string,
    body: Record<string, unknown>,
  ): Promise<{ status: 'delivered' | 'failed' | 'unknown'; msgId?: string; reason?: string }> {
    let response;
    try {
      response = await deps.fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { status: 'unknown', reason: 'network_or_timeout' };
    }

    if (response.status >= 500 || response.status === 408) {
      return { status: 'unknown', reason: `http_${response.status}` };
    }
    if (!response.ok) {
      return { status: 'failed', reason: `http_${response.status}` };
    }

    let parsed: { code?: unknown; data?: { msg_id?: unknown } };
    try {
      const raw = await response.json();
      if (!raw || typeof raw !== 'object') {
        return { status: 'unknown', reason: 'invalid_json' };
      }
      parsed = raw as { code?: unknown; data?: { msg_id?: unknown } };
    } catch {
      return { status: 'unknown', reason: 'invalid_json' };
    }

    if (parsed.code !== 0) {
      const code = typeof parsed.code === 'number' && Number.isInteger(parsed.code)
        ? `api_code_${parsed.code}`
        : 'api_code_invalid';
      return { status: 'failed', reason: code };
    }
    const returnedMsgId =
      typeof parsed.data?.msg_id === 'string' && parsed.data.msg_id.length > 0
        ? parsed.data.msg_id
        : undefined;
    return { status: 'delivered', msgId: returnedMsgId };
  }

  return {
    async start(): Promise<OpeningSyncResult> {
      if (started) {
        return { status: 'already_started', state: snapshot() };
      }
      if (!NUMERIC_ID.test(channelId) || !botToken.trim()) {
        publish = 'failed';
        lastError = 'invalid_config';
        return { status: 'failed', reason: lastError, state: snapshot() };
      }
      started = true;
      const res = await postJson(KOOK_MESSAGE_CREATE_URL, {
        type: KOOK_CARD_MESSAGE_TYPE,
        target_id: channelId,
        content: JSON.stringify(currentCard()),
      });
      if (res.status === 'delivered' && res.msgId) {
        publish = 'delivered';
        msgId = res.msgId;
        lastError = null;
        return { status: 'delivered', state: snapshot() };
      }
      if (res.status === 'delivered') {
        publish = 'unknown';
        lastError = 'missing_msg_id';
        return { status: 'unknown', reason: lastError, state: snapshot() };
      }
      publish = res.status;
      if (res.status === 'failed') started = false;
      lastError = res.reason ?? res.status;
      return { status: res.status, reason: lastError, state: snapshot() };
    },

    handleEvent(event: KookButtonClickEvent): OpeningClaimActionResult {
      const click = parseOpeningClick(event);
      if (!click) return { accepted: false, reason: 'invalid_event', state: snapshot() };
      if (!msgId || click.msgId !== msgId) {
        return { accepted: false, reason: 'wrong_msg_id', state: snapshot() };
      }
      if (click.targetId !== channelId) {
        return { accepted: false, reason: 'wrong_channel', state: snapshot() };
      }
      if (!NUMERIC_ID.test(click.userId)) {
        return { accepted: false, reason: 'invalid_user_id', state: snapshot() };
      }
      const targetPlayerId = valueToPlayerId.get(click.value);
      if (!targetPlayerId) {
        return { accepted: false, reason: 'unknown_button', state: snapshot() };
      }
      // 保留该 KOOK 用户历史绑定的其他大号/小号，只更新当前点击的游戏账号归属（支持一人多号记忆）。
      bindings[targetPlayerId] = click.userId;
      return {
        accepted: true,
        reason: 'claimed',
        playerId: targetPlayerId,
        kookUserId: click.userId,
        state: snapshot(),
      };
    },

    overrideBinding(playerId: string, kookUserId: string | null): OpeningClaimActionResult {
      if (!playerIds.has(playerId)) {
        return { accepted: false, reason: 'unknown_player', state: snapshot() };
      }
      if (kookUserId === null || kookUserId === '') {
        delete bindings[playerId];
        return {
          accepted: true,
          reason: 'cleared',
          playerId,
          kookUserId: null,
          state: snapshot(),
        };
      }
      const trimmed = kookUserId.trim();
      if (!NUMERIC_ID.test(trimmed)) {
        return { accepted: false, reason: 'invalid_user_id', state: snapshot() };
      }
      bindings[playerId] = trimmed;
      return {
        accepted: true,
        reason: 'overridden',
        playerId,
        kookUserId: trimmed,
        state: snapshot(),
      };
    },

    async syncCard(): Promise<OpeningSyncResult> {
      if (!msgId) {
        return { status: 'not_published', reason: 'no_msg_id', state: snapshot() };
      }
      const res = await postJson(KOOK_MESSAGE_UPDATE_URL, {
        msg_id: msgId,
        content: JSON.stringify(currentCard()),
      });
      if (res.status === 'delivered') {
        lastError = null;
        return { status: 'updated', state: snapshot() };
      }
      lastError = res.reason ?? res.status;
      return { status: res.status, reason: lastError, state: snapshot() };
    },

    updateSettings(nextAmounts, userIdsByPlayerId, extra) {
      amounts = nextAmounts;
      if (extra?.botToken) botToken = extra.botToken;
      if (extra?.players?.length === 5) rebuildPlayers(extra.players);
      for (const previousId of Object.keys(bindings)) delete bindings[previousId];
      for (const [playerId, userId] of Object.entries(userIdsByPlayerId)) {
        if (playerId && NUMERIC_ID.test(userId)) bindings[playerId] = userId;
      }
    },

    getPersistentBindings(): KookUserMap {
      return { ...bindings };
    },

    getState(): OpeningClaimState {
      return snapshot();
    },
  };
}
