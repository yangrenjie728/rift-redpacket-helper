import { useEffect, useState } from 'react';
import { championName } from '../../scoring/archetypes';
import { protectionRoles, protectionTotal, withProtection, type ProtectionEdits } from '../../scoring/protection';
import { championLabel, type MatchSnapshot, type Role } from '../../shared';
import { canEnter, confirmDraft, draftFor, enterSuggestions } from '../runtime/protection-input';
import { ProtectionImage } from './ProtectionImage';
import './ProtectionReview.css';

const EMPTY: ProtectionEdits = new Map();
interface Props {
  snapshot: MatchSnapshot;
  value?: ProtectionEdits;
  overrides?: Partial<Record<string, Role>>;
  rolesPending?: boolean;
  onChange: (next: ProtectionEdits) => void;
  onHold?: (editing: boolean) => void;
  desktop: boolean;
  disabled: boolean;
}

export function ProtectionReview({ snapshot, value = EMPTY, overrides, rolesPending, onChange, onHold, desktop, disabled }: Props) {
  const [editing, setEditing] = useState(false);
  const [imageActive, setImageActive] = useState(false);
  const [error, setError] = useState('');
  const { players, ourTeamId } = snapshot;
  const [draft, setDraft] = useState(() => draftFor(players, value));
  const supports = protectionRoles(snapshot, overrides);
  const names = players.map(p => (p.teamId === ourTeamId ? '我方' : '敌方') + ' · ' +
    championLabel(championName(p.champion)) + ' · ' + p.displayName);
  const relevant = players.filter(p => supports.has(p.playerId));
  const known = relevant.filter(p => protectionTotal(withProtection(p, value.get(p.playerId)).stats) !== null);
  const available = players.some(p => canEnter(p, 'healing') || canEnter(p, 'shielding'));
  const order = players.map((_, i) => i).sort((a, b) =>
    Number(supports.has(players[b]!.playerId)) - Number(supports.has(players[a]!.playerId)) ||
    Number(players[b]!.teamId === ourTeamId) - Number(players[a]!.teamId === ourTeamId));
  useEffect(() => {
    if (!editing || !available || !onHold) return;
    onHold(true);
    return () => onHold(false);
  }, [editing, available, onHold]);

  function close() {
    setEditing(false);
    setImageActive(false);
    setError('');
  }
  function save() {
    try {
      const next = confirmDraft(players, draft);
      onChange(next);
      close();
    } catch (e) { setError((e as Error).message); }
  }
  return <section className="card protection-panel" aria-label="队友治疗与护盾">
    <div className="spread">
      <h2>队友治疗与护盾</h2>
      <button type="button" className="btn secondary small" disabled={disabled} aria-expanded={editing}
        onClick={() => {
          if (editing) close();
          else { setDraft(draftFor(players, value)); setEditing(true); }
        }}>{editing ? (available ? '取消' : '收起') : !available ? '查看' : value.size ? '修改补录' : '补录'}</button>
    </div>
    <p className="fine-print">{rolesPending ? '确认分路后再核对保护专长。已补录的数据会跟随选手保留。'
      : relevant.length ? '保护软辅已核对 ' + known.length + '/' + relevant.length +
      ' 人。' + (known.length === relevant.length ? '保护总量已纳入专长评分。' : relevant.length === 1
        ? (desktop ? '可手填或用截图补齐这名软辅的数据。' : '可手动补齐这名软辅的数据。') : '请补齐双方软辅的数据，再核对保护分。')
      : '本局没有识别到保护软辅，数值仅供复盘。'}</p>
    {!rolesPending && known.map(p => {
      const stats = withProtection(p, value.get(p.playerId)).stats;
      return <p className="protection-total" key={p.playerId}>{p.teamId === ourTeamId ? '我方' : '敌方'} {championLabel(championName(p.champion))}
        {value.has(p.playerId) ? ' · 含补录' : ' · 自动'}　{protectionTotal(stats)} 点</p>;
    })}
    {editing && !disabled && <>
      {desktop && available && <ProtectionImage players={players} names={names} onActive={setImageActive}
        onFill={rows => setDraft(enterSuggestions(draft, rows, players))} />}
      <p className="fine-print">只填给队友的治疗和实际抵挡伤害的护盾量。空白表示未知，确认没有才填 0。已读取的数据不可改。</p>
      <div className="protection-line fine-print"><span>英雄</span><span>队友治疗</span><span>队友护盾</span></div>
      {order.map(i => {
        const p = players[i]!;
        const hero = championLabel(championName(p.champion));
        const combined = protectionTotal(p.stats);
        return <div className="protection-line" key={i}>
          <div title={names[i]}><strong>{hero}</strong>
            <small>{p.teamId === ourTeamId ? '我方' : '敌方'}{supports.has(p.playerId) ? ' · 软辅' : ''} · {p.displayName}</small>
            {combined !== null && (p.stats.allyHealing === null || p.stats.allyShielding === null)
              && <small>自动合计 {combined}</small>}</div>
          {(['healing', 'shielding'] as const).map(k => canEnter(p, k)
            ? <input key={k} inputMode="numeric" autoComplete="off" maxLength={8} placeholder="未知"
              aria-label={names[i] + (k === 'healing' ? ' 队友治疗' : ' 队友护盾')} value={draft[i]![k]}
              onChange={e => {
                setError('');
                setDraft(draft.map((v, j) => j === i ? { ...v, [k]: e.target.value } : v));
              }} />
            : <span key={k}>{(k === 'healing' ? p.stats.allyHealing : p.stats.allyShielding) ?? '—'}</span>)}
        </div>;
      })}
      {available && <div className="actions">
        <button type="button" className="btn primary small" disabled={imageActive} onClick={save}>确认补录</button>
        <button type="button" className="btn secondary small" onClick={close}>放弃草稿</button>
      </div>}
      {imageActive && <p className="fine-print">先填入草稿或移除截图，再确认补录。</p>}
      {error && <p className="deduction" role="alert">{error}</p>}
    </>}
    {!editing && value.size > 0 && <div className="actions">
      <span className="fine-print">已补录 {value.size} 人</span>
      <button type="button" disabled={disabled} className="btn small quiet" onClick={() => onChange(EMPTY)}>撤销全部补录</button>
    </div>}
  </section>;
}
