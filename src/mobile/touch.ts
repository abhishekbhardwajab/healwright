import type { Locator, Page } from 'playwright';
import type { SwipeDirection } from '../model/actions.js';

/**
 * Touch gestures for mobile web emulation.
 *
 * Playwright only has `touchscreen.tap()`. A swipe is a finger moving across
 * the screen; in Chromium it is sent as real touch input over CDP
 * (Input.dispatchTouchEvent), which the page cannot tell apart from a finger,
 * and which also drives native scrolling. Other engines get a synthetic
 * TouchEvent sequence dispatched on the element, which is what JS gesture
 * handlers (carousels, swipe-to-delete) listen to.
 */

export interface Point { x: number; y: number }

export function swipeEnd(start: Point, direction: SwipeDirection, distance: number): Point {
  switch (direction) {
    case 'up': return { x: start.x, y: start.y - distance };
    case 'down': return { x: start.x, y: start.y + distance };
    case 'left': return { x: start.x - distance, y: start.y };
    case 'right': return { x: start.x + distance, y: start.y };
  }
}

/** Direction and length of a finger movement; null when it is too short to be a swipe. */
export function classifySwipe(from: Point, to: Point, minDistance = 30): { direction: SwipeDirection; distance: number } | null {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.hypot(dx, dy) < minDistance) return null;
  return Math.abs(dx) >= Math.abs(dy)
    ? { direction: dx < 0 ? 'left' : 'right', distance: Math.round(Math.abs(dx)) }
    : { direction: dy < 0 ? 'up' : 'down', distance: Math.round(Math.abs(dy)) };
}

/** Start point: the element's centre, else the middle of the viewport. Clamped to stay on screen. */
export async function swipeStart(page: Page, loc?: Locator): Promise<Point> {
  const vp = page.viewportSize() ?? { width: 390, height: 844 };
  if (loc) {
    await loc.scrollIntoViewIfNeeded().catch(() => {});
    const b = await loc.boundingBox();
    if (b) return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
  }
  return { x: Math.round(vp.width / 2), y: Math.round(vp.height / 2) };
}

const clamp = (p: Point, vp: { width: number; height: number }): Point => ({ x: Math.max(1, Math.min(vp.width - 1, p.x)), y: Math.max(1, Math.min(vp.height - 1, p.y)) });

/** Real touch drag from `from` to `to` (Chromium: CDP touch input; others: synthetic events). */
export async function touchDrag(page: Page, from: Point, to: Point, durationMs = 300): Promise<void> {
  const vp = page.viewportSize() ?? { width: 390, height: 844 };
  const a = clamp(from, vp);
  const b = clamp(to, vp);
  const steps = Math.max(5, Math.min(30, Math.round(durationMs / 16)));
  const isChromium = page.context().browser()?.browserType().name() === 'chromium';
  if (isChromium) {
    const cdp = await page.context().newCDPSession(page);
    try {
      const pt = (p: Point) => [{ x: p.x, y: p.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(a) });
      for (let i = 1; i <= steps; i++) {
        const p = { x: Math.round(a.x + ((b.x - a.x) * i) / steps), y: Math.round(a.y + ((b.y - a.y) * i) / steps) };
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(p) });
        await new Promise((r) => setTimeout(r, durationMs / steps));
      }
      // Hold still before lifting: a finger lifted while moving starts a fling, and
      // Chromium then swallows the next tap to stop it.
      await new Promise((r) => setTimeout(r, 120));
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(b) });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await cdp.detach().catch(() => {});
    }
    return;
  }
  await page.evaluate(async ([a, b, steps, ms]) => {
    const el = document.elementFromPoint(a.x, a.y) ?? document.body;
    const touch = (p: { x: number; y: number }) => new Touch({ identifier: 1, target: el, clientX: p.x, clientY: p.y, pageX: p.x + scrollX, pageY: p.y + scrollY });
    const fire = (type: string, p: { x: number; y: number }, active: boolean) => {
      const t = touch(p);
      el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: active ? [t] : [], targetTouches: active ? [t] : [], changedTouches: [t] }));
    };
    fire('touchstart', a, true);
    for (let i = 1; i <= steps; i++) {
      fire('touchmove', { x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps }, true);
      await new Promise((r) => setTimeout(r, ms / steps));
    }
    fire('touchend', b, false);
  }, [a, b, steps, durationMs] as const);
}

/** Mouse drag: how a swipe is replayed on a desktop browser without touch input. */
export async function mouseDrag(page: Page, from: Point, to: Point, durationMs = 300) {
  const steps = Math.max(5, Math.min(30, Math.round(durationMs / 16)));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps });
  await page.mouse.up();
}

export async function swipe(page: Page, loc: Locator | undefined, direction: SwipeDirection, distance: number, durationMs = 300, touch = true) {
  const start = await swipeStart(page, loc);
  const end = swipeEnd(start, direction, distance);
  if (touch) await touchDrag(page, start, end, durationMs);
  else await mouseDrag(page, start, end, durationMs);
}
