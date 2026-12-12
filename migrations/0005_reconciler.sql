-- Reconciler support (ARCHITECTURE.md §3.9).
--
-- "Stale" is defined once, here, and used both to find rows and to give up on them,
-- so the reconciler never acts on a row that changed after it read it:
--   PENDING whose last change is older than p_pending_age_seconds (the enqueue may
--           have been lost), or
--   RUNNING whose lease expired more than p_grace_seconds ago (the holder died or
--           is cut off).
CREATE FUNCTION submission_is_stale(p_status text, p_updated_at timestamptz, p_lease_until timestamptz,
                                    p_pending_age_seconds int, p_grace_seconds int)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT (p_status = 'PENDING' AND p_updated_at < now() - make_interval(secs => p_pending_age_seconds))
      OR (p_status = 'RUNNING' AND p_lease_until < now() - make_interval(secs => p_grace_seconds))
$$;

-- Stale rows, oldest change first, at most p_limit.
CREATE FUNCTION find_stale_submissions(p_pending_age_seconds int, p_grace_seconds int, p_limit int)
RETURNS TABLE (id uuid, status text, attempts int)
LANGUAGE sql STABLE AS $$
  SELECT l.id, l.status, l.attempts
    FROM submission_log l
   WHERE l.status IN ('PENDING', 'RUNNING')
     AND submission_is_stale(l.status, l.updated_at, l.lease_until, p_pending_age_seconds, p_grace_seconds)
   ORDER BY l.updated_at
   LIMIT p_limit
$$;

-- Attempts cap reached: terminal FAILED / SYSTEM_ERROR, but only if the row is still
-- stale. A worker that claimed it in the meantime (fresh lease) or committed it keeps
-- it. Emits no event, like mark_failed.
CREATE FUNCTION fail_stale_submission(p_id uuid, p_reason text,
                                      p_pending_age_seconds int, p_grace_seconds int)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  UPDATE submission_log
     SET status = 'FAILED', verdict = 'SYSTEM_ERROR', error = p_reason,
         lease_until = NULL, updated_at = now()
   WHERE id = p_id
     AND submission_is_stale(status, updated_at, lease_until, p_pending_age_seconds, p_grace_seconds);
  RETURN FOUND;
END $$;
