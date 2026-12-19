import { PAYER_BELOW, scoreBand } from '../billing/bands';
import { scoreHighlights } from '../scoring/explain';
import { playerDisplayName } from '../shared';
/** KOOK CardMessage 纯构造函数：只消费 src/shared 的锁定账单类型，不发请求、不读配置。 */
import type { AppConfig, MatchPlayerRef, NightLedger, PlayerScore, VerdictCard, VerdictKind } from '../shared';

export const KOOK_MESSAGE_CREATE_URL = 'https://www.kookapp.cn/api/v3/message/create';
export const KOOK_MESSAGE_UPDATE_URL = 'https://www.kookapp.cn/api/v3/message/update';
export const KOOK_CARD_MESSAGE_TYPE = 10;
export const KOOK_CONTENT_MAX = 8000;
export const KOOK_HEADER_MAX = 100;
export const KOOK_MODULES_MAX = 50;
export const NIGHT_LEDGER_COLOR = '#7B61FF';

export type KookCardTheme = 'primary' | 'success' | 'danger' | 'warning' | 'info' | 'secondary';
export type KookUserMap = NonNullable<AppConfig['kook']>['userIdsByPlayerId'];

export interface KookText {
  type: 'plain-text' | 'kmarkdown';
  content: string;
}
/** 官方 return-val 按钮：点击后推送 message_btn_click 事件，value 原样回传。 */
export interface KookButton {
  type: 'button';
  theme: KookCardTheme;
  click: 'return-val';
  value: string;
  text: KookText;
}
export interface KookActionGroup {
  type: 'action-group';
  elements: KookButton[];
}
export type KookModule =
  | { type: 'header'; text: KookText }
  | { type: 'section'; text: KookText }
  | { type: 'divider' }
  | KookActionGroup;
export interface KookCard {
  type: 'card';
  theme?: KookCardTheme;
  /** 官方 color 覆盖 theme 色条，收队卡使用紫色。 */
  color?: string;
  size: 'lg';
  modules: KookModule[];
}
/** 每条消息固定 1 张卡。 */
export type KookCardMessage = [KookCard];

/** 局势主题：带飞 warning / 战犯 danger / 太平·尽力·熔断 secondary / 功过相抵 info。 */
export const THEME_BY_VERDICT_KIND: Record<VerdictKind, KookCardTheme> = {
  carry: 'warning',
  atonement: 'danger',
  offset: 'info',
  peaceful: 'secondary',
  effort: 'secondary',
  fuse: 'secondary',
  manual: 'secondary',
};

export function formatYuan(yuan: number): string {
  return (Number.isFinite(yuan) ? yuan : 0).toFixed(2);
}

export function truncate(text: string, max: number): string {
  const flat = String(text).replace(/[\r\n]+/g, ' ');
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat;
}

/**
 * KMarkdown 特殊标记转义：括号被转义后 (met)all(met) / (met)here(met) / (chn) 等
 * 都无法被 KOOK 解析成真提及，玩家名与摘要不会造成假 @。
 */
export function escapeKMarkdown(text: string): string {
  return String(text)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_~>()\[\]#!|@\-+={}:]/g, (ch) => `\\${ch}`);
}

/** 仅当映射存在且为纯数字 KOOK 用户 id 时才生成真提及；否则退回转义后的纯文本名。 */
export function payerLabel(payer: MatchPlayerRef, userIdsByPlayerId: KookUserMap): string {
  const id = userIdsByPlayerId[payer.playerId];
  if (typeof id === 'string' && /^\d+$/.test(id)) return `(met)${id}(met)`;
  return escapeKMarkdown(playerDisplayName(payer.displayName));
}

const ROLE_NAME = { TOP: '上单', JUNGLE: '打野', MIDDLE: '中单', BOTTOM: 'AD', UTILITY: '辅助' };

export function scoreBoardLines(scores: PlayerScore[]): string[] {
  return scores.slice(0, 5).map((player) => {
    const score = player.normalizedScore;
    const tier = scoreBand(score).label;
    const reasons = player.reasons;
    const reason = scoreHighlights(player).join('，') || (reasons?.find((r) => score < PAYER_BELOW ? r.endsWith('扣分') : r.endsWith('加分')) ??
      reasons?.[0] ?? (player.isolatedDeathAtMs !== null ? '终局孤身脱节' : '综合分路表现'));
    return `${player.roleKnown === false ? '分路待核' : ROLE_NAME[player.role]} · ${playerDisplayName(player.displayName)}${player.champion ? `（${truncate(player.champion, 24)}）` : ''} · ${score.toFixed(1)} · ${tier}${player.hasImmunity ? ' / 免死' : ''} · ${truncate(reason, 60)}`;
  });
}

interface DraftModule {
  kind: 'header' | 'section' | 'divider';
  textType: 'plain-text' | 'kmarkdown';
  content: string;
  /** 内容超限时可裁剪；付款指令与奖池为 false，保证指令完整。 */
  optional: boolean;
}

