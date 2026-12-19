import { useState } from 'react';
import type { RecentMatchSummary } from '../../lcu';
import { championLabel, type MatchSnapshot } from '../../shared';
import type { ReplayEntry } from '../runtime/match-files';
import type { LockedRoundRecord } from '../runtime/session';
import { DropArea } from './MatchControls';

export type HistorySelection = { kind: 'locked'; index: number } | { kind: 'replay'; id: string };
export interface HistoryEntry {
  key: string;
  target: HistorySelection;
  title: string;
  ended: number;
  snapshot?: MatchSnapshot;
  won: boolean | null;
  amount?: number;
}

const clock = (value: number) => Number.isFinite(value) && value > 0 ? new Date(value).toLocaleString('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
}) : '时间待核';
const result = (won: boolean | null) => won === null ? '待核' : won ? '胜' : '负';
const duration = (ms: number) => Math.floor(ms / 60_000) + '分' + String(Math.floor(ms / 1000) % 60).padStart(2, '0') + '秒';

export function historyEntries(rounds: LockedRoundRecord[], replays: ReplayEntry[]) {
  const locked = new Set(rounds.map(r => r.card.matchId));
  const items: HistoryEntry[] = rounds.map(r => ({
    key: 'round-' + r.index, title: '第 ' + r.index + ' 局 · 已锁单', target: { kind: 'locked', index: r.index },
    snapshot: r.snapshot, ended: r.endedAtMs ?? 0, won: r.card.won, amount: r.card.totalPoolYuan,
  }));
  for (const { snapshot: s, label } of replays) {
    if (locked.has(s.matchId)) continue;
    items.push({
      key: 'replay-' + s.matchId, target: { kind: 'replay', id: s.matchId }, title: label,
      snapshot: s, ended: Date.parse(s.endedAt) || 0,
      won: s.winningTeamKnown === false || s.ourTeamKnown === false ? null : s.winningTeamId === s.ourTeamId,
    });
  }
  return items.sort((a,b) => b.ended - a.ended);
}

export function HistoryRows({ entries, onPick }: {
  entries: HistoryEntry[]; onPick: (item: HistorySelection) => void;
}) {
  return <div className="history-list">{entries.map(entry => {
    const s = entry.snapshot;
    const heroes = s?.players.filter(p => p.teamId === s.ourTeamId).map(p => championLabel(p.champion));
    return <button key={entry.key} className="history-row" onClick={() => onPick(entry.target)}>
      <b className={entry.won === null ? 'unknown' : entry.won ? 'won' : 'lost'}>{result(entry.won)}</b>
      <span className="history-copy"><strong>{entry.title}</strong>
        <small>{clock(entry.ended)}{s && ' · ' + duration(s.durationMs)}　{heroes?.join(' / ')}</small>
      </span>
      <span className="history-tail">{entry.amount == null ? '试算' : '¥' + entry.amount}　›</span>
    </button>;
  })}</div>;
}

interface Props {
  entries: HistoryEntry[];
  onPick: (item: HistorySelection) => void;
  onImport: () => void;
  onFiles: (files: File[]) => void;
  native: boolean;
  inGame: boolean;
  recent: RecentMatchSummary[];
  busy: boolean;
  onRefresh: () => void;
  onFetch: (gameId: string) => void;
  saving: boolean;
  onSave: (enabled: boolean) => void;
  onClear: () => void;
}

export function History(props: Props) {
  const { entries, native, inGame, recent, busy, onPick } = props;
  const [clearing, setClearing] = useState(false);
  return <div className="history-page">
    <section className="card">
      <div className="spread"><h2>往局复盘 <small>{entries.length} 局</small></h2>
        <button className="btn secondary small" onClick={props.onImport}>导入战绩文件</button>
      </div>
      {inGame && <p className="banner blue">对局中可直接看下方记录，监听会继续。新战绩等赛后再刷新。</p>}
      {entries.length ? <HistoryRows entries={entries} onPick={onPick} /> :
        <p className="muted">暂无本机记录。{inGame ? '可导入已导出的脱敏文件。' : native ? '可以从下方读取最近战绩。' : '可导入脱敏战绩。'}</p>}
    </section>
    {native && <section className="card">
      <div className="spread"><h2>英雄联盟客户端</h2>
        <button className="btn secondary small" disabled={busy || inGame} onClick={props.onRefresh}>
          {busy ? '读取中…' : inGame ? '赛后可刷新' : '刷新客户端最近 10 局'}</button>
      </div>
      {!recent.length && <p className="muted">载入一局后可在本机查看。只有赛前核实过的五排才能计入正式账单。</p>}
      {recent.map(item => <button key={item.gameId} className="history-row" disabled={busy || inGame}
        onClick={() => props.onFetch(item.gameId)}>
        <b className={item.won === null ? 'unknown' : item.won ? 'won' : 'lost'}>{result(item.won)}</b>
        <span>{clock(item.gameCreationMs)} · {duration(item.durationMs)}</span>
        <span className="history-tail">{inGame ? '赛后载入' : '载入 ›'}</span>
      </button>)}
    </section>}
    <DropArea className="drop-block" onFiles={props.onFiles}>拖入战绩 JSON，支持多选。导入后仅供试算。</DropArea>
    {native && <section className="card">
      <div className="spread"><label className="toggle-row">在本机保留最近 10 局脱敏战绩
        <input role="switch" type="checkbox" checked={props.saving} onChange={e => props.onSave(e.target.checked)} />
      </label><button className="btn small quiet" onClick={() => setClearing(true)}>清除缓存</button></div>
      <p className="fine-print">仅保存助手采集或从客户端载入的战绩。重启后可试算。账单、人工补录、AI 调整和录像只在本次运行中使用。</p>
      {clearing && <div className="actions">只清除本机脱敏缓存，今晚账单不变。
        <button className="btn small secondary" onClick={() => setClearing(false)}>取消</button>
        <button className="btn small primary" onClick={() => { props.onClear(); setClearing(false); }}>确认清除</button>
      </div>}
    </section>}
  </div>;
}
