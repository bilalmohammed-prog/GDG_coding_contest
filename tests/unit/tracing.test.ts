// src/shared/tracing.ts and the Kafka traceparent header: the trace context survives
// the hops it is carried across (string column, Kafka header), and consumers attach
// their spans to the submission's trace.
import { propagation, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { traceparentHeader } from '../../src/shared/kafka.js';
import { contextFromTraceparent, currentTraceparent, recordConsumedEvents } from '../../src/shared/tracing.js';

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const TP = `00-${TRACE_ID}-b7ad6b7169203331-01`;
const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

beforeAll(() => {
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);
});
afterAll(() => {
  trace.disable();
  propagation.disable();
});

describe('traceparent round trip', () => {
  it('extracts and re-injects the same context', () => {
    expect(currentTraceparent(contextFromTraceparent(TP))).toBe(TP);
  });

  it('is null without a context', () => {
    expect(currentTraceparent(contextFromTraceparent(null))).toBeNull();
  });
});

describe('traceparentHeader', () => {
  it('reads the bare W3C value Debezium puts in the header', () => {
    expect(traceparentHeader({ headers: { traceparent: Buffer.from(TP) } })).toBe(TP);
  });
  it('accepts a JSON-quoted value', () => {
    expect(traceparentHeader({ headers: { traceparent: Buffer.from(`"${TP}"`) } })).toBe(TP);
  });
  it('ignores a missing, null or malformed header', () => {
    expect(traceparentHeader({ headers: {} })).toBeNull();
    expect(traceparentHeader({})).toBeNull();
    expect(traceparentHeader({ headers: { traceparent: Buffer.from('null') } })).toBeNull();
  });
});

describe('recordConsumedEvents', () => {
  it('adds the Debezium hop and the consumer span to the submission trace', async () => {
    exporter.reset();
    const judgedAt = '2026-12-13T10:00:00.000Z';
    const appended = Date.parse(judgedAt) + 512;
    recordConsumedEvents('leaderboard', [
      { submissionId: 's1', traceparent: TP, judgedAt, appendedAt: appended },
      { submissionId: 's2', traceparent: null, judgedAt, appendedAt: appended }, // untraced: skipped
    ], appended + 10, appended + 15);

    await provider.forceFlush(); // SimpleSpanProcessor exports asynchronously
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name).sort()).toEqual(['leaderboard apply', 'outbox → kafka (debezium)']);
    const hop = spans.find((s) => s.name.startsWith('outbox'))!;
    const apply = spans.find((s) => s.name === 'leaderboard apply')!;
    for (const s of spans) expect(s.spanContext().traceId).toBe(TRACE_ID);
    expect(hop.parentSpanContext?.spanId).toBe('b7ad6b7169203331');
    expect(apply.parentSpanContext?.spanId).toBe(hop.spanContext().spanId);
    // The hop spans exactly commit -> broker append: 512 ms.
    const ms = (t: [number, number]) => t[0] * 1000 + t[1] / 1e6;
    expect(ms(hop.endTime) - ms(hop.startTime)).toBeCloseTo(512, 0);
    expect(hop.attributes['span.reconstructed']).toBe(true);
  });

  it('without the hop, parents the apply span on the worker span', async () => {
    exporter.reset();
    recordConsumedEvents('analytics', [{ submissionId: 's1', traceparent: TP, judgedAt: '2026-12-13T10:00:00.000Z', appendedAt: Date.now() }], 1, 2, false);
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name)).toEqual(['analytics apply']);
    expect(spans[0]!.parentSpanContext?.spanId).toBe('b7ad6b7169203331');
  });
});
