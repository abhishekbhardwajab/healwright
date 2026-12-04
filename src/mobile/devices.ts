import { devices } from 'playwright';
import type { BrowserContextOptions } from 'playwright';
import type { DeviceSetting, TestCase } from '../model/actions.js';

/**
 * Mobile web emulation: device profiles from Playwright's device registry.
 *
 * A profile sets the viewport, user agent, device pixel ratio, `isMobile`
 * (meta viewport + mobile layout) and `hasTouch` (touch events, `tap()`).
 * The studio records in Chromium whatever the profile's usual browser is; a
 * profile only changes how the page sees the device, which is what responsive
 * layouts and touch handlers react to.
 */

/** The devices offered first in the studio's picker: current, popular phones and tablets. */
export const FEATURED_DEVICES = [
  'iPhone 15', 'iPhone 15 Pro Max', 'iPhone SE (3rd gen)', 'iPhone 17', 'Pixel 7', 'Pixel 9', 'Galaxy S24', 'Galaxy A55',
  'Galaxy Z Fold 6', 'iPad (gen 11)', 'iPad Pro 11', 'Galaxy Tab S9',
] as const;

export interface DeviceInfo {
  name: string;
  kind: 'phone' | 'tablet';
  os: 'ios' | 'android' | 'other';
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  hasTouch: boolean;
  featured: boolean;
}

const isMobileProfile = (name: string) => !/landscape$/.test(name) && !/^Desktop /.test(name) && !!devices[name]?.isMobile;

/** Every mobile/tablet profile (portrait names; landscape is a flag). Featured first. */
export function listDevices(): DeviceInfo[] {
  const names = Object.keys(devices).filter(isMobileProfile);
  const featured = new Set<string>(FEATURED_DEVICES.filter((n) => names.includes(n)));
  const ordered = [...featured, ...names.filter((n) => !featured.has(n)).sort()];
  return ordered.map((name) => {
    const d = devices[name];
    const os = /iPhone|iPad/.test(name) ? 'ios' : /Pixel|Galaxy|Nexus|Moto|LG|Kindle/.test(name) || /Android/.test(d.userAgent) ? 'android' : 'other';
    const kind = /iPad|Tab|Nexus (7|10)|Kindle|PlayBook/.test(name) || Math.min(d.viewport.width, d.viewport.height) >= 600 ? 'tablet' : 'phone';
    return { name, kind, os, viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, featured: featured.has(name) };
  });
}

/** Case- and space-insensitive lookup, so "pixel7" or "iphone 15 pro max" work on a command line. */
export function findDevice(name: string): string | undefined {
  if (isMobileProfile(name)) return name;
  const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = key(name);
  return Object.keys(devices).find((n) => isMobileProfile(n) && key(n) === want);
}

/**
 * Parses a run-time device override: "Pixel 7", "iPhone 15 landscape",
 * or "desktop"/"none" (null = turn emulation off). Throws on an unknown device.
 */
export function parseDeviceOverride(spec: string): DeviceSetting | null {
  const s = spec.trim();
  if (/^(desktop|none|off)$/i.test(s)) return null;
  const landscape = /\s+landscape$/i.test(s);
  const base = s.replace(/\s+(landscape|portrait)$/i, '');
  const name = findDevice(base);
  if (!name) throw new Error(`Unknown device "${spec}". Try a name such as ${FEATURED_DEVICES.slice(0, 4).map((n) => `"${n}"`).join(', ')}.`);
  return { name, ...(landscape ? { landscape: true } : {}) };
}

/** The device a run uses: the run's override if any, else the test's own setting. */
export function effectiveDevice(test: Pick<TestCase, 'device'>, override?: string): DeviceSetting | undefined {
  if (override !== undefined && override !== '') return parseDeviceOverride(override) ?? undefined;
  return test.device;
}

export function deviceLabel(d?: DeviceSetting): string | undefined {
  return d ? `${d.name}${d.landscape ? ' (landscape)' : ''}` : undefined;
}

/** Viewport of a device setting (landscape swaps width and height). */
export function deviceViewport(d: DeviceSetting): { width: number; height: number } {
  const name = findDevice(d.name);
  if (!name) throw new Error(`Unknown device "${d.name}"`);
  const v = devices[name].viewport;
  return d.landscape ? { width: Math.max(v.width, v.height), height: Math.min(v.width, v.height) } : v;
}

/**
 * BrowserContext options for a device. `defaultBrowserType` is left out: the
 * engine picks the browser. Firefox has no `isMobile` support, so it is dropped there.
 */
export function deviceContextOptions(d: DeviceSetting, browserName: string = 'chromium'): BrowserContextOptions {
  const name = findDevice(d.name);
  if (!name) throw new Error(`Unknown device "${d.name}"`);
  const landscapeName = `${name} landscape`;
  const src = d.landscape && devices[landscapeName] ? devices[landscapeName] : devices[name];
  const { defaultBrowserType: _ignored, ...opts } = src;
  const out: BrowserContextOptions = { ...opts, viewport: deviceViewport(d) };
  if (d.landscape && !devices[landscapeName]) out.screen = { width: out.viewport!.width, height: out.viewport!.height };
  if (browserName === 'firefox') delete out.isMobile;
  return out;
}
