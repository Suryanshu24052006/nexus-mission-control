// NEXUS server.
// No Express, no ORM, no socket library: Node 22 ships an HTTP server and SQLite,
// and Server-Sent Events are plenty for one-way "something changed" pushes.
// Every write goes to the DB first, then gets broadcast to all open tabs.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 4173;
const PUBLIC = path.join(__dirname, 'public');
const db = new DatabaseSync(path.join(__dirname, 'nexus.db'));

db.exec(`
  CREATE TABLE IF NOT EXISTS missions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    sector TEXT NOT NULL DEFAULT 'core',
    priority TEXT NOT NULL DEFAULT 'med' CHECK (priority IN ('low','med','high','crit')),
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','active','done')),
    progress INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, message TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

if (db.prepare('SELECT COUNT(*) AS n FROM missions').get().n === 0) {
  const seed = db.prepare('INSERT INTO missions (title, sector, priority, status, progress) VALUES (?,?,?,?,?)');
  // A small team's week before a launch: the kind of board this was made for.
  [
    ['Rotate the leaked staging API key', 'security', 'crit', 'done', 100],
    ['Fix login timeout on slow 3G', 'auth', 'crit', 'active', 30],
    ['Finish new onboarding before Friday demo', 'ux', 'high', 'active', 60],
    ['Move image uploads to edge storage', 'infra', 'med', 'queued', 0],
    ['Write v2 release notes', 'docs', 'low', 'queued', 0],
  ].forEach((m) => seed.run(...m));
  db.prepare("INSERT INTO events (kind, message) VALUES ('system', 'Board ready. 5 missions loaded. Type /done 2 to try a command.')").run();
}

const PRIORITIES = ['low', 'med', 'high', 'crit'];
const STATUSES = ['queued', 'active', 'done'];

// ---- live sync (SSE) ----
const clients = new Set();
function broadcast(type, payload) {
  const data = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) res.write(data);
}
function logEvent(kind, message) {
  const ev = db.prepare('INSERT INTO events (kind, message) VALUES (?, ?) RETURNING *').get(kind, message);
  broadcast('log', ev);
}
setInterval(() => broadcast('ping', { t: Date.now(), clients: clients.size }), 15000);

// ---- helpers ----
function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('Invalid JSON')); } });
  });
}
function validate(body, partial) {
  const out = {};
  if (body.title !== undefined || !partial) {
    const t = String(body.title ?? '').trim();
    if (!t || t.length > 120) throw new Error('title must be 1-120 chars');
    out.title = t;
  }
  if (body.sector !== undefined) {
    const s = String(body.sector).trim().toLowerCase();
    if (!/^[a-z0-9-]{1,20}$/.test(s)) throw new Error('sector must be 1-20 chars [a-z0-9-]');
    out.sector = s;
  }
  if (body.priority !== undefined) {
    if (!PRIORITIES.includes(body.priority)) throw new Error('bad priority');
    out.priority = body.priority;
  }
  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status)) throw new Error('bad status');
    out.status = body.status;
  }
  if (body.progress !== undefined) {
    const p = Number(body.progress);
    if (!Number.isInteger(p) || p < 0 || p > 100) throw new Error('progress must be 0-100');
    out.progress = p;
  }
  return out;
}
function stats() {
  const rows = db.prepare('SELECT status, COUNT(*) AS n FROM missions GROUP BY status').all();
  const s = { queued: 0, active: 0, done: 0 };
  rows.forEach((r) => { s[r.status] = r.n; });
  const total = s.queued + s.active + s.done;
  const avg = db.prepare('SELECT COALESCE(AVG(progress),0) AS a FROM missions').get().a;
  return { ...s, total, efficiency: Math.round(avg) };
}

// ---- API ----
async function api(req, res, url) {
  const m = url.pathname.match(/^\/api\/missions\/(\d+)$/);

  if (url.pathname === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: hello\ndata: ${JSON.stringify({ clients: clients.size + 1 })}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url.pathname === '/api/missions' && req.method === 'GET') {
    return send(res, 200, db.prepare("SELECT * FROM missions ORDER BY CASE priority WHEN 'crit' THEN 0 WHEN 'high' THEN 1 WHEN 'med' THEN 2 ELSE 3 END, id DESC").all());
  }
  if (url.pathname === '/api/missions' && req.method === 'POST') {
    const v = validate(await readJson(req), false);
    const row = db.prepare('INSERT INTO missions (title, sector, priority) VALUES (?, ?, ?) RETURNING *')
      .get(v.title, v.sector || 'core', v.priority || 'med');
    broadcast('upsert', row); broadcast('stats', stats());
    logEvent('create', `Mission #${row.id} "${row.title}" launched [${row.priority.toUpperCase()}]`);
    return send(res, 201, row);
  }
  if (m && req.method === 'PATCH') {
    const id = Number(m[1]);
    const v = validate(await readJson(req), true);
    if (v.status === 'done') v.progress = 100;
    if (v.progress === 100 && !v.status) v.status = 'done';
    const keys = Object.keys(v);
    if (!keys.length) return send(res, 400, { error: 'nothing to update' });
    const row = db.prepare(`UPDATE missions SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ? RETURNING *`)
      .get(...keys.map((k) => v[k]), id);
    if (!row) return send(res, 404, { error: 'not found' });
    broadcast('upsert', row); broadcast('stats', stats());
    if (v.status) logEvent('status', `Mission #${id} → ${v.status.toUpperCase()}`);
    return send(res, 200, row);
  }
  if (m && req.method === 'DELETE') {
    const row = db.prepare('DELETE FROM missions WHERE id = ? RETURNING *').get(Number(m[1]));
    if (!row) return send(res, 404, { error: 'not found' });
    broadcast('remove', { id: row.id }); broadcast('stats', stats());
    logEvent('delete', `Mission #${row.id} "${row.title}" decommissioned`);
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/api/stats') return send(res, 200, stats());
  if (url.pathname === '/api/events') return send(res, 200, db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 40').all().reverse());
  send(res, 404, { error: 'no such endpoint' });
}

// ---- static ----
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
function serveStatic(res, pathname) {
  const file = path.normalize(path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else serveStatic(res, url.pathname);
  } catch (e) {
    send(res, 400, { error: e.message });
  }
}).listen(PORT, () => console.log(`NEXUS online → http://localhost:${PORT}`));
