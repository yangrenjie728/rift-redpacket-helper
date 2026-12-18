/** 剪贴板 / 手动复制纯文本：与卡片读同一份锁定账单输入，不含 Token 与 KOOK 特殊标记。 */
import { playerDisplayName, type NightLedger, type VerdictCard } from '../shared';
import { formatYuan, KOOK_CONTENT_MAX, scoreBoardLines, truncate } from './cards';

export function verdictToPlainText(card: VerdictCard, options: { mode?: 'replay' | 'scenario' } = {}): string {
  const payments = card.payments.length > 0
    ? card.payments.map((payment) =>
        `  · 付款人 ${playerDisplayName(payment.payer.displayName)} → ¥${formatYuan(payment.amountYuan)} / ${payment.packetCount} 包 → 限 ${payment.eligibleRecipients.map((p) => playerDisplayName(p.displayName)).join('、')} 抢`,
      )
    : ['  · 本局免单，无红包指令（0 元）。'];
  const preview = options.mode === 'scenario' ? '演练预览' : options.mode === 'replay' ? '离线复盘' : null;
  const header = [
    preview ? `【${preview} · 仅供参考】${card.title}` : `【峡谷红包局 · 最终判决书】${card.title}`,
    `${card.resultKnown === false ? '胜负待核' : card.won ? '胜局' : '败局'} · ${preview ?? '本局唯一最终卡'}${card.algorithmVersion ? ` · ${card.algorithmVersion.toUpperCase()}` : ''}`,
    ...(card.panelNote ? [card.panelNote] : []),
    ...(card.evidenceNotice ? [`证据不足 · ${truncate(card.evidenceNotice, 480)}`] : []),
    ...(!card.roleConflict && card.scoreBoard?.length ? ['五人评分与依据', ...scoreBoardLines(card.scoreBoard)] : []),
    `核心简评：${card.summary}`,
  ];
  const tail = [
    '红包指令（付款人 / 金额 / 包数 / 限抢对象）：',
    ...payments,
    `奖池合计 ¥${formatYuan(card.totalPoolYuan)}`,
  ];
  const highlights = card.highlights.length
    ? ['名场面：', ...card.highlights.map((item) => `  · ${item.description}`)] : [];
  const full = [...header, ...highlights, ...tail].join('\n');
  if (full.length <= KOOK_CONTENT_MAX) return full;
  return [...header.map((line) => truncate(line, 500)), ...tail].join('\n');
}

export function nightLedgerToPlainText(ledger: NightLedger): string {
  const reported = ledger.players.filter((player) => player.receivedFen !== null);
  const receiptsKnown = reported.length === ledger.players.length && ledger.players.length > 0;
  const missing = ledger.players.length - reported.length;
  const partial = !receiptsKnown && reported.length > 0;
  return [
    '【峡谷红包局 · 今晚总账单（收队战报）】',
    `${ledger.wins} 胜 ${ledger.losses} 负 · 全员累计应发 ¥${formatYuan(ledger.totalPaidYuan)}（应发 ≠ 实际到账）`,
    receiptsKnown
      ? `实际到账：已录入 ${reported.length} 人`
      : partial
        ? `实际到账：已录入 ${reported.length}/${ledger.players.length} 人，还有 ${missing} 人未录入`
        : `实际到账：未录入 / 部分缺失（${reported.length}/${ledger.players.length} 人），实际到账未知`,
    receiptsKnown && ledger.biggestWinners.length > 0
      ? `🏆 今晚最大赢家：${ledger.biggestWinners.map((p) => playerDisplayName(p.displayName)).join('、')}`
      : receiptsKnown ? '🏆 今晚最大赢家：暂无' : partial
        ? `🏆 今晚最大赢家：还有 ${missing} 人没记账，补齐后揭晓`
        : '🏆 今晚最大赢家：实际到账未录入，待确认',
    ledger.topPayers.length > 0
      ? `💝 头号慈善家（按累计应发）：${ledger.topPayers.map((p) => playerDisplayName(p.displayName)).join('、')}`
      : '💝 头号慈善家：本晚无人发包',
    '全员累计应发：',
    ...ledger.players.map((p) =>
      `  · ${playerDisplayName(p.displayName)} ¥${formatYuan(p.paidYuan)}（实际到账 ${p.receivedFen === null ? '未知' : `¥${formatYuan(p.receivedFen / 100)}`}）`,
    ),
  ].join('\n');
}
