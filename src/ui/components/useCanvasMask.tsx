import { useRef, useState, type PointerEvent } from 'react';

/** Drag a solid rectangle into the actual pixels that will be submitted. */
export function useCanvasMask(
  label: string, busy: boolean, onMask: (canvas: HTMLCanvasElement) => void, onStart?: () => void,
) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const start = useRef<[number, number] | null>(null);
  const [rect, setRect] = useState<number[]>();
  function cancel() {
    start.current = null;
    setRect(undefined);
  }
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
    onMask(target);
  }

  const preview = <>
      <canvas aria-label={label} ref={canvas}
        onPointerDown={e => {
          if (busy || !e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          onStart?.();
          start.current = point(e);
        }} onPointerMove={e => mask(e, false)} onPointerUp={e => mask(e, true)}
        onPointerCancel={cancel} />
      {rect && <i style={{ left: rect[0]! * 100 + '%', top: rect[1]! * 100 + '%',
        width: rect[2]! * 100 + '%', height: rect[3]! * 100 + '%' }} />}
  </>;
  return { preview, canvas, cancel, start };
}