type CardMeta = Partial<Pick<KookCard, 'theme' | 'color'>>;

function assemble(meta: CardMeta, drafts: DraftModule[]): KookCardMessage {
  const modules: KookModule[] = drafts.map((draft) =>
    draft.kind === 'divider'
      ? { type: 'divider' }
      : { type: draft.kind, text: { type: draft.textType, content: draft.content } },
  );
  return [{ type: 'card', ...meta, size: 'lg', modules }];
}

/** 逐步裁剪可选文本，保证 content(JSON 字符串) <= 8000 且付款指令一字不裁。 */
function finalize(meta: CardMeta, drafts: DraftModule[]): KookCardMessage {
  if (drafts.length > KOOK_MODULES_MAX) {
    throw new Error('KOOK 卡片模块超过 50 个上限');
  }
  let candidate = drafts;
  if (JSON.stringify(assemble(meta, candidate)).length <= KOOK_CONTENT_MAX) {
    return assemble(meta, candidate);
  }
  for (const cap of [160, 80, 40, 0]) {
    candidate = drafts.flatMap((draft) => {
      if (!draft.optional) return [draft];
      if (cap === 0) return [];
      const content = truncate(draft.content, cap);
      return content ? [{ ...draft, content }] : [];
    });
    const built = assemble(meta, candidate);
    if (JSON.stringify(built).length <= KOOK_CONTENT_MAX) return built;
  }
  throw new Error('KOOK 卡片 content 超过 8000 字符上限，且付款指令不可裁剪');
}

function paymentLines(card: VerdictCard, userIdsByPlayerId: KookUserMap): string[] {
  if (card.payments.length === 0) return ['本局免单，无红包指令（0 元）。'];
  return card.payments.map((payment) => {
    const recipients = payment.eligibleRecipients
      .map((p) => escapeKMarkdown(playerDisplayName(p.displayName)))
      .join('、');
    return `付款人 ${payerLabel(payment.payer, userIdsByPlayerId)} 发 ¥${formatYuan(payment.amountYuan)} / ${payment.packetCount} 包，限 ${recipients} 抢`;
  });
}

/** 单局唯一最终判决书：免单局同样产卡（红包指令栏写免单）。 */
export function buildVerdictCardMessage(
  card: VerdictCard,
  userIdsByPlayerId: KookUserMap = {},
): KookCardMessage {
  const fixed: DraftModule[] = [
    { kind: 'header', textType: 'plain-text', content: truncate(card.title, KOOK_HEADER_MAX), optional: false },
    { kind: 'section', textType: 'plain-text', content: `${card.resultKnown === false ? '胜负待核' : card.won ? '胜局' : '败局'} · 本局唯一最终判决书${card.algorithmVersion ? ` · ${card.algorithmVersion.toUpperCase()}` : ''}`, optional: false },
  ];
  if (card.evidenceNotice) fixed.push({
    kind: 'section', textType: 'plain-text',
    content: `证据不足 · ${truncate(card.evidenceNotice, 480)}`, optional: false,
  });
  if (card.panelNote) fixed.push({ kind: 'section', textType: 'plain-text', content: card.panelNote, optional: false });
  if (!card.roleConflict && card.scoreBoard?.length) fixed.push({
    kind: 'section', textType: 'plain-text',
    content: ['五人评分与依据', ...scoreBoardLines(card.scoreBoard)].join('\n'), optional: false,
  });
  const optional: DraftModule[] = [
    { kind: 'section', textType: 'plain-text', content: `核心简评：${card.summary}`, optional: true },
    ...card.highlights.map((item): DraftModule => ({
      kind: 'section',
      textType: 'plain-text',
      content: `名场面：${item.description}`,
      optional: true,
    })),
  ];
  const tail: DraftModule[] = [
    { kind: 'divider', textType: 'plain-text', content: '', optional: false },
    {
      kind: 'section',
      textType: 'kmarkdown',
      content: `**红包指令（付款人 / 金额 / 包数 / 限抢对象）**\n${paymentLines(card, userIdsByPlayerId).join('\n')}`,
      optional: false,
    },
    { kind: 'section', textType: 'plain-text', content: `奖池合计 ¥${formatYuan(card.totalPoolYuan)}`, optional: false },
  ];
  const room = Math.max(0, KOOK_MODULES_MAX - fixed.length - tail.length);
  return finalize({ theme: THEME_BY_VERDICT_KIND[card.kind] }, [...fixed, ...optional.slice(0, room), ...tail]);
}

