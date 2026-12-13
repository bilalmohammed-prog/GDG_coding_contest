// OpenTelemetry bootstrap, loaded before the service with `node --import`:
//
//   node --import ./dist/src/shared/otel.js dist/src/api/server.js
//
// It must run first: the instrumentations patch http, express, pg and ioredis as they
// are loaded. The import-in-the-middle hook lets them patch modules loaded through ESM
// imports. With OTEL_EXPORTER_OTLP_ENDPOINT unset, it does nothing.
import { register } from 'node:module';
import { config } from './config.js';

if (config.otelEndpoint) {
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);

  const [{ startNodeSdk }, { OTLPTraceExporter }, { BatchSpanProcessor }, http, express, pgi, ioredis] = await Promise.all([
    import('@opentelemetry/sdk-node'),
    import('@opentelemetry/exporter-trace-otlp-http'),
    import('@opentelemetry/sdk-trace'),
    import('@opentelemetry/instrumentation-http'),
    import('@opentelemetry/instrumentation-express'),
    import('@opentelemetry/instrumentation-pg'),
    import('@opentelemetry/instrumentation-ioredis'),
  ]);

  const quiet = new Set(['/healthz', '/metrics', '/nginx-healthz']);
  const sdk = startNodeSdk({
    logLevel: 'error',
    resourceAttributes: { 'service.name': config.serviceName },
    spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${config.otelEndpoint.replace(/\/$/, '')}/v1/traces` }) })],
    metricReaders: [],
    logRecordProcessors: [],
    instrumentations: [
      new http.HttpInstrumentation({
        // Probes and scrapes every few seconds would bury the submission traces.
        ignoreIncomingRequestHook: (req) => quiet.has((req.url ?? '').split('?')[0] ?? ''),
        // Outgoing HTTP is only the OTLP exporter itself and Docker-free health calls.
        ignoreOutgoingRequestHook: () => true,
      }),
      new express.ExpressInstrumentation(),
      // Only inside a submission's trace: BullMQ polls Redis and the reconciler queries
      // Postgres constantly, which would otherwise make thousands of root spans.
      new pgi.PgInstrumentation({ requireParentSpan: true }),
      new ioredis.IORedisInstrumentation({ requireParentSpan: true }),
    ],
  });

  const flush = () => void sdk.shutdown().catch(() => undefined);
  process.once('beforeExit', flush);
  // Services exit from their own SIGTERM handlers; flush spans first.
  process.prependListener('SIGTERM', flush);
  process.prependListener('SIGINT', flush);
}
