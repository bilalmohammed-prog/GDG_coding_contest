// Structured JSON logs (pino), ARCHITECTURE.md §3.11. Every line carries the service,
// node and version (APP_VERSION); job-scoped lines add submissionId, workerId and attempt through child
// loggers (logger.child({...})); lines written inside a span carry its traceId and
// spanId, so a log line leads straight to its trace in Jaeger.
import os from 'node:os';
import { trace } from '@opentelemetry/api';
import pino from 'pino';
import type { Logger } from 'pino';
import { config } from './config.js';

export type { Logger };

export const logger: Logger = pino({
  level: config.logLevel,
  base: { service: config.serviceName, nodeId: os.hostname(), version: config.appVersion },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (label) => ({ level: label }) },
  mixin() {
    const span = trace.getActiveSpan();
    if (!span) return {};
    const { traceId, spanId } = span.spanContext();
    return { traceId, spanId };
  },
});

/** A logger for one module, e.g. getLogger('reconciler'). */
export function getLogger(component: string): Logger {
  return logger.child({ component });
}
