-- State transitions of submission_log (ARCHITECTURE.md §3.6). Workers change a
-- submission only through these functions (CLAUDE.md invariant #3).
--
--   PENDING --claim--> RUNNING --commit--> DONE (final)
--      ^                  |
--      +--release/lease---+--mark_failed--> FAILED (claimable again, e.g. DLQ replay)

-- Claim a submission with a lease. Returns:
--   'CLAIMED'  this worker now holds it: judge it
--   'DONE'     already judged: skip
--   'RUNNING'  another worker holds a live lease: back off and retry
--   'MISSING'  no such row
-- The lease length is a parameter (LEASE_SECONDS) so it lives in config, and must
-- exceed the worst-case judge time (CLAUDE.md invariant #5). Lease checks use
-- Postgres now(), a single clock, so skew between worker machines doesn't matter.
CREATE FUNCTION claim_submission(p_id uuid, p_worker text, p_lease_seconds int)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_status text;
BEGIN
  UPDATE submission_log
     SET status = 'RUNNING', attempts = attempts + 1, worker_id = p_worker,
         lease_until = now() + make_interval(secs => p_lease_seconds), updated_at = now()
   WHERE id = p_id
     AND (status IN ('PENDING', 'FAILED')
          OR (status = 'RUNNING' AND lease_until < now()));
  IF FOUND THEN RETURN 'CLAIMED'; END IF;

  SELECT status INTO v_status FROM submission_log WHERE id = p_id;
  RETURN coalesce(v_status, 'MISSING');
END $$;

-- Commit a verdict: mark DONE (first commit wins), max-merge the best score, and
-- emit the outbox event, all in one transaction. Returns false for a duplicate run,
-- which changes nothing and emits nothing.
CREATE FUNCTION commit_result(p_id uuid, p_verdict text, p_score numeric,
                              p_instr bigint, p_error text)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v_row submission_log;
BEGIN
  UPDATE submission_log
     SET status = 'DONE', verdict = p_verdict, score = p_score,
         instructions = p_instr, error = p_error,
         lease_until = NULL, updated_at = now()
   WHERE id = p_id AND status <> 'DONE'
  RETURNING * INTO v_row;

  IF NOT FOUND THEN RETURN false; END IF;

  -- Zero scores are never stored in submissions (unchanged from Phase 0).
  -- Higher score wins; equal score with fewer instructions wins. Order-independent.
  IF p_score > 0 THEN
    INSERT INTO submissions (user_id, problem_id, score, instruction_count)
    VALUES (v_row.user_id, v_row.problem_id, p_score, p_instr)
    ON CONFLICT (user_id, problem_id) DO UPDATE
      SET score = excluded.score, instruction_count = excluded.instruction_count
      WHERE excluded.score > submissions.score
         OR (excluded.score = submissions.score
             AND excluded.instruction_count < submissions.instruction_count);
  END IF;

  INSERT INTO event_outbox (aggregateid, payload)
  VALUES (v_row.user_id::text, jsonb_build_object(
    'submissionId', v_row.id, 'userId', v_row.user_id, 'problemId', v_row.problem_id,
    'verdict', p_verdict, 'score', p_score, 'instructions', p_instr,
    'judgedAt', now()));
  RETURN true;
END $$;

-- Give a claim back after an infrastructure error, so a retry can claim it at once.
-- Only the lease holder can release, and only while it is still RUNNING.
CREATE FUNCTION release_submission(p_id uuid, p_worker text)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  UPDATE submission_log
     SET status = 'PENDING', worker_id = NULL, lease_until = NULL, updated_at = now()
   WHERE id = p_id AND status = 'RUNNING' AND worker_id = p_worker;
  RETURN FOUND;
END $$;

-- Retries exhausted: terminal FAILED with a SYSTEM_ERROR-style verdict. Never
-- overwrites a DONE row, and emits no event (events describe judged results).
CREATE FUNCTION mark_failed(p_id uuid, p_verdict text, p_reason text)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  UPDATE submission_log
     SET status = 'FAILED', verdict = p_verdict, error = p_reason,
         lease_until = NULL, updated_at = now()
   WHERE id = p_id AND status <> 'DONE';
  RETURN FOUND;
END $$;
