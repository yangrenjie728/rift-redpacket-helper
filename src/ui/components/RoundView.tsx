import { useId, useState, type ReactNode } from 'react';
import { explainScore, signed } from '../../scoring/explain';
import { resolveArbitration } from '../../billing';
import { wechatBallot } from '../../notifier/wechat';
import { ScoreDetails, tone } from './ScoreDetails';
import { CopyText } from './CopyText';
import { resolveMatchRoles } from '../../scoring/roles';
import { RoleFields } from './RolePicker';
import { championLabel, ROLES, type ArbitrationDecision, type MatchSnapshot, type PlayerScore, type Role, type ScoredMatch, type VerdictCard } from '../../shared';
import type { BillingDraft } from '../../billing';
import type { VotingState } from '../../notifier';
import { scoreBand } from '../../billing/bands';
import type { ActiveRound } from '../runtime/session';

export const SHORT_ROLE: Record<Role, string> = { TOP: '上', JUNGLE: '野', MIDDLE: '中', BOTTOM: '下', UTILITY: '辅' };

const titles = {
  peaceful: '太平局', carry: '带飞局', atonement: '战犯赎罪局', offset: '功过相抵局',
  effort: '尽力局', fuse: '连跪熔断', manual: '待确认',
} satisfies Record<VerdictCard['kind'], string>;

export function verdictHeading(card: VerdictCard, preview: boolean) {
  if (card.roleConflict) return preview ? '分路待确认' : '分路未核实 · 0 元免单';
  if (card.evidenceNotice) return '证据不足 · 0 元免单';
  const pool = card.totalPoolYuan;
  return titles[card.kind] + ' · ' + (pool ? (preview ? '参考奖池 ¥' : '奖池 ¥') + pool : '0 元免单');
}

export function VerdictSummary({ card, preview, children }: { card: VerdictCard; preview: boolean; children?: ReactNode }) {
  return <section className={'card verdict tone-' + card.kind} aria-label="裁决与红包">
    <div className="spread">
      <h1 tabIndex={-1}>{verdictHeading(card, preview)}</h1>
      <span className={'pill ' + (card.resultKnown === false ? '' : card.won ? 'win' : 'loss')}>
        {card.resultKnown === false ? '胜负待核' : card.won ? '胜' : '负'}
      </span>
    </div>
    <p>{card.roleConflict ? (preview ? '校正双方分路后可重新试算。' : '本局未确认双方分路，已按 0 元锁单。') : card.summary}</p>
    {card.evidenceNotice && !card.roleConflict && <p className="muted">{card.evidenceNotice}</p>}
    {card.payments.length > 0 && <ul className="payment-list">
      {card.payments.map((pay) => <li key={pay.payer.playerId}>
        <strong>{pay.payer.displayName} {preview ? '模拟发' : '发'}</strong><b>共 ¥{pay.amountYuan} · {pay.packetCount} 个包</b>
        <span>限 {pay.eligibleRecipients.map((p) => p.displayName).join('、')} 抢</span>
      </li>)}
    </ul>}
    {children}
    {card.panelNote && <p className="fine-print">{card.panelNote}</p>}
    {card.highlights.length > 0 && <details className="highlights"><summary>本局名场面</summary>
      <ul>{card.highlights.map((h, i) => <li key={i}>{h.description}</li>)}</ul>
    </details>}
  </section>;
}

export function SimulationControls({ draft, decision, onChange }: {
  draft: BillingDraft; decision: ArbitrationDecision; onChange: (decision: ArbitrationDecision) => void;
}) {
  const request = draft.request;
  if (!request) return null;
  return <label className="simulation"><input type="checkbox" checked={decision.kind === 'unanimousApproval'}
    onChange={(event) => onChange(event.target.checked ? { kind: 'unanimousApproval' } : { kind: 'useDefault' })} />模拟全票通过</label>;
}

export function formatArbitrationClock(seconds: number): string {
  return [Math.floor(seconds / 60), seconds % 60].map((part) => String(part).padStart(2, '0')).join(':');
}

