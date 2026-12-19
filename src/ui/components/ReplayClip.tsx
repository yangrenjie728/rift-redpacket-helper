import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { formatMatchClock } from '../../scoring/timeline';
import type { PlayerScore } from '../../shared';
import {
  captureFrame, frameClock, FRAME_LIMIT, gameTime, videoIssue, type ClipFrame,
} from '../runtime/replay-evidence';
import { useCanvasMask } from './useCanvasMask';

export interface Evidence {
  frames: ClipFrame[];
  approved: boolean;
}

interface Props {
  score: PlayerScore;
  durationMs: number;
  busy: boolean;
  active: boolean;
  value: Evidence;
  onChange: (value: Evidence) => void;
}

function FramePreview({ frame, busy, remove, uncheck }: {
  frame: ClipFrame; busy: boolean; remove: () => void; uncheck: () => void;
}) {
  const { pixels, timestampMs } = frame;
  const { canvas, preview } = useCanvasMask('录像关键帧，拖框遮挡昵称与聊天', busy, target => {
    pixels.getContext('2d')!.drawImage(target, 0, 0);
    uncheck();
  }, uncheck);
  useLayoutEffect(() => {
    const target = canvas.current!;
    target.width = pixels.width;
    target.height = pixels.height;
    target.getContext('2d')!.drawImage(pixels, 0, 0);
  }, [canvas, pixels]);
  return <div className="clip-still">
    <div className="spread">
      <b>对局 {frameClock(timestampMs)}</b>
      <button className="btn small quiet" type="button" disabled={busy} onClick={remove}>移除此帧</button>
    </div>
    <div className="protection-preview">{preview}</div>
  </div>;
}

/** Only a host-selected local file is opened. Never read a path, game client,
 * screen, audio track, or replay payload through the native bridge. */
