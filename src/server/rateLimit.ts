/**
 * Token-bucket rate limiting for the HTTP API and the WebSocket.
 *
 * Buckets are keyed by a string the server derives from each request. A local
 * install keys by signed-in person, and by client address for callers who are not
 * signed in; a multi-tenant deployment keys by tenant id
 * (and can give each plan its own rule) by passing its own `key` function and,
 * when running several instances, a shared BucketStore (e.g. Redis) instead of
 * the in-memory one.
 */
export interface RateRule {
  /** Burst size: requests allowed at once. */
  capacity: number;
  /** Sustained rate: tokens added back per second. */
  refillPerSec: number;
}

export interface TakeResult { ok: boolean; retryAfterMs: number; remaining: number }

/** Where bucket state lives. Swap for a shared store when running more than one instance. */
export interface BucketStore {
  take(key: string, rule: RateRule, cost?: number, now?: number): TakeResult;
}

export class MemoryBucketStore implements BucketStore {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private sweeps = 0;

  take(key: string, rule: RateRule, cost = 1, now = Date.now()): TakeResult {
    let b = this.buckets.get(key);
    if (!b) { b = { tokens: rule.capacity, at: now }; this.buckets.set(key, b); }
    b.tokens = Math.min(rule.capacity, b.tokens + ((now - b.at) / 1000) * rule.refillPerSec);
    b.at = now;
    if (++this.sweeps % 1000 === 0) this.sweep(now);
    if (b.tokens >= cost) { b.tokens -= cost; return { ok: true, retryAfterMs: 0, remaining: Math.floor(b.tokens) }; }
    return { ok: false, retryAfterMs: Math.ceil(((cost - b.tokens) / rule.refillPerSec) * 1000), remaining: 0 };
  }

  /** Drop idle buckets so memory stays bounded. A bucket idle for a full refill is identical to a new one. */
  private sweep(now: number) {
    for (const [k, b] of this.buckets) if (now - b.at > 10 * 60_000) this.buckets.delete(k);
  }
}

export interface RateLimitConfig {
  /** Every /api request. */
  api: RateRule;
  /** Costly endpoints: starting recordings, runs, and AI calls (each uses a browser or the model). */
  expensive: RateRule;
  /** Inbound WebSocket messages (mouse/keyboard input from the studio's live view). Excess messages are dropped. */
  wsMessages: RateRule;
  /** Open WebSocket connections per key. */
  wsConnections: number;
}

/**
 * Defaults sized so one person using the studio never notices them (the UI
 * makes a handful of calls per action, and live input is throttled by the
 * browser to well under the WS rate) while a runaway script or a flood is cut off.
 */
export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  api: { capacity: 300, refillPerSec: 10 },
  expensive: { capacity: 20, refillPerSec: 0.5 },
  wsMessages: { capacity: 400, refillPerSec: 200 },
  wsConnections: 20,
};

export class RateLimiter {
  readonly cfg: RateLimitConfig;
  private wsOpen = new Map<string, number>();

  constructor(cfg: Partial<RateLimitConfig> = {}, private store: BucketStore = new MemoryBucketStore()) {
    this.cfg = { ...DEFAULT_RATE_LIMITS, ...cfg };
  }

  take(kind: 'api' | 'expensive' | 'wsMessages', key: string, cost = 1): TakeResult {
    return this.store.take(`${kind}:${key}`, this.cfg[kind], cost);
  }

  /** Reserve a WebSocket slot; returns a release function, or null when the key is at its limit. */
  openSocket(key: string): (() => void) | null {
    const n = this.wsOpen.get(key) ?? 0;
    if (n >= this.cfg.wsConnections) return null;
    this.wsOpen.set(key, n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.wsOpen.get(key) ?? 1) - 1;
      if (left <= 0) this.wsOpen.delete(key); else this.wsOpen.set(key, left);
    };
  }
}

/** Routes that start a browser, call the model, or check a password. */
export function isExpensive(method: string, p: string): boolean {
  if (/^\/api\/auth\/sso\/[^/]+\/(start|callback)$/.test(p)) return true; // each one calls out to an identity provider
  if (method === 'PUT' && p === '/api/auth/password') return true; // checks a password
  if (method !== 'POST') return false;
  if (p === '/api/auth/sso/token') return true;
  return p === '/api/sessions' || p === '/api/auth/login' || p === '/api/auth/setup' || p === '/api/auth/accept-invite' || /^\/api\/tests\/[^/]+\/run$/.test(p) || /^\/api\/tests\/[^/]+\/ai\/edit$/.test(p) || /^\/api\/executions\/[^/]+\/a11y\/[^/]+\/explain$/.test(p) || /^\/api\/workspaces\/[^/]+\/runs$/.test(p) || /^\/api\/workspaces\/[^/]+\/integrations\/[^/]+\/test$/.test(p)
    // Website check-ups open a browser.
    || /^\/api\/workspaces\/[^/]+\/site-checks$/.test(p)
    // AI model page: a connection check calls the provider.
    || /^\/api\/workspaces\/[^/]+\/ai\/test$/.test(p)
    // QA planner: generating a plan calls the AI; documents are parsed (PDF) or fetched (Confluence).
    || /^\/api\/workspaces\/[^/]+\/planner\/(plans|docs|docs\/confluence|plans\/[^/]+\/cases\/[^/]+\/write)$/.test(p);
}
