import type { LogConnector } from '../types.js';
import { splunkConnector } from './splunk.js';
import { lokiConnector } from './loki.js';
import { datadogConnector } from './datadog.js';
import { elasticConnector } from './elastic.js';
import { httpConnector } from './http.js';

export const BUILTIN_CONNECTORS: LogConnector[] = [splunkConnector, lokiConnector, datadogConnector, elasticConnector, httpConnector];

export function connectorRegistry(extra: LogConnector[] = []): Map<string, LogConnector> {
  return new Map([...BUILTIN_CONNECTORS, ...extra].map((c) => [c.kind, c]));
}
