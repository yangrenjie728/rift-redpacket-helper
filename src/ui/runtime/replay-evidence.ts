import { formatMatchClock } from '../../scoring/timeline';
import { clockMs } from './match-time';

export interface ClipFrame {
  timestampMs: number;
  pixels: HTMLCanvasElement;
}

export const FRAME_LIMIT = 4;
const WIDTH = 800, HEIGHT = 432, LABEL = 28;

export function videoIssue(file: Pick<File, 'name' | 'type' | 'size'>) {
  if (/\.rofl$/i.test(file.name)) return 'ROFL 需要用对应版本的英雄联盟客户端播放。请先录制关键片段，再选择 WebM 或 MP4。';
  if (!/\.(webm|mp4)$/i.test(file.name) || (file.type && !['video/webm', 'video/mp4'].includes(file.type))) {
    return '请选择本机 WebM 或 MP4 录像。';
  }
  if (!file.size || file.size > 2 * 1024 ** 3) return '请选择 2 GB 以内、内容完整的录像片段。';
}

export function gameTime(start: string, seconds: number, durationMs: number) {
  const offsetMs = clockMs(start);
  if (offsetMs === undefined || !Number.isFinite(seconds) || seconds < 0) return;
  const ms = offsetMs + Math.round(seconds * 1000);
  if (Number.isSafeInteger(ms) && ms >= 0 && ms <= durationMs) return ms;
}

export function frameClock(ms: number) {
  return formatMatchClock(ms) + '.' + Math.floor((ms % 1000) / 100);
}

/** Crop side panels, upper scoreboard and bottom HUD before any encoding.
 * Nicknames inside the playfield still require the host's visual review. */
export function captureFrame(video: HTMLVideoElement, timestampMs: number): ClipFrame {
  const { videoWidth: width, videoHeight: height } = video;
  if (!width || !height || video.readyState < 2 || video.seeking) throw new Error('请暂停在清晰画面，再次取帧。');
  const pixels = document.createElement('canvas');
  pixels.width = WIDTH;
  pixels.height = HEIGHT;
  const ctx = pixels.getContext('2d', { alpha: false })!;
  ctx.fillStyle = '#151515';
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  const w = width * .76, h = height * .69;
  const scale = Math.min(WIDTH / w, HEIGHT / h);
  const left = (WIDTH - w * scale) / 2, top = (HEIGHT - h * scale) / 2;
  ctx.drawImage(video, width * .12, height * .09, w, h, left, top, w * scale, h * scale);
  // Also block the common lower-left chat area.
  ctx.fillRect(left, top + h * scale * .76, w * scale * .23, h * scale * .24 + 1);
  return { timestampMs, pixels };
}

export function frameTimes(frames: readonly ClipFrame[], durationMs: number) {
  if (!frames.length || frames.length > FRAME_LIMIT) throw new Error('请选取 1 至 4 张关键帧。');
  return frames.map(({ timestampMs }, i) => {
    if (!Number.isSafeInteger(timestampMs) || timestampMs < 0 || timestampMs > durationMs ||
        (i && frames[i - 1]!.timestampMs >= timestampMs)) throw new Error('请核实画面时间和顺序。');
    return timestampMs;
  });
}

export function encodeEvidence(frames: readonly ClipFrame[], durationMs: number, approved: boolean) {
  if (!approved) throw new Error('请先检查并确认画面已经脱敏。');
  const frameTimesMs = frameTimes(frames, durationMs);
  const output = document.createElement('canvas');
  const columns = Math.min(2, frames.length);
  output.width = columns * WIDTH;
  output.height = Math.ceil(frames.length / columns) * (HEIGHT + LABEL);
  const ctx = output.getContext('2d', { alpha: false })!;
  ctx.fillStyle = '#151515';
  ctx.fillRect(0, 0, output.width, output.height);
  ctx.fillStyle = '#fff';
  ctx.font = 'bold 18px monospace';
  frames.forEach(({ pixels, timestampMs }, i) => {
    const left = (i % columns) * WIDTH, top = Math.floor(i / columns) * (HEIGHT + LABEL);
    ctx.fillText((i + 1) + '   ' + frameClock(timestampMs), left + 10, top + 20);
    ctx.drawImage(pixels, left, top + LABEL, WIDTH, HEIGHT);
  });
  const pngBase64 = output.toDataURL('image/png').split(',')[1];
  output.width = 1;
  if (!pngBase64 || pngBase64.length > 8 * 1024 ** 2) throw new Error('画面超过 6 MB，请减少帧数。');
  return { frameTimesMs, pngBase64 };
}
