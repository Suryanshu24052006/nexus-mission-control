// NEXUS server.
// No Express, no ORM, no socket library: Node 22 ships an HTTP server and SQLite,
// and Server-Sent Events are plenty for one-way "something changed" pushes.
// Every write goes to the DB first, then gets broadcast to all open tabs.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const PUBLIC = path.join(__dirname, 'public');
const PRIORITIES = ['low', 'med', 'high', 'crit'];
const STATUSES = ['queued', 'active', 'done'];
const MAX_BODY = 10 * 1024;

function createApp({
  dbPath = process.env.DB_PATH || path.join(__dirname, 'nexus.db'),
  rateLimit = process.env.RATE_LIMIT !== 'off',
  trustProxy = process.env.TRUST_PROXY === '1',
  maxStreams = Number(process.env.MAX_STREAMS) || 500,
} = {}) {
  const db = new DatabaseSync(dbPath);
  // WAL lets reads continue while a write is in flight; NORMAL sync is safe with WAL and much faster.
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS missions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      sector TEXT NOT NULL DEFAULT 'core',
      priority TEXT NOT NULL DEFAULT 'med' CHECK (priority IN ('low','med','high','crit')),
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','active','done')),
      progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_missions_status ON missions(status);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL, message TEXT NOT NULL,
      at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Prepared once, reused on every request.
  const q = {
    count: db.prepare('SELECT COUNT(*) AS n FROM missions'),
    list: db.prepare("SELECT * FROM missions ORDER BY CASE priority WHEN 'crit' THEN 0 WHEN 'high' THEN 1 WHEN 'med' THEN 2 ELSE 3 END, id DESC LIMIT 500"),
    insert: db.prepare('INSERT INTO missions (title, sector, priority) VALUES (?, ?, ?) RETURNING *'),
    remove: db.prepare('DELETE FROM missions WHERE id = ? RETURNING *'),
    byStatus: db.prepare('SELECT status, COUNT(*) AS n, COALESCE(SUM(progress),0) AS p FROM missions GROUP BY status'),
    logInsert: db.prepare('INSERT INTO events (kind, message) VALUES (?, ?) RETURNING *'),
    logTail: db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 40'),
    logTrim: db.prepare('DELETE FROM events WHERE id < (SELECT MIN(id) FROM (SELECT id FROM events ORDER BY id DESC LIMIT 1000))'),
  };

  if (q.count.get().n === 0) {
    // A small team's week before a launch: the kind of board this was made for.
    const seed = db.prepare('INSERT INTO missions (title, sector, priority, status, progress) VALUES (?,?,?,?,?)');
    [
      ['Rotate the leaked staging API key', 'security', 'crit', 'done', 100],
      ['Fix login timeout on slow 3G', 'auth', 'crit', 'active', 30],
      ['Finish new onboarding before Friday demo', 'ux', 'high', 'active', 60],
      ['Move image uploads to edge storage', 'infra', 'med', 'queued', 0],
      ['Write v2 release notes', 'docs', 'low', 'queued', 0],
    ].forEach((m) => seed.run(...m));
    q.logInsert.get('system', 'Board ready. 5 missions loaded. Type /done 2 to try a command.');
  }

  // ---- live sync (SSE) ----
  const clients = new Set();
  function broadcast(type, payload) {
    const data = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of clients) res.write(data);
  }
  let writes = 0;
  function logEvent(kind, message) {
    broadcast('log', q.logInsert.get(kind, message));
    if (++writes % 200 === 0) q.logTrim.run(); // keep the audit table bounded
  }
  const heartbeat = setInterval(() => broadcast('ping', { t: Date.now(), clients: clients.size }), 15000);

  // ---- rate limiting: token bucket per IP, writes only ----
  const buckets = new Map();
  const BURST = 30, REFILL_PER_SEC = 10;
  function allowWrite(ip) {
    if (!rateLimit) return true;
    const now = Date.now();
    const b = buckets.get(ip) || { tokens: BURST, at: now };
    b.tokens = Math.min(BURST, b.tokens + ((now - b.at) / 1000) * REFILL_PER_SEC);
    b.at = now;
    buckets.set(ip, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - 60000;
    for (const [ip, b] of buckets) if (b.at < cutoff) buckets.delete(ip);
  }, 60000);

  // ---- helpers ----
  const SECURITY_HEADERS = {
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  };
  class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

  function send(req, res, code, body) {
    let buf = Buffer.from(JSON.stringify(body));
    const headers = { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
    if (buf.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      buf = zlib.gzipSync(buf);
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = buf.length;
    res.writeHead(code, headers);
    res.end(buf);
  }
  function readJson(req) {
    return new Promise((resolve, reject) => {
      if (!/application\/json/.test(req.headers['content-type'] || '')) return reject(new HttpError(415, 'Content-Type must be application/json'));
      const chunks = []; let size = 0;
      req.on('data', (c) => {
        size += c.length;
        // Too big: stop buffering but keep draining, so the 413 actually reaches the client.
        if (size > MAX_BODY) { chunks.length = 0; reject(new HttpError(413, 'Body too large')); } else chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { reject(new HttpError(400, 'Invalid JSON')); }
      });
      req.on('error', reject);
    });
  }
  function validate(body, partial) {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object');
    const out = {};
    if (body.title !== undefined || !partial) {
      const t = typeof body.title === 'string' ? body.title.trim() : '';
      if (!t || t.length > 120) throw new HttpError(400, 'title must be 1-120 chars');
      out.title = t;
    }
    if (body.sector !== undefined) {
      const s = String(body.sector).trim().toLowerCase();
      if (!/^[a-z0-9-]{1,20}$/.test(s)) throw new HttpError(400, 'sector must be 1-20 chars [a-z0-9-]');
      out.sector = s;
    }
    if (body.priority !== undefined) {
      if (!PRIORITIES.includes(body.priority)) throw new HttpError(400, `priority must be one of ${PRIORITIES.join(', ')}`);
      out.priority = body.priority;
    }
    if (body.status !== undefined) {
      if (!STATUSES.includes(body.status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
      out.status = body.status;
    }
    if (body.progress !== undefined) {
      const p = body.progress;
      if (!Number.isInteger(p) || p < 0 || p > 100) throw new HttpError(400, 'progress must be an integer 0-100');
      out.progress = p;
    }
    return out;
  }
  function stats() {
    const s = { queued: 0, active: 0, done: 0 };
    let sum = 0;
    for (const r of q.byStatus.all()) { s[r.status] = r.n; sum += r.p; }
    const total = s.queued + s.active + s.done;
    return { ...s, total, efficiency: total ? Math.round(sum / total) : 0 };
  }
  // Read cache: the board is read far more than it's written, so build each JSON
  // (and its gzip) once per change instead of once per request.
  let cached = { list: null, stats: null, statsObj: null };
  const invalidate = () => { cached = { list: null, stats: null, statsObj: null }; };
  function packed(body) {
    const raw = Buffer.from(JSON.stringify(body));
    return { raw, gz: raw.length > 1024 ? zlib.gzipSync(raw, { level: 4 }) : null };
  }
  function sendPacked(req, res, p) {
    const gz = p.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const headers = { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': gz ? p.gz.length : p.raw.length };
    if (gz) headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    res.end(gz ? p.gz : p.raw);
  }
  function currentStats() { return (cached.statsObj ||= stats()); }

  function clientIp(req) {
    if (trustProxy) {
      // Cloudflare (in front of Render) overwrites CF-Connecting-IP, so a client can't fake it.
      const cf = req.headers['cf-connecting-ip'];
      if (cf) return cf.trim();
      // Otherwise take the right-most X-Forwarded-For hop: the one our own proxy appended.
      // The left-most entries come from the client and can be anything.
      const xff = req.headers['x-forwarded-for'];
      if (xff) return xff.split(',').at(-1).trim();
    }
    return req.socket.remoteAddress;
  }

  // ---- API ----
  async function api(req, res, url) {
    const m = url.pathname.match(/^\/api\/missions\/(\d{1,9})$/);
    const isWrite = req.method !== 'GET' && req.method !== 'HEAD';
    if (isWrite && !allowWrite(clientIp(req))) {
      res.setHeader('Retry-After', '1');
      throw new HttpError(429, 'Slow down: too many changes per second');
    }

    if (url.pathname === '/api/health') {
      return send(req, res, 200, { ok: true, uptime: Math.round(process.uptime()), streams: clients.size, missions: q.count.get().n });
    }
    if (url.pathname === '/api/stream') {
      if (clients.size >= maxStreams) { res.setHeader('Retry-After', '5'); throw new HttpError(503, 'Too many live connections'); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ clients: clients.size + 1 })}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (url.pathname === '/api/missions' && req.method === 'GET') return sendPacked(req, res, (cached.list ||= packed(q.list.all())));
    if (url.pathname === '/api/missions' && req.method === 'POST') {
      const v = validate(await readJson(req), false);
      const row = q.insert.get(v.title, v.sector || 'core', v.priority || 'med');
      invalidate(); broadcast('upsert', row); broadcast('stats', currentStats());
      logEvent('create', `Mission #${row.id} "${row.title}" launched [${row.priority.toUpperCase()}]`);
      return send(req, res, 201, row);
    }
    if (m && req.method === 'PATCH') {
      const id = Number(m[1]);
      const v = validate(await readJson(req), true);
      if (v.status === 'done') v.progress = 100;
      if (v.progress === 100 && !v.status) v.status = 'done';
      const keys = Object.keys(v);
      if (!keys.length) throw new HttpError(400, 'Nothing to update');
      // keys come from validate()'s fixed whitelist, never from user input, so this interpolation is safe
      const row = db.prepare(`UPDATE missions SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ? RETURNING *`)
        .get(...keys.map((k) => v[k]), id);
      if (!row) throw new HttpError(404, 'Mission not found');
      invalidate(); broadcast('upsert', row); broadcast('stats', currentStats());
      if (v.status) logEvent('status', `Mission #${id} → ${v.status.toUpperCase()}`);
      else logEvent('edit', `Mission #${id} updated: ${keys.map((k) => `${k} = ${v[k]}`).join(', ')}`);
      return send(req, res, 200, row);
    }
    if (m && req.method === 'DELETE') {
      const row = q.remove.get(Number(m[1]));
      if (!row) throw new HttpError(404, 'Mission not found');
      invalidate(); broadcast('remove', { id: row.id }); broadcast('stats', currentStats());
      logEvent('delete', `Mission #${row.id} "${row.title}" decommissioned`);
      return send(req, res, 200, { ok: true });
    }
    if (url.pathname === '/api/stats' && req.method === 'GET') return sendPacked(req, res, (cached.stats ||= packed(currentStats())));
    if (url.pathname === '/api/events' && req.method === 'GET') return send(req, res, 200, q.logTail.all().reverse());
    throw new HttpError(m || url.pathname === '/api/missions' ? 405 : 404, m ? 'Method not allowed' : 'No such endpoint');
  }

  // ---- static ----
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  const cache = new Map(); // tiny in-memory cache: the frontend is three small files
  function serveStatic(req, res, pathname) {
    let rel;
    try { rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname); } catch { res.writeHead(400, { 'Content-Type': 'text/plain' }); return res.end('Bad path'); }
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
    const hit = cache.get(file);
    const respond = (entry) => {
      const headers = { ...SECURITY_HEADERS, 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: entry.etag };
      if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, headers); return res.end(); }
      const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      if (gz) headers['Content-Encoding'] = 'gzip';
      res.writeHead(200, headers);
      res.end(gz ? entry.gz : entry.raw);
    };
    if (hit && process.env.NODE_ENV === 'production') return respond(hit);
    fs.readFile(file, (err, raw) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      const entry = { raw, gz: zlib.gzipSync(raw), etag: `"${raw.length.toString(16)}-${require('node:crypto').createHash('sha1').update(raw).digest('hex').slice(0, 12)}"` };
      cache.set(file, entry);
      respond(entry);
    });
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); return res.end(); }
    try {
      if (url.pathname.startsWith('/api/')) await api(req, res, url);
      else serveStatic(req, res, url.pathname);
    } catch (e) {
      const code = e instanceof HttpError ? e.code : 500;
      if (code === 500) console.error(e);
      if (!res.headersSent) send(req, res, code, { error: code === 500 ? 'Internal error' : e.message });
    }
  });
  server.keepAliveTimeout = 65000; // outlive typical load-balancer idle timeouts

  function close() {
    clearInterval(heartbeat); clearInterval(sweeper);
    for (const c of clients) c.end();
    clients.clear();
    return new Promise((resolve) => server.close(() => { db.close(); resolve(); }));
  }
  return { server, close, db };
}

module.exports = { createApp };

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 4173;
  const app = createApp();
  app.server.listen(PORT, () => console.log(`NEXUS online → http://localhost:${PORT}`));
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => { console.log(`\n${sig}: closing streams and database…`); await app.close(); process.exit(0); });
  }
}
