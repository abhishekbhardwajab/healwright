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

export function sanitizeApp(v: unknown): AppTarget | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object') throw new TargetSettingsError('app must be an object');
  const raw = v as { serverUrl?: unknown; capabilities?: unknown };
  const caps = raw.capabilities ?? {};
  if (typeof caps !== 'object' || Array.isArray(caps)) throw new TargetSettingsError('app.capabilities must be an object');
  if (JSON.stringify(caps).length > MAX_CAPS_BYTES) throw new TargetSettingsError('app.capabilities is too large');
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
