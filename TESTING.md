# Testing NEXUS

Three layers, all with zero dependencies:

| Command | What it checks | Time |
|---|---|---|
| `npm test` | 11 API integration tests (also run by GitHub Actions on every push): validation, auto-complete rules, 404/405/413/415, security headers, path traversal, ETag 304s, SSE delivery, rate limiting | ~1s |
| `npm run load` | 50 users of realistic traffic for 15s, failing if p95 > 100ms, p99 > 250ms or errors > 0.5% | 15s |
| `npm run stress` | Ramp to the breaking point, then a sudden spike, then 500 live SSE tabs | ~1.5 min |

The load and stress scripts start their own server in a separate process on a throwaway database, with rate limiting off (otherwise you'd only be measuring the limiter). Your real `nexus.db` is never touched.

Useful flags: `npm run load -- --c 100 --d 30` and `npm run stress -- --max 1280 --spike 500 --tabs 1000`.

## Results (19 Dec 2026, Windows laptop, 16 CPUs, Node 22.19)

The load generator runs on the same machine, so read these as a **local baseline**, not production capacity.

### Load: 50 users × 15s, mix of 60% list, 15% stats, 17% progress, 5% create, 3% events

| | req/s | p50 | p95 | p99 | errors |
|---|---|---|---|---|---|
| **Before** read cache | 715 | 65ms | 128ms ✗ | 150ms | 0% |
| **After** read cache | **1,539** | **30ms** | **65ms** ✓ | **81ms** | **0%** |

The first run failed its own budget. The cause: every `GET /api/missions` re-serialized and gzipped up to 500 rows on the event loop. The server now builds that response (and its gzip) once per write and serves the same buffer to every read until the next change, which more than doubled throughput.

### Stress: ramp (6s per step)

| users | req/s | p50 | p95 | p99 | errors |
|---|---|---|---|---|---|
| 10 | 2,272 | 4ms | 10ms | 15ms | 0% |
| 40 | 1,579 | 24ms | 40ms | 61ms | 0% |
| 80 | 1,538 | 50ms | 70ms | 85ms | 0% |
| 160 | 1,313 | 116ms | 173ms | 198ms | 0% |
| 320 | 1,253 | 236ms | 378ms | 443ms | 0% |
| 640 | 1,128 | 581ms | 745ms | 791ms ✗ | 1% |

Throughput holds at roughly 1.1k–1.5k req/s. Once you add users beyond ~80, they mostly wait in line, which is what a single Node process with synchronous SQLite should do. It degrades gracefully, with latency rising rather than the server crashing, and only crosses the limit at **640 concurrent users** hammering it non-stop. For a team board that's a very large margin.

### Stress: spike (10 → 300 users instantly → 10)

| phase | req/s | p99 | errors |
|---|---|---|---|
| before | 2,378 | 12ms | 0% |
| spike | 1,963 | 260ms | 0% |
| after | 1,668 | 14ms | 0% |

No errors, and latency was back to normal as soon as the spike ended.

### Stress: SSE fan-out (500 live tabs, 20 changes)

**100% delivered.** Every one of the 500 tabs saw each change within **30ms (p95)**.

## Production hardening covered by the tests

- Token-bucket rate limit on writes: 30 burst, 10/s per IP, 429 + `Retry-After`. Behind a proxy, set `TRUST_PROXY=1` so it limits per real client instead of per proxy.
- CSP, `nosniff`, `X-Frame-Options`, `Referrer-Policy` on every response.
- 10KB body cap (413), JSON-only writes (415), strict field validation, parameterized SQL.
- SQLite in WAL mode with prepared statements, and the audit log is trimmed to 1,000 rows.
- Live connection cap (`MAX_STREAMS`, default 500), 503 beyond it.
- Graceful shutdown on SIGTERM: streams close, then the DB closes.

## If you need more

The next bottleneck is that one Node process uses one core. Options, roughly in order of effort: put a CDN in front of the static files, run on a bigger single instance, or move to Postgres with several app instances behind a load balancer and fan the SSE messages out through Postgres `LISTEN/NOTIFY`.

## Live deployment (Render free tier)

Tested against https://nexus-mission-control-kr09.onrender.com from India on 19 Dec 2026. This is deliberately **gentle**: reads only, 20 users, 20 seconds. Hammering a free shared instance tells you about Render's limits, not about this code, and can look like abuse.

```bash
npm run load -- --url https://nexus-mission-control-kr09.onrender.com --c 20 --d 20 --readonly
```

| users | requests | req/s | p50 | p95 | p99 | errors |
|---|---|---|---|---|---|---|
| 20 | 1,336 | 35 | 246ms | 327ms | 1,129ms | 0.22% (3 dropped connections, 0 server errors) |

**Where the time goes.** A single request breaks down like this:

| step | time |
|---|---|
| TCP connect to Cloudflare edge (Mumbai) | ~25ms |
| TLS handshake done | ~50ms |
| first byte back from the app | ~290ms |

So about **240ms of every request is the trip from the Mumbai edge to Render's servers and back**. The app itself answers in ~4ms (see the laptop numbers above). Throughput is capped by the free plan's 0.1 CPU and by that round trip, not by the code. Deploying in a region close to your users, or on a paid instance, fixes both.

**Rate limit, live.** 80 writes fired at once from one client: **41 accepted, 38 rejected with `429 Too Many Requests`** (1 dropped connection). That matches the 30-request burst plus refill at 10/s, so the limiter works behind Render's proxy. (A single client can't prove `TRUST_PROXY=1` separates different users; that would need two clients on different networks.)

**Other live checks:**
- `/api/health` → 200
- CSP, `nosniff` and `X-Frame-Options: DENY` present
- bad input → 400 with a clear message
- SSE stream connects and says `hello`
