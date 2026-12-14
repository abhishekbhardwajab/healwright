import { LogSourceError, type LogConnector, type LogEntry } from '../types.js';
import { baseUrl, basic, call, entry, firstOf, json, keep, levelsFrom } from './common.js';

/** Elasticsearch, Elastic Cloud or OpenSearch (the _search API is the same). */
export const elasticConnector: LogConnector = {
  kind: 'elastic',
  label: 'Elasticsearch / OpenSearch',
  description: 'Search an Elasticsearch, Elastic Cloud or OpenSearch index (ELK, Kibana) for errors during each run.',
  fields: [
    { key: 'baseUrl', label: 'Elasticsearch URL', required: true, type: 'url', placeholder: 'https://my-deployment.es.eu-west-1.aws.found.io' },
    { key: 'index', label: 'Index or pattern', default: 'logs-*', placeholder: 'logs-*', help: 'Comma-separated names; * allowed.' },
    { key: 'timeField', label: 'Time field', default: '@timestamp' },
    { key: 'apiKey', label: 'API key', secret: true, help: 'Encoded API key (Kibana → Stack Management → API keys). Or use a user and password below.' },
    { key: 'username', label: 'User' },
    { key: 'password', label: 'Password', secret: true },
  ],
  queryHelp: 'Lucene / query string syntax. healwright adds a level filter and the run\'s time window.',
  queryPlaceholder: 'service.name:checkout AND labels.env:staging',

  validate(config, secrets, http) {
    baseUrl(config, http, 'baseUrl', 'Elasticsearch URL');
    if (!/^[\w\-.*,]{1,200}$/.test(String(config.index ?? 'logs-*'))) throw new LogSourceError('Index must be index names or patterns, like logs-* or app-logs,api-logs');
    if (!/^[\w@.\-]{1,100}$/.test(String(config.timeField ?? '@timestamp'))) throw new LogSourceError('Time field must be a field name like @timestamp');
    if (!secrets.apiKey && !(config.username && secrets.password)) throw new LogSourceError('Give an API key, or a user and password');
  },

  async search(q, t, http) {
    const base = baseUrl(t.config, http, 'baseUrl', 'Elasticsearch URL');
    const index = String(t.config.index || 'logs-*');
    const timeField = String(t.config.timeField || '@timestamp');
    const levels = levelsFrom(q.minLevel);
    const names = levels.flatMap((l) => [l, l.toUpperCase(), ...(l === 'warn' ? ['warning', 'WARNING'] : []), ...(l === 'fatal' ? ['critical', 'CRITICAL'] : [])]);
    const filter: unknown[] = [{ range: { [timeField]: { gte: q.from, lte: q.to, format: 'epoch_millis' } } }];
    if (q.minLevel !== 'debug') {
      filter.push({ bool: { minimum_should_match: 1, should: [
        { terms: { 'log.level': names } }, { terms: { level: names } }, { terms: { severity: names } },
        ...(q.minLevel === 'info' ? [] : [{ match_phrase: { message: 'exception' } }, { match_phrase: { message: q.minLevel === 'warn' ? 'warn' : 'error' } }]),
      ] } });
    }
    const must = q.query.trim() ? [{ query_string: { query: q.query.trim() } }] : [];
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json',
      authorization: t.secrets.apiKey ? `ApiKey ${t.secrets.apiKey}` : basic(String(t.config.username), t.secrets.password ?? '') };
    const res = await call(http, `${base}/${index.split(',').map(encodeURIComponent).join(',')}/_search`, {
      method: 'POST', headers,
      body: JSON.stringify({ size: q.limit, sort: [{ [timeField]: 'asc' }], query: { bool: { filter, must } } }),
    }, t.secrets, 'Elasticsearch');
    const body = json(res, 'Elasticsearch') as { hits?: { hits?: Array<{ _source?: Record<string, unknown> }> } };
    const out: Array<LogEntry | undefined> = (body.hits?.hits ?? []).map((h) => {
      const s = h._source ?? {};
      return entry({
        ts: firstOf(s, [timeField, '@timestamp', 'timestamp']),
        message: firstOf(s, ['message', 'error.message', 'log.original', 'msg']),
        level: firstOf(s, ['log.level', 'level', 'severity']),
        service: firstOf(s, ['service.name', 'service', 'kubernetes.container.name', 'app']),
        host: firstOf(s, ['host.name', 'host.hostname', 'host']),
        traceId: firstOf(s, ['trace.id', 'traceId', 'trace_id']),
      });
    });
    return keep(out, q);
  },
};
