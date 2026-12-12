-- Token bucket, one atomic step (ARCHITECTURE.md §3.3).
-- Redis runs a script without interleaving other commands, so two API replicas can
-- never both spend a bucket's last token.
--
-- KEYS[1]  bucket key, e.g. rl:user:42
-- ARGV[1]  capacity (burst size), tokens
-- ARGV[2]  refill rate, tokens per millisecond
-- ARGV[3]  now in ms (tests only); empty = Redis's own clock, so the time is the same
--          for every replica and API clock skew doesn't matter
--
-- Returns { allowed (1/0), tokens left (floored), ms until a token is available (0 if allowed) }

local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_per_ms = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
if not now then
  local t = redis.call('TIME')
  now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end

local state = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])
if tokens == nil or ts == nil then
  -- New (or expired) bucket starts full.
  tokens = capacity
  ts = now
end

-- Refill for the time since the last call. A clock that went backwards refills nothing.
if now > ts then
  tokens = math.min(capacity, tokens + (now - ts) * refill_per_ms)
  ts = now
end

local allowed = 0
local retry_ms = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retry_ms = math.ceil((1 - tokens) / refill_per_ms)
end

redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', tostring(ts))
-- Expire once the bucket would be full again: a full bucket and a missing key are the
-- same state, so idle users cost no memory.
redis.call('PEXPIRE', key, math.ceil((capacity - tokens) / refill_per_ms) + 1000)

return { allowed, math.floor(tokens), retry_ms }
