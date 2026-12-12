-- Best result per (user, problem): the table the hosted (pre-rewrite) version used,
-- reconstructed from its generated DB types (deleted in Phase 0).
--
-- Differences from the original schema, both deliberate:
--   * problem_id is NOT NULL: it is half of the unique key, and the worker
--     always sets it.
--   * score is numeric(12,2): the worker rounds scores to 2 decimals, and
--     numeric keeps comparisons exact for the max-merge in Phase 1.
CREATE TABLE submissions (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at        timestamptz NOT NULL DEFAULT now(),
  user_id           bigint      NOT NULL,
  problem_id        text        NOT NULL,
  score             numeric(12,2) NOT NULL,
  instruction_count bigint,
  CONSTRAINT submissions_user_problem_key UNIQUE (user_id, problem_id)
);

-- The original also had a leaderboard view (rank, user_id, total_score,
-- total_instructions). Its definition wasn't in the repo; this matches its
-- columns and the scoring rule (higher score wins, fewer instructions breaks ties).
CREATE VIEW leaderboard AS
SELECT
  rank() OVER (ORDER BY sum(score) DESC, sum(instruction_count) ASC) AS rank,
  user_id,
  sum(score)             AS total_score,
  sum(instruction_count) AS total_instructions
FROM submissions
GROUP BY user_id;
