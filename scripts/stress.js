// Stress test: find where NEXUS bends and where it breaks.
//   npm run stress
// Three phases, each on a fresh throwaway server:
//   1. Ramp:    double the virtual users each step until p99 or errors blow the limit
//   2. Spike:   jump from idle to a burst of users at once, then check it recovers
//   3. Fan-out: hold hundreds of live SSE tabs open and time how fast one change reaches all of them
const { startServer, runLoad, percentile, DEFAULT_MIX, arg } = require('./lib');

const LIMIT = { p99: 500, errorRate: 1 };
const STEP_MS = Number(arg('step', 6)) * 1000;
const row = (r) => ({ users: r.concurrency, 'req/s': r.rps, 'p50 ms': r.p50, 'p95 ms': r.p95, 'p99 ms': r.p99, 'max ms': r.max, 'errors %': r.errorRate });

async function ramp() {
  console.log(`\n── 1. RAMP (${STEP_MS / 1000}s per step, stop at p99 > ${LIMIT.p99}ms or errors > ${LIMIT.errorRate}%) ──`);
  const s = await startServer();
  const rows = []; let peak = null, breaking = null;
  for (let c = 10; c <= Number(arg('max', 640)); c *= 2) {
    const r = await runLoad(s.url, { concurrency: c, durationMs: STEP_MS, mix: DEFAULT_MIX });
    rows.push(row(r));
    process.stdout.write(`  ${String(c).padStart(4)} users → ${r.rps} req/s, p99 ${r.p99}ms, errors ${r.errorRate}%\n`);
    if (!peak || r.rps > peak.rps) peak = r;
    if (r.p99 > LIMIT.p99 || r.errorRate > LIMIT.errorRate) { breaking = r; break; }
  }
  await s.stop();
  console.table(rows);
  console.log(`  peak throughput: ${peak.rps} req/s at ${peak.concurrency} users`);
  console.log(breaking ? `  degradation point: ${breaking.concurrency} users (p99 ${breaking.p99}ms, errors ${breaking.errorRate}%)` : '  no degradation point reached within the ramp');
  return { rows, peak, breaking };
}

async function spike() {
  const users = Number(arg('spike', 300));
  console.log(`\n── 2. SPIKE (idle → ${users} users instantly, then back to 10) ──`);
  const s = await startServer();
  const before = await runLoad(s.url, { concurrency: 10, durationMs: 3000, mix: DEFAULT_MIX });
  const during = await runLoad(s.url, { concurrency: users, durationMs: 5000, mix: DEFAULT_MIX });
  const after = await runLoad(s.url, { concurrency: 10, durationMs: 3000, mix: DEFAULT_MIX });
  const alive = (await fetch(s.url + '/api/health')).ok;
  await s.stop();
  console.table([{ phase: 'before', ...row(before) }, { phase: 'spike', ...row(during) }, { phase: 'after', ...row(after) }]);
  const recovered = alive && after.p99 < Math.max(50, before.p99 * 3);
  console.log(`  server alive after spike: ${alive} · recovered to normal latency: ${recovered}`);
  return { before, during, after, recovered };
}

async function fanout() {
  const tabs = Number(arg('tabs', 500)), rounds = 20;
  console.log(`\n── 3. SSE FAN-OUT (${tabs} live tabs, ${rounds} broadcasts) ──`);
  const s = await startServer();
  const ctrl = new AbortController();
  const listeners = [];
  // Each "tab" records when it sees each broadcast tag.
  const waits = new Map(); // tag -> {start, got: []}
  await Promise.all(Array.from({ length: tabs }, async () => {
    const res = await fetch(s.url + '/api/stream', { signal: ctrl.signal });
    const reader = res.body.getReader(); const dec = new TextDecoder();
    listeners.push((async () => {
      let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read(); if (done) return;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) > -1) {
            const msg = buf.slice(0, i); buf = buf.slice(i + 2);
            const m = msg.match(/fanout-(\d+)/);
            if (m && msg.startsWith('event: upsert')) waits.get(m[1])?.got.push(performance.now());
          }
        }
      } catch { /* aborted */ }
    })());
  }));
  const health = await (await fetch(s.url + '/api/health')).json();
  console.log(`  connected streams: ${health.streams}`);

  const lastArrival = [], delivered = [];
  for (let k = 0; k < rounds; k++) {
    const w = { start: performance.now(), got: [] };
    waits.set(String(k), w);
    await fetch(s.url + '/api/missions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: `fanout-${k}` }) });
    const deadline = Date.now() + 3000;
    while (w.got.length < tabs && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    delivered.push(w.got.length);
    lastArrival.push(Math.max(...w.got) - w.start);
  }
  ctrl.abort(); await Promise.allSettled(listeners); await s.stop();
  lastArrival.sort((a, b) => a - b);
  const deliveredPct = +((delivered.reduce((a, b) => a + b, 0) / (tabs * rounds)) * 100).toFixed(2);
  console.table([{ tabs, broadcasts: rounds, 'delivered %': deliveredPct, 'all-tabs p50 ms': +percentile(lastArrival, 50).toFixed(1), 'all-tabs p95 ms': +percentile(lastArrival, 95).toFixed(1), 'worst ms': +lastArrival.at(-1).toFixed(1) }]);
  return { tabs, deliveredPct, p95: percentile(lastArrival, 95) };
}

(async () => {
  console.log(`NEXUS stress test · Node ${process.version} · ${require('node:os').cpus().length} CPUs`);
  const r = await ramp();
  const sp = await spike();
  const f = await fanout();
  const ok = sp.recovered && f.deliveredPct === 100;
  console.log(`\n${ok ? '✓' : '✗'} SUMMARY: peak ${r.peak.rps} req/s · ${r.breaking ? `degrades at ${r.breaking.concurrency} users` : 'no degradation in range'} · spike recovered: ${sp.recovered} · SSE ${f.tabs} tabs, ${f.deliveredPct}% delivered, p95 ${f.p95.toFixed(1)}ms`);
  process.exit(ok ? 0 : 1);
})();
