# Distributed Rate Limiter

A Redis-backed rate limiter implementing all four classic algorithms behind
one interface, with a live dashboard for watching them throttle traffic in
real time, and a load test that proves correctness under concurrency.

Built as a system design portfolio piece — the goal isn't just "a rate
limiter that works," it's a small system that demonstrates the trade-offs
you'd actually be asked to explain in an interview. See `DESIGN.md` for the
full writeup.

## Stack

Node.js, TypeScript, Express, Redis (ioredis), WebSocket (ws). No framework
magic — the Lua scripts and the strategy interface are the whole point, kept
visible rather than hidden behind a library.

## Setup

```bash
npm install

# Redis must be running locally, or set REDIS_URL
docker run -d -p 6379:6379 redis:7-alpine
# or: brew install redis && redis-server

npm run dev
```

Then open **http://localhost:3000/dashboard.html**.

## What's here

```
src/
  limiter/            four algorithms, one shared interface
    types.ts
    fixedWindow.ts
    slidingWindowLog.ts
    slidingWindowCounter.ts
    tokenBucket.ts
    index.ts          strategy registry / swap point
  middleware/
    rateLimitMiddleware.ts   Express middleware, fail-open on Redis errors
  ws/
    liveStats.ts       broadcasts every allow/block decision to the dashboard
  routes/
    demo.ts             one endpoint per algorithm, same limit/window
  server.ts
public/
  dashboard.html        live HUD comparing all four algorithms side by side
scripts/
  loadTest.ts            concurrent multi-client correctness proof
```

## Try it

- Open the dashboard, hit **fire** on a panel a few times, watch the gauge drain.
- Hit **burst ×30** on `fixed-window` right as the window is about to reset —
  you can get more than 20 requests through in a ~10s span. Try the same on
  `token-bucket` or `sliding-window-log` and it won't happen. This is the
  single most useful thing to be able to *show* rather than just describe
  in an interview.
- Run `npm run loadtest` to fire concurrent requests from multiple simulated
  clients and confirm no client's allowed count exceeds the limit, even
  under a burst of simultaneous requests racing the Redis check.

## Design doc

`DESIGN.md` covers: why each algorithm exists, the atomicity problem and how
Lua scripts solve it, what happens at 10x scale, and how this would extend
to per-tier limits (free vs paid), multi-region deployment, and edge
enforcement.
