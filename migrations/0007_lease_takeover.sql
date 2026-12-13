-- claim_submission tells a takeover apart from a first claim (Phase 5 metrics:
-- lease_takeovers_total, DEMO.md Step 3). Same states as 0004, plus:
--   'TAKEN_OVER'  this worker now holds it, after another worker's lease expired
--                 (the holder died, froze or was cut off): judge it, like CLAIMED
-- The row is locked first so the old status read and the update are one decision.
CREATE OR REPLACE FUNCTION claim_submission(p_id uuid, p_worker text, p_lease_seconds int)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_status text;
  v_lease  timestamptz;
BEGIN
  SELECT status, lease_until INTO v_status, v_lease
    FROM submission_log WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'MISSING'; END IF;

  IF v_status IN ('PENDING', 'FAILED') OR (v_status = 'RUNNING' AND v_lease < now()) THEN
    UPDATE submission_log
       SET status = 'RUNNING', attempts = attempts + 1, worker_id = p_worker,
           lease_until = now() + make_interval(secs => p_lease_seconds), updated_at = now()
     WHERE id = p_id;
    RETURN CASE WHEN v_status = 'RUNNING' THEN 'TAKEN_OVER' ELSE 'CLAIMED' END;
  END IF;

  RETURN v_status;
END $$;
