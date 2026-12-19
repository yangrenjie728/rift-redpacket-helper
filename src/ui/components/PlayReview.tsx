import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { championName } from '../../scoring/archetypes';
import { championLabel, distinguishPlayer, type MatchSnapshot, type PlayAdjustment, type PlayerScore, type ScoredMatch } from '../../shared';
import { BAND_SUMMARY, scoreBand } from '../../billing/bands';
import { ROLE_LABELS } from '../mock/adapter';
import { buildPlayContext, parseJudgment, reviewTimeline } from '../runtime/play-context';
import { encodeEvidence } from '../runtime/replay-evidence';
import { ReplayClip, type Evidence } from './ReplayClip';
import { LaneFacts } from './LaneReview';
import './PlayReview.css';

interface Props {
  snapshot: MatchSnapshot;
  scored: ScoredMatch;
  onChange: (playerId: string, adjustment: PlayAdjustment | null) => void;
  disabled?: boolean;
  active: boolean;
  onHold?: (waiting: boolean) => void;
}

const deltaLabel = (delta: number) => (delta > 0 ? '+' : '') + delta;
const scoreLabel = (value: number) => value.toFixed(1) + ' · ' + scoreBand(value).label;

// Do not surface arbitrary command output, provider errors or the submitted note.
const nativeMessages = new Set([
  '未找到 Codex。请安装 Codex 桌面版或 CLI 并登录后重试。',
  'Codex 判分失败，请检查登录状态、网络与可用额度后重试。',
  'AI 返回的判分格式不正确，请重试。',
  '复盘资料不符合要求，请检查对局和补充内容，移除个人信息与密钥。',
  '无法创建 AI 判分临时文件，请检查临时目录权限。',
  '无法启动 Codex，请检查安装与权限。',
  '已有一条复盘正在判分，请稍候。',
  'AI 判分超时，请检查网络后重试。',
  '请使用不超过 6 MB、宽高各不超过 3200 像素的 PNG 截图。',
]);

export function PlayReview({ snapshot, scored, onChange, disabled, active, onHold, selected, onSelect }: Props & {
  selected?: string;
  onSelect: (playerId: string) => void;
}) {
  const score = scored.scores.find(s => s.playerId === selected) ??
    scored.scores.find(s => s.deathRisk?.limited) ?? scored.scores[0];
  if (!score) return null;

  return <section className="card play-review" aria-label="AI 判分">
    <div className="spread">
      <h2>AI 判分</h2>
      <span className="fine-print">每人最多 ±15 分 · 房主确认后生效</span>
    </div>
    <select aria-label="选择复盘队友" value={score.playerId} onChange={e => onSelect(e.target.value)}>
      {scored.scores.map(s => {
        const hero = snapshot.players.find(p => p.playerId === s.playerId)?.champion;
        return <option key={s.playerId} value={s.playerId}>
          {s.roleKnown === false ? '分路待定' : ROLE_LABELS[s.role]} · {hero && championLabel(championName(hero))} · {distinguishPlayer(s, scored.scores)}
          {s.review && '（已采纳 ' + deltaLabel(s.review.delta) + '）'}
        </option>;
      })}
    </select>
    <ReviewEditor key={JSON.stringify([snapshot.matchId, score.playerId, score.role, score.normalizedScore, score.review, disabled])}
      snapshot={snapshot} score={score} onChange={onChange} disabled={disabled} active={active} onHold={onHold} />
  </section>;
}

