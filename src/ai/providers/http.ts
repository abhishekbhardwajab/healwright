import { AiUnavailableError } from '../types.js';
import type { FetchLike } from './types.js';

/** Default wait for a model answer. Plans can take minutes. */
export const MODEL_TIMEOUT_MS = 10 * 60_000;

/**
 * POSTs JSON to a model endpoint and returns the parsed reply, turning HTTP
 * failures into AiUnavailableError with a message a user can act on. The
 * error text never includes request headers (they hold the API key).
 */
export async function postJson(fetchFn: FetchLike, url: string, headers: Record<string, string>, body: unknown, label: string, timeoutMs = MODEL_TIMEOUT_MS): Promise<any> {
  let res;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new AiUnavailableError(`Could not reach ${label}: ${why}`);
  }
  const text = await res.text();
  let json: any;
  try { json = text ? JSON.parse(text) : {}; } catch { json = undefined; }
  if (!res.ok) {
    const detail = String(json?.error?.message ?? json?.message ?? json?.error ?? text).slice(0, 300);
    if (res.status === 401 || res.status === 403) throw new AiUnavailableError(`${label} rejected the credentials (HTTP ${res.status}). Check the API key. ${detail}`.trim());
    if (res.status === 429) throw new AiUnavailableError(`${label} rate limit reached; try again shortly.`);
    if (res.status === 404) throw new AiUnavailableError(`${label} has no such model or deployment (HTTP 404). ${detail}`.trim());
    throw new AiUnavailableError(`${label} error ${res.status}: ${detail}`);
  }
  if (json === undefined) throw new AiUnavailableError(`${label} returned something that is not JSON.`);
  return json;
}

/** Joins a base URL and a path without doubling or dropping slashes. */
export const joinUrl = (base: string, p: string) => `${base.replace(/\/+$/, '')}/${p.replace(/^\/+/, '')}`;
