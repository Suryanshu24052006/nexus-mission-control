// API integration tests. Run with: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-test-'));
let app, base;

before(async () => {
  app = createApp({ dbPath: path.join(dir, 'test.db'), rateLimit: true });
  await new Promise((r) => app.server.listen(0, r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const call = async (method, p, body, headers = {}) => {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: r.status, headers: r.headers, body: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text() };
};

test('seeds a fresh database with 5 missions', async () => {
  const r = await call('GET', '/api/missions');
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 5);
  assert.equal(r.body[0].priority, 'crit', 'sorted most urgent first');
});

test('creates a mission with defaults', async () => {
  const r = await call('POST', '/api/missions', { title: '  Ship it  ' });
  assert.equal(r.status, 201);
  assert.equal(r.body.title, 'Ship it');
  assert.equal(r.body.priority, 'med');
  assert.equal(r.body.sector, 'core');
  assert.equal(r.body.status, 'queued');
});

test('rejects bad input with clear 4xx errors', async () => {
  for (const [body, msg] of [
    [{ title: '' }, /title/],
    [{ title: 'x'.repeat(121) }, /title/],
    [{ title: 42 }, /title/],
    [{ title: 'ok', priority: 'urgent' }, /priority/],
    [{ title: 'ok', sector: 'Bad Sector!' }, /sector/],
    [[1, 2], /object/],
  ]) {
    const r = await call('POST', '/api/missions', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.body.error, msg);
  }
  assert.equal((await call('POST', '/api/missions', '{oops')).status, 400);
  assert.equal((await call('POST', '/api/missions', { title: 'x' }, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await call('POST', '/api/missions', { title: 'x'.repeat(20000) })).status, 413);
});

test('PATCH enforces progress rules and auto-completes', async () => {
  assert.equal((await call('PATCH', '/api/missions/4', { progress: 150 })).status, 400);
  assert.equal((await call('PATCH', '/api/missions/4', { progress: 12.5 })).status, 400);
  assert.equal((await call('PATCH', '/api/missions/4', {})).status, 400);
  const r = await call('PATCH', '/api/missions/4', { progress: 100 });
  assert.equal(r.body.status, 'done', '100% marks a mission done');
  const d = await call('PATCH', '/api/missions/5', { status: 'done' });
  assert.equal(d.body.progress, 100, 'done sets progress to 100');
  assert.equal((await call('PATCH', '/api/missions/99999', { progress: 5 })).status, 404);
  assert.equal((await call('PATCH', '/api/missions/4', { status: 'paused' })).status, 400);
});

test('DELETE removes and 404s on repeat', async () => {
  const created = (await call('POST', '/api/missions', { title: 'temp' })).body;
  assert.equal((await call('DELETE', `/api/missions/${created.id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/missions/${created.id}`)).status, 404);
});

test('non-status edits are written to the event log', async () => {
  await call('PATCH', '/api/missions/3', { title: 'Renamed task' });
  const log = (await call('GET', '/api/events')).body;
  assert.match(log.at(-1).message, /#3 updated: title = Renamed task/);
});

test('stats add up', async () => {
  const s = (await call('GET', '/api/stats')).body;
  assert.equal(s.total, s.queued + s.active + s.done);
  assert.ok(s.efficiency >= 0 && s.efficiency <= 100);
});

test('unknown routes and methods', async () => {
  assert.equal((await call('GET', '/api/nope')).status, 404);
  assert.equal((await call('PUT', '/api/missions/1', { title: 'x' })).status, 405);
});

test('static files: security headers, traversal blocked, ETag caching', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const etag = r.headers.get('etag');
  assert.equal((await fetch(base + '/', { headers: { 'If-None-Match': etag } })).status, 304);
  // Encoded slash survives URL parsing and gets decoded by us: must be refused.
  assert.equal((await fetch(base + '/..%2fserver.js')).status, 403);
  assert.equal((await fetch(base + '/%E0%A4%A')).status, 400, 'malformed escape is a 400, not a crash');
  // Encoded dots are collapsed by the URL parser before we see them: must not leak the file.
  assert.notEqual((await fetch(base + '/%2e%2e/server.js')).status, 200);
});

test('SSE stream pushes changes to listeners', async () => {
  const ctrl = new AbortController();
  const res = await fetch(base + '/api/stream', { signal: ctrl.signal });
  const reader = res.body.getReader();
  const seen = (async () => {
    let buf = '';
    for (;;) {
      const { value } = await reader.read();
      buf += new TextDecoder().decode(value);
      if (buf.includes('event: upsert') && buf.includes('SSE check')) return true;
    }
  })();
  await call('POST', '/api/missions', { title: 'SSE check' });
  assert.equal(await Promise.race([seen, new Promise((r) => setTimeout(() => r(false), 2000))]), true);
  ctrl.abort();
});

test('rate limiter returns 429 when one client floods writes', async () => {
  const results = await Promise.all(
    Array.from({ length: 60 }, () => call('PATCH', '/api/missions/1', { progress: 50 })),
  );
  const limited = results.filter((r) => r.status === 429);
  assert.ok(limited.length > 0, 'some requests are limited');
  assert.equal(limited[0].headers.get('retry-after'), '1');
});
