-- Trace context across the pipeline (ARCHITECTURE.md §3.11, Phase 5).
--
-- The API stores the W3C traceparent of the submit request on the row. commit_result
-- copies it into the outbox row it writes, and Debezium's outbox router puts it in the
-- Kafka header `traceparent`, so the consumers continue the same trace. Keeping it on
-- the row (not only in the BullMQ job) means a job re-added by the reconciler, or lost
-- in a Redis failover, still joins the original trace. NULL when tracing is off.
ALTER TABLE submission_log ADD COLUMN traceparent text;
ALTER TABLE event_outbox ADD COLUMN traceparent text;

-- Same as 0004 apart from the outbox traceparent. Still the only writer of
-- submissions and event_outbox (CLAUDE.md invariant #3).
CREATE OR REPLACE FUNCTION commit_result(p_id uuid, p_verdict text, p_score numeric,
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

  INSERT INTO event_outbox (aggregateid, payload, traceparent)
  VALUES (v_row.user_id::text, jsonb_build_object(
    'submissionId', v_row.id, 'userId', v_row.user_id, 'problemId', v_row.problem_id,
    'verdict', p_verdict, 'score', p_score, 'instructions', p_instr,
    'judgedAt', now()), v_row.traceparent);
  RETURN true;
END $$;
