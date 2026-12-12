-- Counts one judged event exactly once (src/analytics/consumer.ts).
-- KEYS[1] seen set, KEYS[2] verdict hash for the problem, KEYS[3] duplicate counter
-- ARGV[1] submission id, ARGV[2] verdict
-- Returns 1 if counted, 0 if this submission was already counted (a re-sent event).
if redis.call('SADD', KEYS[1], ARGV[1]) == 1 then
  redis.call('HINCRBY', KEYS[2], ARGV[2], 1)
  return 1
end
redis.call('INCR', KEYS[3])
return 0
