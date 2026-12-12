-- Transactional outbox (ARCHITECTURE.md §3.4, §3.8). commit_result inserts one row per
-- judged submission in the same transaction as the result. Column names follow
-- Debezium's Outbox Event Router defaults; Debezium reads inserts from the WAL in
-- Phase 4, so there is no "sent" flag. Until then rows simply accumulate.
CREATE TABLE event_outbox (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  aggregatetype  text        NOT NULL DEFAULT 'submission',
  aggregateid    text        NOT NULL,  -- user_id: the Kafka message key (partition)
  type           text        NOT NULL DEFAULT 'submission.judged',
  payload        jsonb       NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- verify.ts checks exactly one event per DONE submission.
CREATE INDEX event_outbox_submission_idx ON event_outbox ((payload->>'submissionId'));
