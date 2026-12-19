// Shared harness for the load and stress tests.
// The server runs in its own process so the load generator never steals its event loop.
const { spawn } = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

async function startServer({ port = 4300 + Math.floor(Math.random() * 500), env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-load-'));
  const child = spawn(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), DB_PATH: path.join(dir, 'load.db'), RATE_LIMIT: 'off', MAX_STREAMS: '5000', NODE_ENV: 'production', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => d.toString().includes('online') && resolve());
    child.on('exit', (c) => reject(new Error(`server exited early (${c})`)));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    pid: child.pid,
    stop: () => new Promise((r) => { child.on('exit', r); child.kill(); }).then(() => fs.rmSync(dir, { recursive: true, force: true })),
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

// Runs `concurrency` virtual users in a closed loop for `durationMs`, each picking a weighted random request.
async function runLoad(url, { concurrency, durationMs, mix }) {
  const ids = (await (await fetch(url + '/api/missions')).json()).map((m) => m.id);
  const total = mix.reduce((s, m) => s + m.weight, 0);
  const pick = () => { let r = Math.random() * total; for (const m of mix) if ((r -= m.weight) < 0) return m; return mix[0]; };
  const lat = [], codes = {};
  let errors = 0;
  const end = Date.now() + durationMs;
  const started = performance.now();

  async function user() {
    while (Date.now() < end) {
      const op = pick();
      const { method, path: p, body } = op.build(ids);
      const t0 = performance.now();
      try {
        const r = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
        const buf = await r.arrayBuffer();
        codes[r.status] = (codes[r.status] || 0) + 1;
        if (r.status >= 500) errors++;
        if (op.name === 'create' && r.status === 201) ids.push(JSON.parse(Buffer.from(buf)).id);
      } catch {
        errors++; codes.network = (codes.network || 0) + 1;
      }
      lat.push(performance.now() - t0);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, user));
  const secs = (performance.now() - started) / 1000;
  lat.sort((a, b) => a - b);
  return {
    concurrency, requests: lat.length, rps: Math.round(lat.length / secs),
    p50: +percentile(lat, 50).toFixed(1), p95: +percentile(lat, 95).toFixed(1), p99: +percentile(lat, 99).toFixed(1), max: +(lat.at(-1) || 0).toFixed(1),
    errorRate: +((errors / Math.max(1, lat.length)) * 100).toFixed(2), codes,
  };
}

const rand = (arr) => arr[Math.floor(Math.random() * arr.length)];
// Realistic board traffic: mostly people looking, some people updating.
const DEFAULT_MIX = [
  { name: 'list', weight: 60, build: () => ({ method: 'GET', path: '/api/missions' }) },
  { name: 'stats', weight: 15, build: () => ({ method: 'GET', path: '/api/stats' }) },
  { name: 'progress', weight: 17, build: (ids) => ({ method: 'PATCH', path: `/api/missions/${rand(ids)}`, body: { progress: Math.floor(Math.random() * 99) } }) },
  { name: 'create', weight: 5, build: () => ({ method: 'POST', path: '/api/missions', body: { title: `Load task ${Math.random().toString(36).slice(2, 8)}`, priority: rand(['low', 'med', 'high', 'crit']) } }) },
  { name: 'events', weight: 3, build: () => ({ method: 'GET', path: '/api/events' }) },
];

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

module.exports = { startServer, runLoad, percentile, DEFAULT_MIX, arg };