/** 收队单独紫色卡：区分累计应发与实际到账未知，未录入到账不虚构最大赢家。 */
export function buildNightLedgerCardMessage(ledger: NightLedger): KookCardMessage {
  const reported = ledger.players.filter((player) => player.receivedFen !== null);
  const receiptsKnown = reported.length === ledger.players.length && ledger.players.length > 0;
  const missing = ledger.players.length - reported.length;
  const partial = !receiptsKnown && reported.length > 0;
  const winnerNames = ledger.biggestWinners.map((p) => playerDisplayName(p.displayName)).join('、');
  const payerNames = ledger.topPayers.map((p) => playerDisplayName(p.displayName)).join('、');
  const drafts: DraftModule[] = [
    { kind: 'header', textType: 'plain-text', content: truncate('今晚总账单 · 收队战报', KOOK_HEADER_MAX), optional: false },
    {
      kind: 'section',
      textType: 'plain-text',
      content: `${ledger.wins} 胜 ${ledger.losses} 负 · 全员累计应发 ¥${formatYuan(ledger.totalPaidYuan)}（应发 ≠ 实际到账）`,
      optional: false,
    },
    {
      kind: 'section',
      textType: 'plain-text',
      content: receiptsKnown
        ? `实际到账：已录入 ${reported.length} 人（单位分）`
        : partial
          ? `实际到账：已录入 ${reported.length}/${ledger.players.length} 人，还有 ${missing} 人未录入`
          : `实际到账：未录入 / 部分缺失（${reported.length}/${ledger.players.length} 人），实际到账未知`,
      optional: false,
    },
    {
      kind: 'section',
      textType: 'plain-text',
      content: receiptsKnown && ledger.biggestWinners.length > 0
        ? `🏆 今晚最大赢家：${winnerNames}`
        : receiptsKnown ? '🏆 今晚最大赢家：暂无' : partial
          ? `🏆 今晚最大赢家：还有 ${missing} 人没记账，补齐后揭晓`
          : '🏆 今晚最大赢家：实际到账未录入，待确认',
      optional: false,
    },
    {
      kind: 'section',
      textType: 'plain-text',
      content: ledger.topPayers.length > 0
        ? `💝 头号慈善家（按累计应发）：${payerNames}`
        : '💝 头号慈善家：本晚无人发包',
      optional: false,
    },
    {
      kind: 'section',
      textType: 'plain-text',
      content: `全员累计应发：${ledger.players
        .map((p) => `${playerDisplayName(p.displayName)} ¥${formatYuan(p.paidYuan)}（实际到账 ${p.receivedFen === null ? '未知' : `¥${formatYuan(p.receivedFen / 100)}`}）`)
        .join('；')}`,
      optional: true,
    },
  ];
  return finalize({ theme: 'secondary', color: NIGHT_LEDGER_COLOR }, drafts);
}

/** 官方 action-group 每组最多 4 个按钮。 */
export const KOOK_BUTTONS_PER_GROUP = 4;
export interface VotingCardButton {
  /** 唯一完整的 return-val 值，由投票会话生成并校验。 */
  value: string;
  label: string;
  theme?: KookCardTheme;
}
export interface VotingCardSpec {
  title: string;
  lines: string[];
  buttons: VotingCardButton[];
  scoreBoard?: PlayerScore[];
  theme?: KookCardTheme;
}

/**
 * T05B 待投票卡：在 T05 同一套 KookCardMessage 结构上增加 action-group。
 * 纯构造，不读配置、不发请求；最终卡仍用 buildVerdictCardMessage（无按钮）。
 */
export function buildVotingCardMessage(spec: VotingCardSpec): KookCardMessage {
  const modules: KookModule[] = [
    { type: 'header', text: { type: 'plain-text', content: truncate(spec.title, KOOK_HEADER_MAX) } },
    ...spec.lines.map((line): KookModule => ({
      type: 'section',
      text: { type: 'plain-text', content: truncate(line, 520) },
    })),
  ];
  if (spec.scoreBoard?.length) modules.push({
    type: 'section',
    text: { type: 'plain-text', content: ['五人评分与依据', ...scoreBoardLines(spec.scoreBoard)].join('\n') },
  });
  for (let i = 0; i < spec.buttons.length; i += KOOK_BUTTONS_PER_GROUP) {
    modules.push({
      type: 'action-group',
      elements: spec.buttons.slice(i, i + KOOK_BUTTONS_PER_GROUP).map((button) => ({
        type: 'button',
        theme: button.theme ?? 'primary',
        click: 'return-val',
        value: button.value,
        text: { type: 'plain-text', content: truncate(button.label, 40) },
      })),
    });
  }
  if (modules.length > KOOK_MODULES_MAX) throw new Error('KOOK 卡片模块超过 50 个上限');
  const message: KookCardMessage = [{ type: 'card', theme: spec.theme ?? 'info', size: 'lg', modules }];
  if (JSON.stringify(message).length > KOOK_CONTENT_MAX) {
    throw new Error('KOOK 卡片 content 超过 8000 字符上限');
  }
  return message;
}
