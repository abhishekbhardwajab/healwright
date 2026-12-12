import type { AppTarget, DeviceSetting, TestCase, TestPlatform } from '../model/actions.js';
import { findDevice } from './devices.js';

/**
 * Validates where a test runs (platform, native app, emulated device) when it
 * arrives from a client: the studio, an import or the API. Unknown values are
 * refused rather than stored, so a test never names a device or platform the
 * engines cannot run.
 */
export class TargetSettingsError extends Error {}

const PLATFORMS: readonly TestPlatform[] = ['web', 'android', 'ios', 'windows'];
const MAX_CAPS_BYTES = 16_000;

export function sanitizeDevice(v: unknown): DeviceSetting | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const raw = typeof v === 'string' ? { name: v } : v as { name?: unknown; landscape?: unknown };
  if (typeof raw !== 'object' || typeof raw.name !== 'string') throw new TargetSettingsError('device must be { name, landscape? }');
  const name = findDevice(raw.name);
  if (!name) throw new TargetSettingsError(`Unknown device "${raw.name.slice(0, 60)}"`);
  return { name, ...(raw.landscape === true ? { landscape: true } : {}) };
}

/**
 * Appium capabilities that name a program or file on the Appium machine for it
 * to run or load (its own chromedriver, a WebDriverAgent build, a mapping
 * file). Whoever can edit a test must not pick programs on that machine.
 */
export const UNSAFE_APPIUM_CAP = /(executable|chromedriverchromemappingfile|chromedriverargs|prebuiltwdapath|bootstrappath|derivedDataPath|agentPath|keychainPath|xcodeConfigFile|webkitDebugProxyPath)/i;

/** The capabilities without the unsafe ones (vendor prefix or not). */
export function stripUnsafeAppiumCaps<T extends Record<string, unknown>>(caps: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(caps ?? {})) if (!UNSAFE_APPIUM_CAP.test(k)) out[k] = v;
  return out as T;
}

export function sanitizeApp(v: unknown): AppTarget | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object') throw new TargetSettingsError('app must be an object');
  const raw = v as { serverUrl?: unknown; capabilities?: unknown };
  const caps = raw.capabilities ?? {};
  if (typeof caps !== 'object' || Array.isArray(caps)) throw new TargetSettingsError('app.capabilities must be an object');
  if (JSON.stringify(caps).length > MAX_CAPS_BYTES) throw new TargetSettingsError('app.capabilities is too large');
  const unsafe = Object.keys(caps).filter((k) => UNSAFE_APPIUM_CAP.test(k));
  if (unsafe.length) throw new TargetSettingsError(`app.capabilities may not set ${unsafe.slice(0, 3).join(', ')}: they pick programs on the Appium machine. Configure them on the Appium server instead.`);
  let serverUrl: string | undefined;
  if (raw.serverUrl !== undefined && raw.serverUrl !== '') {
    if (typeof raw.serverUrl !== 'string') throw new TargetSettingsError('app.serverUrl must be a URL');
    let u: URL;
    try { u = new URL(raw.serverUrl); } catch { throw new TargetSettingsError('app.serverUrl must be a URL'); }
    if (!/^https?:$/.test(u.protocol)) throw new TargetSettingsError('app.serverUrl must be http(s)');
    // Credentials belong in the server's APPIUM_* settings, never in a test that others can read or export.
    if (u.username || u.password) throw new TargetSettingsError('Put device-cloud credentials in APPIUM_ALLOWED_URLS on the server, not in the test');
    serverUrl = u.toString().replace(/\/+$/, '');
  }
  return { ...(serverUrl ? { serverUrl } : {}), capabilities: caps as Record<string, unknown> };
}

export function sanitizePlatform(v: unknown): TestPlatform | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !PLATFORMS.includes(v as TestPlatform)) throw new TargetSettingsError(`platform must be one of ${PLATFORMS.join(', ')}`);
  return v as TestPlatform;
}

/**
 * The platform/app/device fields of a create or update body, validated. Only
 * keys present in the body are returned (an update leaves the others alone);
 * `null` clears a setting.
 */
export function sanitizeTargetFields(body: Record<string, unknown>): Partial<Pick<TestCase, 'platform' | 'app' | 'device'>> {
  const out: Partial<Pick<TestCase, 'platform' | 'app' | 'device'>> = {};
  if ('platform' in body) out.platform = sanitizePlatform(body.platform);
  if ('app' in body) out.app = sanitizeApp(body.app);
  if ('device' in body) out.device = sanitizeDevice(body.device);
  const platform = out.platform;
  if (platform && platform !== 'web' && out.device) throw new TargetSettingsError('Device emulation is for web tests; native app tests pick the device in their capabilities');
  return out;
}
