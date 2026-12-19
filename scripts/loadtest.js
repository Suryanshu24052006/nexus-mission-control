// Load test: steady, realistic traffic for a fixed time, checked against pass/fail budgets.
//   npm run load                         (spins up its own server on a throwaway DB)
//   npm run load -- --c 100 --d 30       (100 virtual users, 30 seconds)
//   npm run load -- --url http://host    (point at a server you own; turn RATE_LIMIT off there first)
const { startServer, runLoad, DEFAULT_MIX, arg } = require('./lib');
// --readonly: GETs only. Use it against a live deploy, where the write rate limit is on.
const READONLY = process.argv.includes('--readonly');
const MIX = READONLY ? DEFAULT_MIX.filter((m) => ['list', 'stats', 'events'].includes(m.name)) : DEFAULT_MIX;

const BUDGET = { p95: 100, p99: 250, errorRate: 0.5 }; // ms, ms, %

(async () => {
  const concurrency = Number(arg('c', 50));
  const durationMs = Number(arg('d', 15)) * 1000;
  const server = arg('url') ? null : await startServer();
  const url = arg('url') || server.url;

  console.log(`\nLoad test → ${url}\n${concurrency} virtual users × ${durationMs / 1000}s, ${READONLY ? 'read-only mix: list · stats · events' : 'mix: 60% list · 15% stats · 17% progress · 5% create · 3% events'}\n`);
  const r = await runLoad(url, { concurrency, durationMs, mix: MIX });
  if (server) await server.stop();

  console.table([{ users: r.concurrency, requests: r.requests, 'req/s': r.rps, 'p50 ms': r.p50, 'p95 ms': r.p95, 'p99 ms': r.p99, 'max ms': r.max, 'errors %': r.errorRate }]);
  console.log('status codes:', r.codes);

  const fails = [];
  if (r.p95 > BUDGET.p95) fails.push(`p95 ${r.p95}ms > ${BUDGET.p95}ms`);
  if (r.p99 > BUDGET.p99) fails.push(`p99 ${r.p99}ms > ${BUDGET.p99}ms`);
  if (r.errorRate > BUDGET.errorRate) fails.push(`errors ${r.errorRate}% > ${BUDGET.errorRate}%`);
  console.log(fails.length ? `\n✗ FAIL: ${fails.join(', ')}` : `\n✓ PASS: within budget (p95 ≤ ${BUDGET.p95}ms, p99 ≤ ${BUDGET.p99}ms, errors ≤ ${BUDGET.errorRate}%)`);
  process.exit(fails.length ? 1 : 0);
})();