export function ReplayClip({ score, durationMs, busy, active, value, onChange }: Props) {
  const file = useRef<HTMLInputElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [url, setUrl] = useState('');
  const [offset, setOffset] = useState('');
  const [error, setError] = useState('');
  const [time, setTime] = useState(0);
  const [ready, setReady] = useState(false);
  const { frames, approved } = value;
  const start = gameTime(offset, 0, durationMs);
  const now = gameTime(offset, time, durationMs);
  const update = (frames: ClipFrame[]) => onChange({ frames, approved: false });
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  useEffect(() => {
    function pauseIfHidden() {
      if (!active || document.hidden) video.current?.pause();
    }
    pauseIfHidden();
    document.addEventListener('visibilitychange', pauseIfHidden);
    return () => document.removeEventListener('visibilitychange', pauseIfHidden);
  }, [active]);
  function select(clip?: File) {
    if (busy) return;
    if (clip) {
      const issue = videoIssue(clip);
      if (issue) { setError(issue); return; }
    }
    video.current?.pause();
    setUrl(clip ? URL.createObjectURL(clip) : '');
    setReady(false);
    setOffset('');
    setTime(0);
    setError('');
    update([]);
  }
  function jump(seconds: number) {
    const el = video.current;
    if (!el || !ready || !Number.isFinite(seconds)) return;
    el.pause();
    const target = Math.max(0, seconds);
    if (target > el.duration) { setError('该时间不在当前片段中，请检查起点或更换片段。'); return; }
    setError('');
    el.currentTime = target;
  }
  function capture() {
    const el = video.current;
    if (!el || busy || frames.length >= FRAME_LIMIT) return;
    el.pause();
    const ms = gameTime(offset, el.currentTime, durationMs);
    if (ms === undefined) { setError('请先对齐片段起点，画面需在本局时长内。'); return; }
    if (frames.some(f => Math.abs(f.timestampMs - ms) < 100)) {
      setError('已选过这帧，换一个时间点再试。');
      return;
    }
    try {
      update([...frames, captureFrame(el, ms)].sort((a, b) => a.timestampMs - b.timestampMs));
      setError('');
    } catch { setError('当前帧无法读取，请等待加载后再试或换一段录像。'); }
  }
  const deaths = score.laneEvidence?.deaths ?? [];
  return <section className="replay-clip" aria-label="回放取帧">
    <div className="spread">
      <strong>回放取帧{url && ' · ' + frames.length + '/' + FRAME_LIMIT}</strong>
      <input hidden type="file" ref={file} accept=".webm,.mp4,.rofl" onChange={e => {
        const input = e.currentTarget;
        const clip = input.files?.[0];
        input.value = '';
        if (clip) select(clip);
      }} />
      <div className="actions">
        <button type="button" className="btn small secondary" disabled={busy} onClick={() => file.current?.click()}>
          {url ? '更换片段' : '选择本地录像'}</button>
        {url && <button type="button" className="btn small quiet" disabled={busy} onClick={() => select()}>移除录像</button>}
      </div>
    </div>
    <details>
      <summary>怎样下载和使用英雄联盟回放？</summary>
      <p>在客户端的对局记录找到本局，点下载后播放。回放通常只在当前版本有效。在回放里隐藏昵称、聊天和记分板，录制争议发生前后几秒，保留原速。</p>
      <p>选择录好的 WebM 或 MP4 片段。ROFL 需要客户端播放。可在文档里的 League of Legends / Highlights 查找录像。助手只在本地播放，不自动下载或发送整段视频。</p>
    </details>
    {url && <>
      <video key={url} ref={video} controls playsInline muted preload="auto" disablePictureInPicture src={url}
        onLoadedData={() => setReady(true)} onTimeUpdate={e => setTime(e.currentTarget.currentTime)}
        onSeeked={e => setTime(e.currentTarget.currentTime)}
        onError={() => { setReady(false); setError('无法播放此片段，请选择 WebM 或 H.264 MP4 录像。'); }} />
      <label className="spread">片段起点的对局时间
        <input placeholder="例如 05:12" aria-label="片段起点的对局时间" maxLength={6} value={offset}
          disabled={busy || frames.length > 0} onChange={e => { setOffset(e.target.value); setError(''); }} />
      </label>
      {offset && start === undefined && <span className="deduction">请填入 00:00 到 {formatMatchClock(durationMs)} 的分秒。</span>}
      <p className="fine-print">{frames.length ? '需要改起点时先移除已选帧。' : '按原速片段第一帧的游戏时钟对齐，跳剪或变速会影响时间。'}
        {now !== undefined ? ' 当前对局时间 ' + frameClock(now) : start !== undefined ? ' 当前画面超出本局范围。' : ''}</p>
      {start !== undefined && ready && deaths.some(d => d.timestampMs >= start) &&
        <div className="actions">{deaths.filter(d => d.timestampMs >= start &&
          d.timestampMs - start <= (video.current?.duration ?? 0) * 1000).slice(0, 6).map(d =>
          <button key={d.timestampMs} type="button" className="btn small secondary"
            onClick={() => jump((d.timestampMs - start) / 1000 - 4)}>
            {formatMatchClock(d.timestampMs)} 阵亡前 4 秒</button>)}</div>}
      <div className="actions">
        <button className="btn small secondary" type="button" disabled={!ready} onClick={() => jump(time - 1)}>前 1 秒</button>
        <button className="btn small secondary" type="button" disabled={!ready} onClick={() => jump(time + 1)}>后 1 秒</button>
        <button className="btn small primary" type="button" disabled={!ready || busy || now === undefined || frames.length >= FRAME_LIMIT}
          onClick={capture}>截取当前帧</button>
      </div>
    </>}
    {error && <span className="deduction" role="alert">{error}</span>}
    {!!frames.length && <>
      <p>已裁掉部分边缘。请在下方画面拖框遮住昵称、聊天和其他个人信息。建议选取操作前、操作时和结果画面。</p>
      {frames.map(frame => <FramePreview key={frame.timestampMs} frame={frame} busy={busy}
        uncheck={() => update(frames)} remove={() => { update(frames.filter(f => f !== frame)); setError(''); }} />)}
      <label className="clip-permission"><input type="checkbox" checked={approved} disabled={busy}
        onChange={e => onChange({ frames, approved: e.currentTarget.checked })} />
        我已核实本局时间并遮挡个人信息，同意判分时将这 {frames.length} 帧发送给 Codex。</label>
    </>}
  </section>;
}
