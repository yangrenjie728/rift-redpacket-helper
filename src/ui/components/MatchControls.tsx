import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import type { MatchSnapshot } from '../../shared';
import { createMatchExport, saveMatchExport } from '../runtime/match-files';
import { CopyText } from './CopyText';
import { createRuntimeClipboard } from '../runtime/session';

export function DropArea({ className, onFiles, children }: {
  className?: string; onFiles: (files: File[]) => void; children: ReactNode;
}) {
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  function files(event: DragEvent) { return event.dataTransfer.types.includes('Files'); }
  return <div className={[className, dragging ? 'is-dragging' : ''].filter(Boolean).join(' ')}
    onDragEnter={(event) => {
      if (!files(event)) return;
      event.preventDefault();
      depth.current++;
      setDragging(true);
    }} onDragLeave={(event) => {
      if (!files(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (!depth.current) setDragging(false);
    }} onDragOver={(event) => {
      if (!files(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    }} onDrop={(event) => {
      if (!files(event)) return;
      event.preventDefault();
      event.stopPropagation();
      depth.current = 0;
      setDragging(false);
      onFiles(Array.from(event.dataTransfer.files));
    }}>{children}</div>;
}

export function ScenarioNav({ from, label, onBack }: {
  from: 'settings' | 'home'; label: string; onBack: () => void;
}) {
  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat ||
          document.fullscreenElement || (event.target instanceof Element &&
          event.target.closest('input, select, textarea, [contenteditable], video, [role="dialog"]'))) return;
      event.preventDefault();
      onBack();
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [onBack]);
  return <div className="scenario-nav spread">
    <button type="button" className="btn primary small" aria-keyshortcuts="Escape" title="返回（Esc）" onClick={onBack}>
      <span aria-hidden="true">←</span> {from === 'settings' ? '返回高级与演练' : '返回首页'}
    </button>
    <span>{label} · 不记账<span className="scenario-note">，不用发包</span></span>
  </div>;
}

export function RoundActions({ text, wechat, preview, snapshot, desktop }: {
  text: string; wechat?: string; preview?: boolean; snapshot?: MatchSnapshot; desktop: boolean;
}) {
  const [showText, setShowText] = useState(false);
  const [full, setFull] = useState(false);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'download' | 'failed'>('idle');
  const [toast, setToast] = useState<{ message: string; path?: string; content?: string } | null>(null);
  const [manualCopy, setManualCopy] = useState('');
  const [toastCopy, setToastCopy] = useState('');
  async function save() {
    if (!snapshot || status === 'saving') return;
    const data = createMatchExport(snapshot);
    setToast(null);
    setManualCopy('');
    setToastCopy('');
    setStatus('saving');
    try {
      const { path } = await saveMatchExport(data, desktop);
      setStatus(path ? 'saved' : 'download');
      setToast(path ? { message: '已保存到 ' + path, path } :
        { message: '已请求浏览器下载，可在下载列表查看。', content: data.content });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      setStatus('failed');
      setToast({ message: '保存失败 · ' + reason, content: data.content });
    }
  }

  return <section className="round-actions" aria-label="战报操作">
    <div className="actions">
      <CopyText className="btn primary" label={wechat ? preview ? '复制微信试算' : '复制微信战报' : '复制战报发群'} text={wechat ?? text} />
      <button className="btn secondary" aria-expanded={showText} onClick={() => setShowText(!showText)}>{showText ? '收起预览' : '预览战报'}</button>
      {snapshot && <button className="btn secondary" onClick={() => void save()} disabled={status === 'saving'}>
        {status === 'saving' ? '保存中…' : status === 'saved' ? '✓ 已保存' : status === 'download' ? '✓ 已请求下载' : status === 'failed' ? '重试导出脱敏战绩' : '导出脱敏战绩'}
      </button>}
    </div>
    {showText && <div className="report-preview card">
      {wechat && <div className="actions"><button className="btn small" aria-pressed={!full} onClick={() => setFull(false)}>微信短报</button>
        <button className="btn small" aria-pressed={full} onClick={() => setFull(true)}>完整战报</button></div>}
      <textarea readOnly aria-label="战报纯文本" rows={9} value={full ? text : wechat ?? text} onFocus={(event) => event.currentTarget.select()} />
      {full && <div className="actions"><CopyText label="复制完整战报" text={text} /></div>}
    </div>}
    {toast && <aside className="toast" aria-label="战绩导出状态">
      <div className="spread"><p role="status">{toast.message}</p>
        <button className="btn quiet icon" aria-label="关闭提示" onClick={() => setToast(null)}>×</button></div>
      {(toast.path || toast.content) && <button className="btn secondary small" onClick={async () => {
        const value = toast.path ?? toast.content!;
        if (await createRuntimeClipboard()?.copy(value)) setToastCopy('✓ 已复制');
        else { setManualCopy(value); setToastCopy('请手动复制'); }
      }}>{toastCopy || (toast.path ? '复制路径' : '复制脱敏 JSON')}</button>}
      {manualCopy && <textarea aria-label="手动复制内容" rows={4} readOnly value={manualCopy}
        onFocus={(event) => event.currentTarget.select()} />}
    </aside>}
  </section>;
}
