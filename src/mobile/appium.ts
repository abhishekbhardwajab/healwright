import type { AppTarget, TestCase, TestPlatform } from '../model/actions.js';

/**
 * Which app driver (Appium) servers the studio may talk to.
 *
 * A test carries capabilities and, optionally, a server URL. The server never
 * dials a URL just because a test file names it (that would let anyone who can
 * import a test make the studio send requests into its network). Allowed:
 *   - APPIUM_URL (default http://127.0.0.1:4723), the default for every test
 *   - APPIUM_ALLOWED_URLS, a comma-separated list of other servers (device clouds, a device lab)
 * Credentials for a device cloud belong in those variables, not in tests.
 */
export const DEFAULT_APPIUM_URL = 'http://127.0.0.1:4723';

export const NATIVE_PLATFORMS: ReadonlySet<TestPlatform> = new Set<TestPlatform>(['android', 'ios']);
export const isNativeMobile = (t: Pick<TestCase, 'platform'>) => !!t.platform && NATIVE_PLATFORMS.has(t.platform);

const origin = (u: string) => { const x = new URL(u); return `${x.protocol}//${x.host}${x.pathname.replace(/\/+$/, '')}`; };

export function allowedAppiumUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  const list = [env.APPIUM_URL || DEFAULT_APPIUM_URL, ...(env.APPIUM_ALLOWED_URLS ?? '').split(',')].map((s) => s.trim()).filter(Boolean);
  return [...new Set(list)];
}

/**
 * The server URL (with credentials from the environment, if configured) for a
 * test. A test may name a server by its credential-free URL; it must be one of
 * the allowed servers.
 */
export function resolveAppiumUrl(app: AppTarget | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const allowed = allowedAppiumUrls(env);
  if (!app?.serverUrl) return allowed[0];
  let want: string;
  try { want = origin(app.serverUrl); } catch { throw new Error(`Invalid app driver URL: ${app.serverUrl}`); }
  const hit = allowed.find((a) => { try { return origin(a) === want; } catch { return false; } });
  if (!hit) throw new Error(`App driver ${want} is not allowed on this studio. Ask an admin to add it to APPIUM_ALLOWED_URLS.`);
  return hit;
}

/** Credential-free server URLs, for the studio's picker. */
export function appiumServersForDisplay(env: NodeJS.ProcessEnv = process.env): string[] {
  return allowedAppiumUrls(env).map((u) => { try { return origin(u); } catch { return u; } });
}

/**
 * Capabilities sent to Appium: the test's own, with the platform name and a
 * default automation driver filled in. Keys without a vendor prefix other than
 * the W3C standard ones get the "appium:" prefix Appium 2+ requires.
 */
export function sessionCapabilities(t: Pick<TestCase, 'platform' | 'app'>): Record<string, unknown> {
  const W3C = new Set(['browserName', 'browserVersion', 'platformName', 'acceptInsecureCerts', 'pageLoadStrategy', 'proxy', 'setWindowRect', 'timeouts', 'strictFileInteractability', 'unhandledPromptBehavior', 'webSocketUrl']);
  const caps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(t.app?.capabilities ?? {})) caps[W3C.has(k) || k.includes(':') ? k : `appium:${k}`] = v;
  caps.platformName ??= t.platform === 'ios' ? 'iOS' : 'Android';
  caps['appium:automationName'] ??= t.platform === 'ios' ? 'XCUITest' : 'UiAutomator2';
  caps['appium:newCommandTimeout'] ??= 300;
  return caps;
}