export function ArbitrationCard({ round, allowHost, vote, onDecide }: {
  round: ActiveRound; allowHost: boolean; vote: VotingState | null; onDecide: (decision: ArbitrationDecision) => void;
}) {
  const request = round.draft.request;
  if (!request) return null;
  const time = formatArbitrationClock(round.secondsLeft);
  const proposal = resolveArbitration(round.draft, { kind: 'unanimousApproval' });
  return <section className="card arbitration" aria-label={'第 ' + round.index + ' 局仲裁'}>
    <div className="spread">
      <span className="pill amber">第 {round.index} 局仲裁中</span><b className="clock">{time}</b>
    </div>
    <div className="count-track" aria-hidden="true"><div style={{ transform: 'scaleX(' + round.secondsLeft / 300 + ')' }} /></div>
    <h1 tabIndex={-1}>{request.subject.displayName + (request.verdict === 'atonement' ? ' 需要发赎罪包吗？' : ' 可以收安慰包吗？')}</h1>
    <p role="status">{vote?.phase === 'channel'
      ? '群里正在投票 · 已投 ' + vote.votes.length + '/4'
      : allowHost ? '复制到微信群征求意见，再按回复确认。' : '正在连接群投票…'}</p>
    <div className="proposal">
      <p>其余 4 人全票通过 · ¥{proposal.totalPoolYuan}　未全票或超时 · ¥0</p>
      {proposal.payments.map(p => <p key={p.payer.playerId} className="fine-print">
        {p.payer.displayName} 发 ¥{p.amountYuan}（{p.packetCount} 个包） → {p.eligibleRecipients.map(r => r.displayName).join('、')}</p>)}
      {allowHost && <div className="actions"><CopyText label="复制微信投票" deadlineMs={round.draft.deadlineMs ?? undefined} text={wechatBallot(round.draft, round.index)} /></div>}
    </div>
    <div className="actions">
      <button className="btn primary" disabled={!allowHost}
        onClick={() => onDecide({ kind: 'unanimousApproval' })}>4 人全票通过</button>
      <button className="btn secondary" disabled={!allowHost} onClick={() => onDecide({ kind: 'useDefault' })}>本局免单</button>
    </div>
  </section>;
}

