import { redis } from "../redis.js";
import type { RateLimitConfig, RateLimitResult, RateLimiterStrategy } from "./types.js";

/**
 * Fixed Window Counter
 * --------------------
 * Divides time into fixed-size buckets (e.g. 00:00-00:10, 00:10-00:20)
 * and counts requests per bucket. Dead simple, cheap (one key, one INCR),
 * but has a well-known flaw worth explaining in an interview: a client
 * can burst up to 2x the limit by timing requests around a window
 * boundary — e.g. 100 requests at 00:09.9 and another 100 at 00:10.1
 * both pass, even though only 10s separates them.
 *
 * The INCR + PEXPIRE pair is wrapped in a Lua script so it's atomic
 * across concurrent requests hitting different app instances at once —
 * without that, two instances could both read count=99 and both allow
 * request #100, blowing past the limit.
 */
const SCRIPT = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])

local count = redis.call('INCR', key)
if count == 1 then
  redis.call('PEXPIRE', key, windowMs)
end
local ttl = redis.call('PTTL', key)

if count > limit then
  return {0, 0, ttl}
else
  return {1, limit - count, ttl}
end
`;

export class FixedWindowLimiter implements RateLimiterStrategy {
  readonly name = "fixed-window" as const;

  async check(config: RateLimitConfig): Promise<RateLimitResult> {
    const redisKey = `rl:fw:${config.key}`;
    const [allowedFlag, remaining, ttl] = (await redis.eval(
      SCRIPT,
      1,
      redisKey,
      config.limit,
      config.windowMs
    )) as [number, number, number];

    return {
      allowed: allowedFlag === 1,
      remaining,
      retryAfterMs: allowedFlag === 1 ? 0 : ttl,
      algorithm: this.name,
    };
  }
}