function ReviewEditor({ snapshot, score, onChange, disabled, active, onHold }: Omit<Props, 'scored'> & { score: PlayerScore }) {
  const [note, setNote] = useState('');
  const [evidence, setEvidence] = useState<Evidence>({ frames: [], approved: false });
  const hasFrames = evidence.frames.length > 0;
  const canSend = hasFrames ? evidence.approved : !!note.trim();
  const [pending, setPending] = useState(false);
  const [answer, setAnswer] = useState<ReturnType<typeof parseJudgment> | null>(null);
  const [error, setError] = useState('');
  const request = useRef(0);
  const waiting = pending || answer?.needsReview === false;
  useEffect(() => {
    if (!onHold || !waiting) return;
    onHold(true);
    return () => onHold(false);
  }, [onHold, waiting]);
  const player = snapshot.players.find(p => p.playerId === score.playerId);
  if (!player) return <p className="fine-print">缺少对应战绩，暂时无法判分。</p>;
  const timeline = reviewTimeline(snapshot, player);
  const base = Number((score.normalizedScore - (score.review?.delta ?? 0)).toFixed(1));
  const next = Number((base + (answer?.delta ?? 0)).toFixed(1));

  // The keyed editor isolates matches and players. Invalidate even if a note is edited back.
  function reset() {
    request.current++;
    setAnswer(null);
    setPending(false);
    setError('');
  }

  async function judge() {
    if (disabled || pending || !canSend || !active) return;
    reset();
    const ticket = request.current;
    let context, image;
    try {
      context = buildPlayContext(snapshot, score, note.trim() || '请依据附图核对所选英雄的操作和结果，画面不足请提出具体补充要求。');
      if (hasFrames) image = encodeEvidence(evidence.frames, snapshot.durationMs, evidence.approved);
    } catch (e) {
      setError(e instanceof Error && !(e instanceof DOMException) ? e.message : '请检查复盘内容。');
      return;
    }
    setPending(true);
    try {
      const result = await invoke('judge_play', {
        context: JSON.stringify({ ...context, frameTimesMs: image?.frameTimesMs }), pngBase64: image?.pngBase64 ?? null,
      });
      if (ticket === request.current) setAnswer(parseJudgment(result));
    } catch (e) {
      if (ticket === request.current) {
        setError(typeof e === 'string' && nativeMessages.has(e)
          ? e : '未获取有效建议，分数保持不变。请检查本机 Codex 登录状态和网络后重试。');
      }
    } finally {
      if (ticket === request.current) setPending(false);
    }
  }

  function apply(adjustment: PlayAdjustment | null) {
    if (disabled) return;
    reset();
    onChange(score.playerId, adjustment);
  }

  return <>
    <div className="spread play-baseline">
      <strong>自动评分 {scoreLabel(base)}</strong>
      {score.review && <button className="btn secondary small" type="button" disabled={disabled}
        onClick={() => apply(null)}>撤销调整</button>}
    </div>
    {score.deathRisk && <div className="banner amber">
      <strong>这 {player.stats.deaths} 次阵亡中有有效牺牲吗？</strong>
      <p>请补充时间、主动做了什么、保住了谁或换到了什么。阵亡次数已计入自动分，AI 只评新增的操作和影响。</p>
      {score.deathRisk.limited && <p>115 分上限只约束自动分，采纳的调整另计。</p>}
    </div>}
    {score.review && <div className="play-result">
      <strong>已采纳 {deltaLabel(score.review.delta)} 分 · 当前 {scoreLabel(score.normalizedScore)}</strong>
      <p>{score.review.reason}</p>
      <span className="fine-print">再次采纳会替换本次调整，分数不叠加。</span>
    </div>}
    <LaneFacts score={score} />
    {timeline.events.length ? <div className="play-evidence">
      <span className="fine-print">时间线记录 · 击杀 / 阵亡 / 助攻{timeline.partial && '（仅部分记录）'}</span>
      <div className="play-stages">
        {timeline.periods.map(p => <span key={p}>{p}</span>)}
      </div>
      <details>
        <summary>查看参战与资源时间点</summary>
        <ul>{timeline.events.map((event, i) => <li key={i}>{event}</li>)}</ul>
      </details>
    </div> : <div className="fine-print">没有可核对的参战时间线。赛后可用录像或文字补充具体行为和结果。</div>}
    {disabled ? <div className="fine-print">游戏进行中，暂时无法判分。</div> : <>
      <ReplayClip score={score} durationMs={snapshot.durationMs} active={active} busy={pending}
        value={evidence} onChange={next => { reset(); setEvidence(next); }} />
      <label className="play-note">
        <span className="spread"><b>补充关键表现</b><span className="fine-print">{note.length}/500</span></span>
        <textarea rows={3} maxLength={500} value={note} onChange={e => { reset(); setNote(e.target.value); }}
          placeholder={score.deathRisk ? '例如，24 分钟替残血打野挡住关键技能，自己阵亡，打野存活并抢到大龙。'
            : '例如，18 分钟大招击飞三人，掩护 AD 撤退。31 分钟独自追击阵亡，随后对方拿到大龙。'} />
      </label>
      <div className="spread play-submit">
        <span className="fine-print">发送给已登录的 Codex 的内容包括该队友的脱敏战绩、对线和时间轴摘要、保护数据、补充文字{hasFrames && '及所选 ' + evidence.frames.length + ' 帧画面'}。请用英雄名，勿填姓名、账号或密钥。</span>
        <button type="button" className="btn primary" disabled={!canSend || pending} onClick={judge}>
          {pending ? '判分中…' : hasFrames ? '发送选中帧，请 AI 判分' : '请 AI 判分'}
        </button>
      </div>
      {error && <div className="deduction" role="alert">{error}</div>}
      {answer && <div className="play-result" role="status">
        {answer.needsReview ? <strong>需要补充细节 · 暂不改分</strong> : <>
          <strong>建议 <span className={answer.delta > 0 ? 'gain' : answer.delta < 0 ? 'deduction' : ''}>
            {deltaLabel(answer.delta)} 分</span> · 采纳后 {scoreLabel(next)}</strong>
          <span className="fine-print">{BAND_SUMMARY}败局优先公审未免死的最低分突破口，须全票通过。</span>
        </>}
        <p>{answer.reason}</p>
        <div className="actions">
          {!answer.needsReview && <button type="button" className="btn primary small"
            onClick={() => apply({ delta: answer.delta, reason: answer.reason })}>确认采纳</button>}
          <button type="button" className="btn secondary small" onClick={reset}>{answer.needsReview ? '知道了' : '暂不采纳'}</button>
        </div>
      </div>}
    </>}
  </>;
}
