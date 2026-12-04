import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

export interface CompareOptions {
  /** Per-pixel colour tolerance, 0..1 (pixelmatch threshold). Default 0.1. */
  colorThreshold?: number;
}

export interface CompareResult {
  width: number;
  height: number;
  diffPixels: number;
  /** diffPixels / pixels; 1 when the sizes differ. */
  ratio: number;
  sizeChanged: boolean;
  /** Red marks the changed pixels over a faded copy of the new image. */
  diffPng: Buffer;
}

/** Pixel comparison of two PNGs. Anti-aliasing differences are ignored, as in Playwright's toHaveScreenshot. */
export function comparePng(baseline: Buffer, actual: Buffer, o: CompareOptions = {}): CompareResult {
  const a = PNG.sync.read(baseline);
  const b = PNG.sync.read(actual);
  if (a.width !== b.width || a.height !== b.height) {
    return { width: b.width, height: b.height, diffPixels: b.width * b.height, ratio: 1, sizeChanged: true, diffPng: actual };
  }
  const out = new PNG({ width: a.width, height: a.height });
  const diffPixels = pixelmatch(a.data, b.data, out.data, a.width, a.height, { threshold: o.colorThreshold ?? 0.1, alpha: 0.2 });
  const total = a.width * a.height || 1;
  return { width: a.width, height: a.height, diffPixels, ratio: diffPixels / total, sizeChanged: false, diffPng: PNG.sync.write(out) };
}

/** Bounding boxes of changed regions (coarse grid), so the AI reviewer and the UI can point at them. */
export function changedRegions(diffPng: Buffer, cell = 32, max = 12): Array<{ x: number; y: number; width: number; height: number }> {
  const d = PNG.sync.read(diffPng);
  const cols = Math.ceil(d.width / cell);
  const hot = new Set<number>();
  for (let y = 0; y < d.height; y++) for (let x = 0; x < d.width; x++) {
    const i = (y * d.width + x) * 4;
    // pixelmatch paints differences pure red (255,0,0) over a faded image
    if (d.data[i] === 255 && d.data[i + 1] === 0 && d.data[i + 2] === 0) hot.add(Math.floor(y / cell) * cols + Math.floor(x / cell));
  }
  // Merge touching cells into boxes (flood fill on the grid).
  const seen = new Set<number>();
  const boxes: Array<{ x: number; y: number; width: number; height: number; n: number }> = [];
  for (const c of hot) {
    if (seen.has(c)) continue;
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1, n = 0;
    const stack = [c];
    seen.add(c);
    while (stack.length) {
      const k = stack.pop()!;
      const cx = k % cols, cy = Math.floor(k / cols);
      minX = Math.min(minX, cx); minY = Math.min(minY, cy); maxX = Math.max(maxX, cx); maxY = Math.max(maxY, cy); n++;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= cols) continue;
        const nk = ny * cols + nx;
        if (hot.has(nk) && !seen.has(nk)) { seen.add(nk); stack.push(nk); }
      }
    }
    boxes.push({ x: minX * cell, y: minY * cell, width: Math.min(d.width, (maxX + 1) * cell) - minX * cell, height: Math.min(d.height, (maxY + 1) * cell) - minY * cell, n });
  }
  return boxes.sort((p, q) => q.n - p.n).slice(0, max).map(({ n: _n, ...b }) => b);
}
