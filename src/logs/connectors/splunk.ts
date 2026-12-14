import { LogSourceError, levelRank, type LogConnector, type LogEntry } from '../types.js';
import { baseUrl, call, entry, firstOf, keep } from './common.js';

/** Words that mark error lines; Splunk's keyword search ignores case. */
const ERROR_WORDS = '(error OR fatal OR critical OR exception OR panic OR severe OR failed OR traceback)';
const WARN_WORDS = '(warn OR warning OR error OR fatal OR critical OR exception OR panic OR severe OR failed OR traceback)';

/**
 * Splunk Enterprise or Splunk Cloud, through the REST search API
 * (search/jobs/export streams results without creating a saved job).
 */
export const splunkConnector: LogConnector = {
  kind: 'splunk',
  label: 'Splunk',
  description: 'Search Splunk (Enterprise or Cloud) for errors logged while each run was going on.',
  fields: [
    { key: 'baseUrl', label: 'Splunk REST API URL', required: true, type: 'url', placeholder: 'https://splunk.your-company.com:8089', help: 'The management port (8089), not the web UI. Splunk Cloud: https://<stack>.splunkcloud.com:8089' },
    { key: 'token', label: 'Authentication token', secret: true, required: true, help: 'Settings → Tokens. Use a token of a user that can search the indexes below.' },
  ],
  queryHelp: 'SPL that picks your app\'s logs, without time limits (healwright adds the run\'s time window). Start with | for a full pipeline.',
  queryPlaceholder: 'index=shop sourcetype=checkout-api',

  validate(config, secrets, http) {
    baseUrl(config, http, 'baseUrl', 'Splunk URL');
    if (!secrets.token) throw new LogSourceError('An authentication token is required');
  },

  async search(q, t, http) {
    const base = baseUrl(t.config, http, 'baseUrl', 'Splunk URL');
    const user = q.query.trim();
    let spl = user.startsWith('|') ? user : `search ${user || 'index=*'}`;
    if (!user.startsWith('|') && levelRank(q.minLevel) >= levelRank('warn')) spl += ` ${levelRank(q.minLevel) >= levelRank('error') ? ERROR_WORDS : WARN_WORDS}`;
    spl += ` | head ${q.limit}`;
    const form = new URLSearchParams({ search: spl, earliest_time: (q.from / 1000).toFixed(3), latest_time: (q.to / 1000).toFixed(3), output_mode: 'json' });
    const res = await call(http, `${base}/services/search/jobs/export`, {
      method: 'POST', body: form.toString(),
      headers: { authorization: `Bearer ${t.secrets.token}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    }, t.secrets, 'Splunk');
    const out: Array<LogEntry | undefined> = [];
    // One JSON object per line: {"preview":false,"result":{...}}; errors come as {"messages":[...]}.
    for (const line of res.text.split('\n')) {
      if (!line.trim()) continue;
      let o: { result?: Record<string, unknown>; messages?: Array<{ type?: string; text?: string }> };
      try { o = JSON.parse(line); } catch { continue; }
      const fatal = o.messages?.find((m) => m.type === 'FATAL' || m.type === 'ERROR');
      if (fatal && !o.result) throw new LogSourceError(`Splunk could not run the search: ${String(fatal.text ?? '').slice(0, 200)}`);
      const r = o.result;
      if (!r) continue;
      out.push(entry({
        ts: firstOf(r, ['_time']),
        message: firstOf(r, ['_raw', 'message', 'msg']),
        level: firstOf(r, ['log_level', 'level', 'severity', 'loglevel', 'status']),
        service: firstOf(r, ['service', 'app', 'sourcetype']),
        host: firstOf(r, ['host']),
        traceId: firstOf(r, ['trace_id', 'traceId', 'trace.id']),
      }));
    }
    return keep(out, q);
  },
};