export function ScoreBoard({ scored, snapshot, overrides, onOverride, onEditRoles, onReview, rolesDisabled, previousScores, card, preview, context = '单局评分' }: {
  scored: ScoredMatch; snapshot?: MatchSnapshot; overrides?: Partial<Record<string, Role>>;
  onOverride?: (value: Partial<Record<string, Role>>) => void;
  onEditRoles?: () => void;
  onReview?: (playerId: string) => void;
  rolesDisabled?: boolean;
  previousScores?: PlayerScore[]; card?: VerdictCard; preview?: boolean; context?: string;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const labelId = useId();
  const canEdit = Boolean(snapshot && onOverride);
  const conflict = scored.billingEligibility?.roleConflict;
  const scores = [...scored.scores].sort((a, b) => position(a) - position(b));
  function position(score: PlayerScore) { return score.roleKnown === false ? ROLES.length : ROLES.indexOf(score.role); }

  return <section className="card scores" aria-label="五人公平评分">
    <div className="spread">
      <h2>五人公平评分 <small>{conflict ? '待确认分路' : '自动分队内均分 100'}</small></h2>
      {onEditRoles && <button className="btn small secondary" disabled={rolesDisabled}
        onClick={onEditRoles}>{conflict ? '确认分路' : '调整分路'}</button>}
      {canEdit && <button className="btn small secondary" disabled={rolesDisabled} aria-controls={labelId} aria-expanded={editing}
        onClick={() => setEditing(!editing)}>{editing ? '收起分路校正' : '校正分路试算'}</button>}
    </div>
    {conflict && <p className="banner amber role-warning" role="status">
      {canEdit || onEditRoles ? '双方分路未齐，确认后再显示评分。' : '双方分路未核实，本局免单。'}
    </p>}
    {editing && snapshot && onOverride && <div id={labelId}>
      <RoleFields snapshot={snapshot} disabled={rolesDisabled} roles={resolveMatchRoles(snapshot, overrides).roles} onChange={onOverride} />
      <button className="btn small secondary" disabled={rolesDisabled} onClick={() => onOverride({})}>还原默认</button>
    </div>}
    <div className="score-list">
      {scores.map((player, i) => {
        const band = scoreBand(player.normalizedScore);
        const previous = previousScores?.find((score) => score.playerId === player.playerId);
        const expanded = open === player.playerId;
        const e = conflict ? null : explainScore(player);
        const pay = card?.payments.find(p => p.payer.playerId === player.playerId);
        const status = card?.evidenceNotice ? '仅供复盘'
          : pay ? (preview ? '模拟 ¥' : '应发 ¥') + pay.amountYuan
          : card?.payments.some(p => p.eligibleRecipients.some(r => r.playerId === player.playerId)) ? preview ? '模拟可抢' : '可抢红包'
          : '';
        const stat = snapshot?.players.find(p => p.playerId === player.playerId)?.stats;
        const detailId = labelId + '-player-' + i;
        return <div className={'score-row score-' + (conflict || player.roleKnown === false ? 'safe' : band.tone)} key={player.playerId}>
          <button className="score-toggle" type="button" aria-expanded={expanded} aria-controls={detailId}
            onClick={() => setOpen(expanded ? null : player.playerId)}>
            <span className="position">{player.roleKnown === false ? '待' : SHORT_ROLE[player.role]}</span>
            <span className="player-copy">
              <span className="player-heading"><strong>{player.displayName}</strong>
                {player.champion && <span>{championLabel(player.champion)}</span>}{player.archetype && <span className="specialty">{player.archetype}</span>}</span>
              {stat && !stat.missingKda?.length && <span className="kda" aria-label="击杀 / 阵亡 / 助攻">{stat.kills} / {stat.deaths} / {stat.assists}</span>}
              {e?.main.length ? <span className="impacts">{e.main.map(item => <span className={tone(item.tenths)} key={item.key}>
                {item.label} <b>{signed(item.tenths)}</b></span>)}</span> : <span className="reason">{conflict || player.roleKnown === false
                ? '待确认分路后查看加扣分' : player.reasons?.slice(0, 2).join(' · ') || '查看本局表现'}</span>}
              {player.isolatedDeathAtMs !== null && <span className="reason">{player.reasons?.find(r => r.includes('脱节')) ?? '终局孤身脱节'}</span>}
            </span>
            <span className="score-readout">
              <b>{conflict ? '—' : player.normalizedScore.toFixed(1)}</b>
              {!conflict && player.deathRisk?.limited && <span className="death-limit">自动分≤115</span>}
              {!conflict && player.review && <span className={tone(player.review.delta)}>AI 复核 {signed(player.review.delta * 10)}</span>}
              {!conflict && previous && <span>旧版 {previous.normalizedScore.toFixed(1)}</span>}
              <span>{conflict || player.roleKnown === false ? '分路待确认' : status || band.label}</span>
              {player.hasImmunity && <span className="gain">高光免死</span>}
            </span>
            <span className="chevron" aria-hidden="true">⌄</span>
          </button>
          <div className={'score-detail ' + (expanded ? 'expanded' : '')} id={detailId} aria-hidden={!expanded} inert={!expanded}>
            <div>
              {expanded && onReview && <button className="btn small secondary" type="button" onClick={() => onReview(player.playerId)}>
                用 AI 复核这名队友 ›</button>}
              {player.protection && <p className="fine-print">
                {player.protection.reviewed ? '含房主补录' : '战绩面板'} · 队友治疗 {player.protection.healing ?? '未知'} · 队友护盾 {player.protection.shielding ?? '未知'} · 合计 {player.protection.total ?? '待补齐'}
              </p>}
              {player.review && <p className="fine-print">房主已采纳 · AI 复核 {signed(player.review.delta * 10)}　{player.review.reason}</p>}
              {e ? <ScoreDetails player={player} explanation={e} context={context} />
                : <p className="muted">{conflict || player.roleKnown === false ? '确认双方分路后才能比较表现。' : '这份记录只有分数和简评。'}</p>}
            </div>
          </div>
        </div>;
      })}
    </div>
  </section>;
}
