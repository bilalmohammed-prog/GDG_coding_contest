-- Every accepted submission, written BEFORE it is enqueued (ARCHITECTURE.md §3.4).
-- Postgres is the source of truth: the BullMQ job only carries this row's id.
--
-- user_id is bigint, not text as first sketched: it must match submissions.user_id,
-- which commit_result inserts into (Postgres has no implicit text -> bigint cast).
CREATE TABLE submission_log (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          bigint      NOT NULL,
  problem_id       text        NOT NULL,
  idempotency_key  text        NOT NULL,
  code             text        NOT NULL,
  language         text        NOT NULL,
  status           text        NOT NULL DEFAULT 'PENDING',
  verdict          text,
  score            numeric(12,2),
  instructions     bigint,
  error            text,
  attempts         int         NOT NULL DEFAULT 0,  -- times a worker claimed it
  worker_id        text,                            -- holder of the current lease
  lease_until      timestamptz,                     -- the claim expires at this time
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT submission_log_status_check
    CHECK (status IN ('PENDING', 'RUNNING', 'DONE', 'FAILED')),
  CONSTRAINT submission_log_user_idem_key UNIQUE (user_id, idempotency_key)
);

-- The reconciler (Phase 2) scans for stale PENDING / expired RUNNING rows.
CREATE INDEX submission_log_status_updated_idx ON submission_log (status, updated_at);
