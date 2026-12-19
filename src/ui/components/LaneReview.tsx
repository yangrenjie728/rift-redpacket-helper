import { useEffect, useState } from 'react';
import { championLabel, type MatchSnapshot, type PlayerScore, type RoleQuest, type ScoredMatch } from '../../shared';
import { championName } from '../../scoring/archetypes';
import { explainScore, signed } from '../../scoring/explain';
import { laneSummary, questFor, questDifference, type QuestEdits } from '../../scoring/laning';
import { resolveMatchRoles, type RoleAssignments } from '../../scoring/roles';
import { formatMatchClock } from '../../scoring/timeline';
import { questTimes } from '../runtime/match-time';
import { ROLE_LABELS } from '../mock/adapter';

const hero = (name: string) => championLabel(championName(name));
const sources = { timeline: '时间轴', panel: '赛后面板', item: '物品变化 · 待核', review: '房主核对' };

function developmentPoints(score: PlayerScore) {
  return explainScore(score)?.items.find(i => i.key === 'laneLead' && i.counted)?.tenths;
}

const pointColor = (n: number) => n > 0 ? 'gain' : n < 0 ? 'deduction' : 'even';

export function LaneFacts({ score }: { score: PlayerScore }) {
  const lines = laneSummary(score);
  if (!lines.length) return null;
  const deaths = score.laneEvidence?.deaths ?? [];
  const lead = developmentPoints(score);
  return <div className="lane-facts">
    <strong>对线证据{deaths.length > 0 && ' · 前 14 分钟本线记录到 ' + deaths.length + ' 次阵亡'}</strong>
    {lead !== undefined && <div>对线发育 <b className={pointColor(lead)}>{signed(lead)}</b>
      <small>　10 分钟占 35%，14 分钟占 65%，缺项不补分</small></div>}
    {lines.map((line, i) => <span key={i}>{line}</span>)}
    {lead !== undefined && !score.roleQuest && <small>缺少核实过的双方任务时间，任务项未计分。对线发育已单独计入。</small>}
    {deaths.length > 8 && <span>仅列出前 8 次</span>}
    {!!deaths.length && <small>按阵亡地点统计。技能来源按敌方英雄和技能槽去重，不代表命中次数。附近阵亡只看前后 15 秒、距离 2000 内，无法单独判断失误或牺牲。</small>}
  </div>;
}

interface Props {
  snapshot: MatchSnapshot;
  scored: ScoredMatch;
  overrides?: RoleAssignments;
  edits?: QuestEdits;
  disabled: boolean;
  onChange: (playerId: string, edits: QuestEdits) => void;
  onReview?: (playerId: string) => void;
  onHold?: (value: boolean) => void;
}

function inputTime(ms?: number) { return ms === undefined ? '' : formatMatchClock(ms); }

