import { resolveArbitration, type BillingDraft } from '../billing';
import { BREAKTHROUGH_BELOW, PAYER_BELOW, RECEIVER_ABOVE } from '../billing/bands';
import { scoreHighlights } from '../scoring/explain';
import { formatMatchClock } from '../scoring/timeline';
import { playerDisplayName, type MatchPlayerRef, type PlayerScore, type VerdictCard } from '../shared';
import { truncate } from './cards';

const roles = { TOP: '上单', JUNGLE: '打野', MIDDLE: '中单', BOTTOM: 'AD', UTILITY: '辅助' };

function role(player: PlayerScore) {
  return player.roleKnown === false ? '分路待核' : roles[player.role];
}

function nickname(player: MatchPlayerRef) {
  return playerDisplayName(player.displayName) || '未命名';
}

// 同名（包括显示时截短后同名）时靠分路辨认，不把账号 ID 贴到群里。
function namesFor(card: VerdictCard) {
  const board = card.scoreBoard ?? [];
  const refs = [...board, ...card.payments.flatMap(p => [p.payer, ...p.eligibleRecipients])];
  const players = [...new Map(refs.map(p => [p.playerId, p])).values()];
  return (player: MatchPlayerRef) => {
    const name = nickname(player);
    const same = players.filter(p => nickname(p) === name);
    if (same.length < 2) return name;
    const score = board.find(p => p.playerId === player.playerId);
    return score ? `${role(score)} ${name}` : `${name}#${same.findIndex(p => p.playerId === player.playerId) + 1}`;
  };
}

function scoreLine(p: PlayerScore) {
  const highlights = scoreHighlights(p);
  const reason = highlights.join('，') || (!p.dimensions?.length && p.reasons?.length
    ? truncate(p.reasons.join('，'), 26) : '');
  return [role(p), nickname(p), `${p.normalizedScore.toFixed(1)}分`, p.hasImmunity && '高光免死', reason]
    .filter(Boolean).join(' ');
}

function payments(card: VerdictCard, name: ReturnType<typeof namesFor>, action: '发' | '模拟' | '拟发') {
  return card.payments.map(p => {
    const who = p.eligibleRecipients.map(name).join('、');
    return `${name(p.payer)} ${action}${p.amountYuan}元（${p.packetCount}个包），仅${who}能抢`;
  });
}

function reasonFor(card: VerdictCard) {
  if (card.evidenceNotice) return `证据不足，${truncate(card.evidenceNotice, 90)}`;
  if (card.kind === 'fuse') return '连跪熔断，赢一局后恢复';
  if (card.kind === 'peaceful' && card.scoreBoard?.length === 5) {
    const scores = card.scoreBoard;
    const highest = Math.max(...scores.map(p => p.normalizedScore));
    if (highest <= RECEIVER_ABOVE) return `最高 ${highest.toFixed(1)} 分，没人超过 ${RECEIVER_ABOVE} 分收款线`;
    if (scores.every(p => p.normalizedScore >= PAYER_BELOW)) return `没人低于 ${PAYER_BELOW} 分付款线`;
    if (scores.every(p => p.normalizedScore >= PAYER_BELOW || p.hasImmunity)) return `低于 ${PAYER_BELOW} 分的队友均已高光免死`;
  }
  if (!card.payments.length) return truncate(card.summary, 90);
  if (card.kind === 'atonement' || card.kind === 'offset') return '其余 4 人全票通过';
  if (card.kind === 'carry') return `低于 ${BREAKTHROUGH_BELOW} 分为突破口，${BREAKTHROUGH_BELOW} 至不足 ${PAYER_BELOW} 分为微躺，超过 ${RECEIVER_ABOVE} 分可抢`;
  return '';
}

function result(card: VerdictCard) {
  return card.resultKnown === false ? '胜负待核' : card.won ? '胜局' : '败局';
}

export function wechatReport(card: VerdictCard, options: { mode?: 'replay' | 'scenario'; round?: number } = {}): string {
  const preview = options.mode === 'replay' ? '离线复盘' : options.mode === 'scenario' ? '演练' : '';
  const round = options.round ? `第${options.round}局 · ` : '';
  const name = namesFor(card);
  const amount = card.totalPoolYuan ? `共${card.totalPoolYuan}元` : '0元免单';
  return [
    preview && `【${preview} · 仅供参考，不发包】`,
    `${round}${result(card)} · ${preview ? '模拟' : ''}${amount}`,
    ...payments(card, name, preview ? '模拟' : '发'),
    reasonFor(card),
    card.panelNote && truncate(card.panelNote, 90),
    !card.roleConflict && card.scoreBoard?.some(p => p.projection) && '五人评分 · 只列主要加扣项',
    ...(card.scoreBoard ?? []).map(p => card.roleConflict ? role(p) + ' ' + nickname(p) : scoreLine(p)),
  ].filter(Boolean).join('\n');
}

export function wechatBallot(draft: BillingDraft, round: number): string {
  const { request, deadlineMs } = draft;
  if (draft.previewOnly) return '离线复盘，仅供参考，不投票、不发包';
  if (!request || deadlineMs === null || draft.lockedCard) return '本局无需投票';
  const deadline = new Date(deadlineMs).toTimeString().slice(0, 8);
  const card = resolveArbitration(draft, { kind: 'unanimousApproval' });
  const name = namesFor(card);
  const scores = card.scoreBoard ?? draft.scored.scores;
  const lines = [`第${round}局 · ${result(card)} · 待定，先别发包`, `${deadline} 截止，房主按群里回复记录`];
  const subject = scores.find(p => p.playerId === request.subject.playerId);
  const why = subject && subject.normalizedScore < BREAKTHROUGH_BELOW ? `低于 ${BREAKTHROUGH_BELOW} 分`
    : subject?.isolatedDeathAtMs != null ? `${formatMatchClock(subject.isolatedDeathAtMs)} 孤身脱节阵亡` : '';
  const immune = request.verdict === 'offset' ? scores.filter(p => p.hasImmunity) : [];
  lines.push(
    subject ? scoreLine(subject) : name(request.subject),
    why,
    `${name(request.subject)} 不投票，其他 4 人请各回“同意”或“不同意”`,
    immune.length ? `${immune.map(name).join('、')} 高光免死，仍需投票` : '',
    card.totalPoolYuan ? `4/4 全票才发${request.verdict === 'offset' ? '安慰包' : '赎罪包'}，共${card.totalPoolYuan}元。到点未全票就 0 元免单`
      : `到点未全票就 0 元免单。即使全票也不发包（${immune.length === 4 ? '四人均免死' : '本档为 0 元'}）`,
    ...payments(card, name, '拟发'),
  );
  if (card.panelNote) lines.push(truncate(card.panelNote, 90));
  return lines.filter(Boolean).join('\n');
}
