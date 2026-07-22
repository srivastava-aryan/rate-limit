# Design: Distributed Rate Limiter

This is written the way I'd actually walk an interviewer through it —
requirements, algorithm choice, the concurrency problem, then how it scales.

## 1. Requirements

**Functional**
- Limit requests per key (user, IP, or API key) to N requests per window.
- Return a clear signal to blocked clients (429 + `Retry-After`) so they
  back off instead of retrying immediately.
- Support multiple limiting strategies, since different endpoints want
  different behavior (login attempts want a strict log; a public read API
  wants something cheap that scales).

**Non-functional**
- Must work correctly across multiple app server instances — a rate limiter
  that only tracks state in local memory is not a distributed rate limiter,
  it's four separate wrong ones.
- Low latency: the limiter sits in the hot path of every request, so it
  needs to add single-digit milliseconds, not tens.
- Should degrade gracefully if the limiting backend (Redis) is unavailable,
  rather than taking the whole API down.

## 2. Why Redis, and why Lua scripts

State has to live somewhere all app instances can see it — that rules out
in-process memory. Redis is the standard choice: sub-millisecond ops, TTLs
for automatic cleanup, and atomic scripting via Lua.

The atomicity part matters more than it looks. A naive implementation does:

```
count = GET key
if count < limit:
    INCR key
    allow
```

That's a classic check-then-act race. Two requests hitting two different
app instances at nearly the same moment can both read `count = 19` (under a
limit of 20), both decide to proceed, and both increment — and now you've
let 21 through. Under real concurrent load this isn't a rare edge case,
it's the common case at the boundary.

Every algorithm here wraps its read-modify-write in a single Lua script,
which Redis executes atomically — no other command can interleave in the
middle. That's what the `loadTest.ts` script is actually proving: fire 50
concurrent requests from one client with a limit of 20, and the allowed
count should land at exactly 20, not 21 or 25.

## 3. The four algorithms, and when each earns its keep

| Algorithm | Storage | Accuracy | Burst behavior | Use case |
|---|---|---|---|---|
| Fixed Window | 1 counter | Boundary flaw — up to 2x burst at window edge | Hard cutoff | Simple internal limits where exactness doesn't matter |
| Sliding Window Log | N entries (1/request) | Exact | None — true sliding window | Login attempts, password resets — low volume, high stakes |
| Sliding Window Counter | 2 counters | Close approximation | Minimal | Default choice for most public APIs |
| Token Bucket | 1 hash (tokens + timestamp) | Exact, by design | Deliberately allows bursts up to capacity | Traffic that's naturally bursty (UI actions, batch operations) |

The fixed-window boundary flaw is the thing worth actually demonstrating,
not just describing: with a 20-req/10s limit, a client can send 20
requests at 00:09.9 and another 20 at 00:10.1 — 40 requests in 200ms, well
within what the "limit" was supposed to prevent. The dashboard's burst
button makes this visible instead of theoretical.

Token bucket looks similar to sliding window counter in the numbers but
means something different conceptually: it's explicitly modeling a
resource that regenerates over time, which is why it's the natural fit
for things like "burst of 10 immediately, then 1 every 2 seconds
afterward" — a shape sliding-window approximates but doesn't express.

## 4. What breaks at 10x scale

At current design (single Redis instance):
- **Redis becomes the bottleneck** before the app servers do. Each rate
  limit check is one round trip; at high enough RPS this dominates request
  latency budget.
- **Fix**: Redis Cluster, sharded by key hash, so `key:user123` and
  `key:user456` can live on different nodes. The Lua scripts here are
  single-key or two-key (`fixed-window`/`token-bucket` use 1 key,
  `sliding-window-counter` uses 2) — that matters for cluster mode, since
  Redis Cluster requires all keys touched by a script to hash to the same
  slot. I namespaced current/previous window keys so they'd need to be
  colocated via hash tags in a real cluster deployment (`{key}:curr`,
  `{key}:prev`).

**Hot keys**: a single viral user or a DDoS-style flood against one IP
concentrates all traffic on one Redis key, which becomes a hot shard no
matter how you partition. Standard mitigation: a local, short-TTL
in-process cache layer in front of Redis that approximates the limit for
extremely hot keys, trading a small amount of precision for removing the
single point of contention — sometimes called a "sidecar" or "local
cache" rate limiter tier.

**Fail-open vs fail-closed**: the middleware here fails open (allows the
request) if Redis is unreachable, because an outage in a supporting system
shouldn't cascade into a full API outage. That's the right default for
most APIs; it's the wrong default for something like login-attempt
throttling, where fail-open under a Redis outage means an attacker's best
time to brute-force is exactly when your infra is degraded. In a real
system this would be configurable per-route, not global.

## 5. Extensions this doesn't cover, but would in production

- **Tiered limits** (free vs paid users get different limits) — trivial
  extension: parameterize `limit`/`windowMs` per user tier, looked up
  before the rate-limit check.
- **Multi-region**: if app servers run in multiple regions, either (a)
  accept a global Redis with cross-region latency on every check, or (b)
  run region-local Redis with relaxed, approximate global limits (each
  region gets `globalLimit / regionCount`, reconciled periodically) —
  this is the standard trade-off cloud providers make, exact global
  coordination isn't worth the latency cost.
- **Edge enforcement**: for public-facing APIs, doing a first pass at the
  CDN/edge (Cloudflare, API Gateway) before traffic even reaches app
  servers, with this Redis-backed limiter as the more precise
  second layer for anything that needs per-user accuracy the edge can't see.
