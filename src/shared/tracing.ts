// OpenTelemetry helpers (ARCHITECTURE.md §3.11). One trace per submission:
//
//   api POST /api/submit ──traceparent──► submission_log.traceparent + BullMQ job data
//     └► worker "judge submission" (claim, sandbox, commit_result)
//          └► commit_result copies traceparent into event_outbox
//               └► Debezium puts it in the Kafka header `traceparent`
//                    └► leaderboard / analytics "apply" spans
//
// The SDK is started by src/shared/otel.ts (node --import) only when
// OTEL_EXPORTER_OTLP_ENDPOINT is set; otherwise every call here is a cheap no-op.
import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Attributes, Context, Span } from '@opentelemetry/api';

export { SpanKind };
export const tracer = trace.getTracer('judge');

/** W3C traceparent of the active span, or null when there is none (tracing off). */
export function currentTraceparent(ctx: Context = context.active()): string | null {
  const carrier: Record<string, string> = {};
  propagation.inject(ctx, carrier);
  return carrier.traceparent ?? null;
}

/** A context whose parent is the given traceparent (or the root context). */
export function contextFromTraceparent(traceparent: string | null | undefined): Context {
  if (!traceparent) return ROOT_CONTEXT;
  return propagation.extract(ROOT_CONTEXT, { traceparent });
}

/**
 * Runs fn inside a new span (child of `parent`, default: the active context). The span
 * ends when fn settles; a thrown error is recorded and rethrown.
 */
export async function withSpan<T>(
  name: string,
  opts: { kind?: SpanKind; attributes?: Attributes; parent?: Context; isError?: (err: unknown) => boolean },
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const parent = opts.parent ?? context.active();
  const span = tracer.startSpan(name, { kind: opts.kind ?? SpanKind.INTERNAL, ...(opts.attributes ? { attributes: opts.attributes } : {}) }, parent);
  try {
    return await context.with(trace.setSpan(parent, span), () => fn(span));
  } catch (err) {
    if (opts.isError?.(err) ?? true) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
    }
    throw err;
  } finally {
    span.end();
  }
}

/** One consumed event, as far as tracing needs it. */
export type ConsumedEvent = {
  submissionId: string;
  traceparent: string | null;
  judgedAt: string; // commit_result's now(), ISO
  appendedAt: number; // broker append time (LogAppendTime), ms
};

/**
 * Two spans per consumed event, in the submission's trace (no-ops when tracing is off
 * or the event carries no traceparent):
 *
 *   "outbox → kafka (debezium)"  judgedAt → broker append time. Debezium emits no spans
 *                                itself; this one is reconstructed from those two real
 *                                timestamps (attribute span.reconstructed = true), so
 *                                the trace shows the commit-to-Kafka lag where it occurs.
 *   "<group> apply"              this consumer's processing of the batch holding it,
 *                                from batch start to after its Redis write.
 *
 * Every consumer group sees the same hop, so only one (the leaderboard) records it
 * (withHop); the others attach their apply span to the worker's span directly.
 */
export function recordConsumedEvents(
  group: string,
  events: readonly ConsumedEvent[],
  batchStart: number,
  batchEnd: number,
  withHop = true,
): void {
  for (const e of events) {
    if (!e.traceparent) continue;
    const parent = contextFromTraceparent(e.traceparent);
    const committed = Date.parse(e.judgedAt);
    let ctx = parent;
    if (withHop && Number.isFinite(committed) && Number.isFinite(e.appendedAt) && e.appendedAt >= committed) {
      const hop = tracer.startSpan('outbox → kafka (debezium)', {
        kind: SpanKind.PRODUCER,
        startTime: committed,
        attributes: { 'submission.id': e.submissionId, 'span.reconstructed': true, 'peer.service': 'kafka-connect', 'messaging.system': 'kafka' },
      }, parent);
      hop.end(e.appendedAt);
      ctx = trace.setSpan(parent, hop);
    }
    tracer.startSpan(`${group} apply`, {
      kind: SpanKind.CONSUMER,
      startTime: batchStart,
      attributes: { 'submission.id': e.submissionId, 'messaging.consumer.group.name': group, 'messaging.system': 'kafka' },
    }, ctx).end(batchEnd);
  }
}
