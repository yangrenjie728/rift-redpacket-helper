import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { MatchPlayer } from '../../shared';
import { readSuggestions, type Suggestion } from '../runtime/protection-input';

interface Props {
  players: MatchPlayer[];
  names: string[];
  onFill: (rows: Suggestion[]) => void;
  onActive: (busy: boolean) => void;
}

// Never read the system clipboard automatically or put screenshots into the match record.
export function ProtectionImage({ players, names, onFill, onActive }: Props) {
  const file = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const start = useRef<[number, number] | null>(null);
  const [rect, setRect] = useState<number[]>();
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<Suggestion[]>([]);
  const [error, setError] = useState('');
  const ticket = useRef(0);

  function clear() {
    ticket.current++;
    start.current = null;
    if (canvas.current) canvas.current.width = 1;
    setRect(undefined);
    setError('');
    setRows([]);
    setReady(false);
    setBusy(false);
    onActive(false);
  }
  useEffect(() => () => { ticket.current++; }, []);

  async function preview(image: File) {
    clear();
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(image.type) || image.size > 16 * 1024 * 1024) {
      setError('请使用 16 MB 以内的 PNG、JPEG 或 WebP 截图。');
      return;
    }
    const token = ticket.current;
    try {
      const bitmap = await createImageBitmap(image);
      try {
        const target = canvas.current;
        if (!target || token !== ticket.current) return;
        const scale = Math.min(1, 3200 / Math.max(bitmap.width, bitmap.height));
        target.width = Math.max(1, Math.round(bitmap.width * scale));
        target.height = Math.max(1, Math.round(bitmap.height * scale));
        const ctx = target.getContext('2d', { alpha: false })!;
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, target.width, target.height);
        ctx.drawImage(bitmap, 0, 0, target.width, target.height);
        setReady(true);
        onActive(true);
      } finally { bitmap.close(); }
    } catch {
      if (token === ticket.current) setError('图片无法打开，请截取包含指标标题和英雄的区域。');
    }
  }
  useEffect(() => {
    function paste(e: ClipboardEvent) {
      const image = Array.from(e.clipboardData?.files ?? []).find(f => f.type.startsWith('image/'));
      if (image && !busy) { e.preventDefault(); void preview(image); }
    }
    window.addEventListener('paste', paste);
    return () => window.removeEventListener('paste', paste);
  });

  function point(event: PointerEvent<HTMLCanvasElement>): [number, number] {
    const bounds = event.currentTarget.getBoundingClientRect();
    const unit = (v: number) => Math.max(0, Math.min(1, v));
    return [unit((event.clientX - bounds.left) / bounds.width), unit((event.clientY - bounds.top) / bounds.height)];
  }
  function mask(event: PointerEvent<HTMLCanvasElement>, finish: boolean) {
    if (!start.current || busy) return;
    const [x, y] = point(event);
    const [u, v] = start.current;
    const left = Math.min(x, u), top = Math.min(y, v), width = Math.abs(x - u), height = Math.abs(y - v);
    if (!finish) { setRect([left, top, width, height]); return; }
    const target = event.currentTarget;
    const ctx = target.getContext('2d')!;
    ctx.fillStyle = '#151515';
    ctx.fillRect(Math.floor(left * target.width), Math.floor(top * target.height),
      Math.ceil(width * target.width) + 1, Math.ceil(height * target.height) + 1);
    start.current = null;
    setRect(undefined);
    setRows([]);
  }

  async function read() {
    if (!canvas.current || !ready || busy || start.current) return;
    const pngBase64 = canvas.current.toDataURL('image/png').split(',')[1];
    if (!pngBase64 || pngBase64.length > 8 * 1024 * 1024) {
      setError('请裁剪到战绩表格后重新粘贴，发送的 PNG 不能超过 6 MB。');
      return;
    }
    const token = ++ticket.current;
    setBusy(true);
    setRows([]);
    setError('');
    try {
      const result = await invoke('read_protection_image', { pngBase64 });
      if (ticket.current !== token) return;
      const suggestions = readSuggestions(result, players);
      if (!suggestions.some(r => r.healing !== null || r.shielding !== null)) {
        setError('没读到明确的队友治疗或护盾数值。请保留指标标题，或直接手填。');
      } else setRows(suggestions);
    } catch {
      if (ticket.current === token) setError('未能识别截图，请检查 Codex 登录和网络，或直接手填。已有数值未变。');
    } finally { if (ticket.current === token) setBusy(false); }
  }

  return <div className="protection-image">
    <div className="actions">
      <button type="button" className="btn small secondary" disabled={busy} onClick={() => file.current?.click()}>
        {ready ? '更换截图' : '选择截图'}</button>
      <input type="file" ref={file} hidden accept="image/png,image/jpeg,image/webp" onChange={e => {
        const input = e.currentTarget;
        const image = input.files?.[0];
        input.value = '';
        if (image) void preview(image);
      }} />
      {ready ? <button type="button" className="btn small quiet" disabled={busy} onClick={clear}>移除截图</button>
        : <span className="fine-print">或 Ctrl + V 粘贴，保留列名、英雄和数字</span>}
    </div>
    <div className="protection-preview" hidden={!ready}>
      <canvas aria-label="截图预览，可拖动遮挡个人信息" ref={canvas}
        onPointerDown={e => {
          if (busy || !e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current = point(e);
        }} onPointerMove={e => mask(e, false)} onPointerUp={e => mask(e, true)}
        onPointerCancel={() => { start.current = null; setRect(undefined); }} />
      {rect && <i style={{ left: rect[0]! * 100 + '%', top: rect[1]! * 100 + '%',
        width: rect[2]! * 100 + '%', height: rect[3]! * 100 + '%' }} />}
    </div>
    {ready && <>
      <p className="fine-print">请在预览上拖框遮住昵称、账号和聊天。点击下方按钮才会把预览图发送给已登录的 Codex。遮错可重新粘贴。</p>
      <button type="button" className="btn small secondary" disabled={busy} onClick={() => void read()}>
        {busy ? '正在识别…' : '发送截图给 AI 识别'}</button>
    </>}
    {!!rows.length && <>
      <p className="fine-print">按截图行顺序核对英雄。无法匹配的行默认跳过，已有值不会被覆盖。</p>
      {rows.map((r, i) => <label key={i} className="protection-match">
        <span>第 {i + 1} 行 {r.hero} · 治疗 {r.healing ?? '—'} / 护盾 {r.shielding ?? '—'}</span>
        <select aria-label={'截图第 ' + (i + 1) + ' 行对应英雄'} value={r.index}
          onChange={e => setRows(rows.map((v, j) => i === j ? { ...v, index: Number(e.target.value) } : v))}>
          <option value={-1}>跳过此行</option>
          {names.map((name, j) => <option key={j} value={j}>{name}</option>)}
        </select>
      </label>)}
      <button type="button" className="btn small secondary" onClick={() => {
        try { onFill(rows); clear(); } catch (e) { setError((e as Error).message); }
      }}>填入草稿</button>
    </>}
    {error && <p role="alert" className="deduction">{error}</p>}
  </div>;
}
