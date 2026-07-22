import { redis } from "../redis.js";
import type { RateLimitConfig, RateLimitResult, RateLimiterStrategy } from "./types.js";

/**
 * Token Bucket
 * -------------
 * A bucket holds up to `limit` tokens. Tokens refill continuously at
 * `limit / windowMs` tokens per ms. Each request consumes one token;
 * if the bucket is empty, the request is denied.
 *
 * The key property that distinguishes this from the window algorithms:
 * it explicitly *allows bursts* up to the bucket capacity, then throttles
 * to the steady refill rate — which matches real traffic patterns far
 * better than a hard window cutoff (e.g. a user opening 20 tabs at once
 * shouldn't be punished the same way as a sustained flood). This is
 * what AWS, Stripe, and most cloud API gateways use under the hood.
 *
 * State is a Redis hash `{tokens, lastRefillTs}` per key, updated
 * atomically in Lua so concurrent requests compute the refill and the
 * decrement as one indivisible step.
 */
const SCRIPT = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refillRatePerMs = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local windowMs = tonumber(ARGV[4])

local bucket = redis.call('HMGET', key, 'tokens', 'lastRefill')
local tokens = tonumber(bucket[1])
local lastRefill = tonumber(bucket[2])

if tokens == nil then
  tokens = capacity
  lastRefill = now
end

local elapsed = math.max(0, now - lastRefill)
local refilled = math.min(capacity, tokens + elapsed * refillRatePerMs)

if refilled >= 1 then
  refilled = refilled - 1
  redis.call('HMSET', key, 'tokens', refilled, 'lastRefill', now)
  redis.call('PEXPIRE', key, windowMs * 2)
  return {1, math.floor(refilled)}
else
  redis.call('HMSET', key, 'tokens', refilled, 'lastRefill', now)
  redis.call('PEXPIRE', key, windowMs * 2)
  local msToNextToken = (1 - refilled) / refillRatePerMs
  return {0, 0, msToNextToken}
end
`;

export class TokenBucketLimiter implements RateLimiterStrategy {
  readonly name = "token-bucket" as const;

  async check(config: RateLimitConfig): Promise<RateLimitResult> {
    const redisKey = `rl:tb:${config.key}`;
    const now = Date.now();
    const refillRatePerMs = config.limit / config.windowMs;

    const result = (await redis.eval(
      SCRIPT,
      1,
      redisKey,
      config.limit,
      refillRatePerMs,
      now,
      config.windowMs
    )) as [number, number, number?];

    const [allowedFlag, remaining, retryAfter] = result;

    return {
      allowed: allowedFlag === 1,
      remaining,
      retryAfterMs: allowedFlag === 1 ? 0 : Math.ceil(retryAfter ?? 0),
      algorithm: this.name,
    };
  }
}
