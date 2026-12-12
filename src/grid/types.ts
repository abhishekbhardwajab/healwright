/**
 * healwright grid: a W3C WebDriver hub. Any WebDriver client (Selenium in
 * Java, Python, JavaScript, C#, Ruby; WebdriverIO; Appium clients) points its
 * remote URL at http(s)://<studio>/wd/hub and gets a browser (or an app on a
 * device) with per-session logs, screenshots and video, under the studio's
 * sign-in, workspaces and quotas.
 */

export type GridSessionStatus = 'queued' | 'running' | 'passed' | 'failed' | 'done' | 'error' | 'timeout' | 'stopped';

/** One WebDriver command as the session log keeps it. */
export interface GridCommand {
  /** 0-based position in the session. */
  n: number;
  at: number;
  method: string;
  /** Path after /session/<id>, e.g. "/element/abc/click". */
  path: string;
  /** Readable command name, e.g. "Click element". */
  name: string;
  /** Short, safe summary of the request (URL navigated to, locator used; typed text is masked). */
  detail?: string;
  status: number;
  durationMs: number;
  /** WebDriver error code and first line of the message when the command failed. */
  error?: string;
  /** Screenshot file taken after this command (relative to the session folder). */
  screenshot?: string;
}

export interface GridSession {
  id: string;
  tenant: string;
  workspaceId: string;
  userId: string;
  /** Set with the healwright:options capability or the healwright_executor script. */
  name?: string;
  build?: string;
  project?: string;
  status: GridSessionStatus;
  /** Why it passed or failed (healwright_executor setSessionStatus), or what ended it. */
  reason?: string;
  /** Which node served it: "local" (a browser on this server) or a relay name. */
  node: string;
  browserName?: string;
  browserVersion?: string;
  platformName?: string;
  /** Requested capabilities with secrets removed. */
  requested: Record<string, unknown>;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  lastCommandAt?: number;
  commands: number;
  errors: number;
  screenshots: number;
  /** "video.webm" when the session was recorded. */
  video?: string;
  /** Free-text notes added from the test (healwright_executor annotate). */
  annotations?: Array<{ at: number; text: string; level?: 'info' | 'warn' | 'error' }>;
}

export interface GridOptions {
  /** Most sessions at once on this server (all users). Default GRID_MAX_SESSIONS, else 4. */
  maxSessions?: number;
  /** Most sessions at once per user. Default GRID_MAX_SESSIONS_PER_USER, else maxSessions. */
  maxSessionsPerUser?: number;
  /** How long a new-session request waits for a free slot. Default GRID_QUEUE_TIMEOUT seconds, else 60 s. */
  queueTimeoutMs?: number;
  /** A session with no command for this long is ended. Default GRID_IDLE_TIMEOUT seconds, else 300 s. */
  idleTimeoutMs?: number;
  /** Hard limit on a session's length. Default 30 minutes. */
  maxDurationMs?: number;
  /** Screenshots after page-changing commands ("actions", default), only after failed commands ("errors"), or "off". */
  screenshots?: 'actions' | 'errors' | 'off';
  /** Record a video of local browser sessions. Default true (needs ffmpeg). */
  video?: boolean;
  /** Browsers this server can start. Default: from GRID_BROWSERS, else detected (see catalog.ts). */
  browsers?: import('./catalog.js').GridBrowser[];
  /** Other WebDriver servers to hand sessions to (Appium servers, Selenium nodes, device clouds). */
  relays?: import('./nodes.js').RelayConfig[];
}

/** The vendor capability clients use to name a session and set healwright options. */
export interface HealwrightCapability {
  name?: string;
  build?: string;
  project?: string;
  /** Workspace id the session belongs to (default: the caller's default workspace). */
  workspace?: string;
  video?: boolean;
  screenshots?: 'actions' | 'errors' | 'off';
  /** false = a visible window (needs a display on the server). */
  headless?: boolean;
  /** Relay name to use (when several could serve the session). */
  relay?: string;
}

export const HEALWRIGHT_CAP = 'healwright:options';