export function LaneReview({ snapshot, scored, overrides, edits, disabled, onChange, onHold, onReview }: Props) {
  const { roles } = resolveMatchRoles(snapshot, overrides);
  const [selected, setSelected] = useState<string>();
  const [editing, setEditing] = useState<{ own: string; rival: string }>();
  const busy = !!editing;
  useEffect(() => {
    if (!busy || !onHold) return;
    onHold(true);
    return () => onHold(false);
  }, [busy, onHold]);
  const [message, setMessage] = useState('');
  if (scored.algorithmVersion !== 'v2' || snapshot.mapId !== 11 || scored.billingEligibility?.roleConflict ||
      snapshot.ourTeamKnown === false || snapshot.winningTeamKnown === false ||
      snapshot.players.some(p => p.participantIdKnown === false || p.participantId <= 0)) return null;
  const rows = scored.scores.flatMap(score => {
    const mine = snapshot.players.find(p => p.playerId === score.playerId);
    const enemy = snapshot.players.find(p => p.teamId !== snapshot.ourTeamId && roles[p.playerId] === score.role);
    if (!mine || !enemy || score.roleKnown === false) return [];
    const own = questFor(mine, score.role, snapshot.durationMs);
    const rival = questFor(enemy, score.role, snapshot.durationMs);
    const candidate = !score.roleQuest && (own?.source === 'item' || rival?.source === 'item');
    return [{ score, mine, enemy, own, rival, candidate }];
  });
  const count = rows.filter(r => r.score.roleQuest).length;
  const leads = rows.flatMap(({ score }) => {
    const points = developmentPoints(score);
    return points === undefined ? [] : [{ score, points }];
  });
  const hints = rows.filter(r => r.candidate);
  const pressure = [...rows].sort((a, b) =>
    (b.score.laneEvidence?.deaths.length ?? 0) - (a.score.laneEvidence?.deaths.length ?? 0))[0];
  const initial = hints[0] ?? pressure ?? rows[0];
  const current = rows.find(r => r.score.playerId === selected) ?? initial;
  if (!current || rows.length !== 5) return null;
  const { score, mine, enemy, own, rival } = current;
  const pair = score.roleQuest;
  const item = explainScore(score)?.items.find(i => i.key === 'roleQuest');
  const ownTime = inputTime(pair?.ownMs ?? own?.timestampMs);
  const rivalTime = inputTime(pair?.enemyMs ?? rival?.timestampMs);
  const times = editing && questTimes(editing.own, editing.rival, snapshot.durationMs);
  const source = (value?: RoleQuest['source'] | 'review') => value ? sources[value] : '未读取';
  function commit(undo = false) {
    if (disabled || (!times && !undo)) return;
    const next = new Map(edits);
    if (!undo && times) next.set(mine.playerId, {
      matchId: snapshot.matchId, opponentId: enemy.playerId, role: score.role, ...times,
    });
    else next.delete(mine.playerId);
    onChange(mine.playerId, next);
    setMessage(undo ? '已恢复原始记录' : '已重新算分');
    setEditing(undefined);
  }
  const deaths = pressure?.score.laneEvidence?.deaths.length ?? 0;
  return <section className="card quest-panel" aria-label="分线任务与对线">
    <div className="spread">
      <h2>分线任务 <span className="fine-print">{count}/5 路已核对</span></h2>
      <button type="button" className="btn small secondary" aria-expanded={!!selected}
        onClick={() => { setEditing(undefined); setMessage(''); setSelected(selected ? undefined : initial?.score.playerId); }}>
        {selected ? '收起' : '核对时间'}</button>
    </div>
    {!selected && <>
      <p className="fine-print">{hints.length ? hints.map(r => ROLE_LABELS[r.score.role]).join('、') + '有待核时间。' : ''}
        {count < 5 ? '缺时间只跳过任务项，可按回放补录。' : '同位置完成越早越有利，单项最多约 4 分。'}</p>
      {leads.length > 0 && <div className="lane-leads">
        <b>对线发育</b>
        {leads.map(({ score: row, points }) => <button type="button" key={row.role}
          aria-label={'查看' + ROLE_LABELS[row.role] + '对线发育 ' + signed(points)}
          onClick={() => { setSelected(row.playerId); setMessage(''); }}>
          {ROLE_LABELS[row.role]} <strong className={pointColor(points)}>{signed(points)}</strong> ›
        </button>)}
      </div>}
      {pressure && deaths >= 2 && <button type="button" className="lane-alert"
        onClick={() => setSelected(pressure.score.playerId)}>
        {hero(pressure.mine.champion)} · 前 14 分钟本线阵亡 {deaths} 次　看对位差 ›
      </button>}
    </>}
    {selected && <>
      <div className="quest-roles" aria-label="切换分路">{rows.map(r =>
        <button type="button" disabled={busy} key={r.score.role} aria-pressed={r.score === score}
          onClick={() => { setSelected(r.score.playerId); setMessage(''); }}>
          {ROLE_LABELS[r.score.role]}<small>{r.score.roleQuest ? '已核对' : r.candidate ? '待核' : '缺时间'}</small>
        </button>)}</div>
      <div className="quest-pair">
        {(['own', 'rival'] as const).map(side => {
          const ours = side === 'own';
          const label = ours ? '我方' : '敌方';
          return <div key={side}>
            <b>{label} · {hero(ours ? mine.champion : enemy.champion)}</b>
            {editing ? <input placeholder="分:秒" aria-label={label + '任务完成时间'} maxLength={6} disabled={disabled}
              value={editing[side]} onChange={e => setEditing({ ...editing, [side]: e.target.value })} />
              : <strong>{(ours ? ownTime : rivalTime) || '—'}</strong>}
            <small>{source(ours ? pair?.ownSource ?? own?.source : pair?.enemySource ?? rival?.source)}</small>
          </div>;
        })}
      </div>
      {pair && item && <strong className={item.tenths > 0 ? 'gain' : item.tenths < 0 ? 'deduction' : ''}>
        计分 {signed(item.tenths)} · {questDifference(pair)}
      </strong>}
      {!editing && message && <span className="fine-print" role="status">{message}</span>}
      {editing ? <>
        <p className="fine-print">按对局时钟填双方完成时间，范围 03:00 至 {formatMatchClock(snapshot.durationMs)}。请用回放核实物品变化，未完成请取消。</p>
        {editing.own && editing.rival && !times && <p className="deduction" role="alert">请检查分秒格式和对局时长，例如 12:08。</p>}
      </> : !pair && <span className="fine-print">仅比较相同位置。物品变化需核对，单方时间和未完成均不加减分。</span>}
      {score.review && <span className="fine-print">调整时间会清除这名队友已采纳的 AI 复核分。</span>}
      <div className="actions">
        {editing ? <>
          <button className="btn small primary" disabled={disabled || !times} onClick={() => commit()}>确认双方时间</button>
          <button className="btn small secondary" onClick={() => setEditing(undefined)}>取消修改</button>
        </> : <>
          <button className="btn small secondary" disabled={disabled}
            onClick={() => { setEditing({ own: ownTime, rival: rivalTime }); setMessage(''); }}>
            {current.candidate ? '核实物品时间' : pair ? '修正时间' : '补录双方时间'}</button>
          {edits?.has(mine.playerId) && <button className="btn small quiet" disabled={disabled} onClick={() => commit(true)}>恢复原始记录</button>}
          {onReview && <button className="btn small quiet" onClick={() => onReview(mine.playerId)}>复核这一路的录像 ›</button>}
        </>}
      </div>
      <LaneFacts score={score} />
      <p className="fine-print">任务相差 30 秒内不加减分，差 3 分 30 秒到顶，单项最多约 4 分。阵亡地点和搭档的发育差只供复核。</p>
    </>}
  </section>;
}
