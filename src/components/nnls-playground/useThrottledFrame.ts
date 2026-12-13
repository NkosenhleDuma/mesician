"use client";

import { useEffect, useRef } from "react";

/** True when a draw should run. Hidden documents never draw. */
export function frameDue(now: number, last: number, fps: number, hidden: boolean): boolean {
  if (hidden) return false;
  if (last === 0) return true;
  return now - last >= 1000 / Math.max(1, fps);
}

/**
 * Calls `draw` from requestAnimationFrame at most `fps` times per second.
 * The loop keeps scheduling, and skips the callback while `document.hidden` is set.
 */
export function useThrottledFrame(fps: number, draw: (nowMs: number) => void, deps: unknown[]): void {
  const drawRef = useRef(draw);
  drawRef.current = draw;

  useEffect(() => {
    let raf = 0;
    let last = 0;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const hidden = typeof document !== "undefined" && document.hidden;
      if (!frameDue(now, last, fps, hidden)) return;
      last = now;
      drawRef.current(now);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
    // The caller owns the restart deps. `draw` is read through a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fps, ...deps]);
}
