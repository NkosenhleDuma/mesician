/** Cap device pixels so phone canvases stay cheap. */
export function canvasDpr(): number {
  if (typeof window === "undefined") return 1;
  return Math.min(window.devicePixelRatio || 1, 2);
}

/** Size the backing store and return a context in CSS pixels. */
export function prepareCanvas(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  const dpr = canvasDpr();
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(1, Math.round(rect.width * dpr));
  const height = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

export function cssSize(canvas: HTMLCanvasElement): { width: number; height: number } {
  const rect = canvas.getBoundingClientRect();
  return { width: Math.max(1, rect.width), height: Math.max(1, rect.height) };
}

/** Exponential moving average of per-canvas draw time. */
export class DrawMeter {
  private readonly emas = new Map<string, number>();

  sample(key: string, ms: number): void {
    const prev = this.emas.get(key);
    this.emas.set(key, prev === undefined ? ms : prev * 0.85 + ms * 0.15);
  }

  get(key: string): number {
    return this.emas.get(key) ?? 0;
  }

  total(): number {
    let sum = 0;
    for (const value of this.emas.values()) sum += value;
    return sum;
  }
}

export function timedDraw(meter: DrawMeter, key: string, draw: () => void): void {
  const started = performance.now();
  draw();
  meter.sample(key, performance.now() - started);
}
