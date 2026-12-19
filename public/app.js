// NEXUS client: state store + SSE live sync + orbital canvas renderer.
const $ = (id) => document.getElementById(id);
const missions = new Map();
let filter = 'all';

const COLORS = { queued: '#6b86a3', active: '#3fd8ff', done: '#7dff9b' };
const RING = { crit: 0, high: 1, med: 2, low: 3 };
const NEXT = { queued: 'active', active: 'done', done: 'queued' };

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function req(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

// Small toast for errors from list actions (rate limits, deleted-elsewhere, etc.)
function toast(msg) {
  const t = document.createElement('div');
  t.className = 'toast'; t.setAttribute('role', 'alert'); t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3500);
}
const safely = (fn) => async (e) => { try { await fn(e); } catch (ex) { toast('⚠ ' + ex.message); } };

// ---- command bar: "Title words !high #sector" ----
function parseCommand(text) {
  let priority = 'med', sector = 'core';
  const title = text
    .replace(/!(low|med|high|crit)\b/i, (_, p) => { priority = p.toLowerCase(); return ''; })
    .replace(/#([a-z0-9-]{1,20})\b/i, (_, s) => { sector = s.toLowerCase(); return ''; })
    .replace(/\s+/g, ' ').trim();
  return { title, priority, sector };
}
// Slash commands, so you never have to touch the mouse:
//   /start 3   /done 3   /reset 3   /del 3   /p 3 60   /f active
async function runSlash(text) {
  const [cmd, a, b] = text.slice(1).trim().split(/\s+/);
  if (cmd === 'f' || cmd === 'filter') {
    const btn = document.querySelector(`.filters button[data-f="${a || 'all'}"]`);
    if (!btn) throw new Error('Filter is one of: all, queued, active, done');
    return btn.click();
  }
  const id = Number(a);
  if (!missions.has(id)) throw new Error(`No mission #${a ?? '?'}. Try /done 3`);
  const url = `/api/missions/${id}`;
  switch (cmd) {
    case 'start': return req('PATCH', url, { status: 'active' });
    case 'done': return req('PATCH', url, { status: 'done' });
    case 'reset': return req('PATCH', url, { status: 'queued', progress: 0 });
    case 'del': case 'rm': return req('DELETE', url);
    case 'p': {
      const progress = Number(b);
      const body = { progress };
      if (progress > 0 && progress < 100) body.status = 'active';
      return req('PATCH', url, body);
    }
    default: throw new Error(`Unknown command /${cmd}. Use /start /done /reset /del /p /f`);
  }
}

$('cmd').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('cmdInput');
  const err = $('cmdErr');
  err.hidden = true;
  // Clear right away so fast typists can queue the next command; put it back if it fails.
  const text = input.value.trim();
  input.value = '';
  try {
    if (text.startsWith('/')) return await runSlash(text);
    const m = parseCommand(text);
    if (!m.title) throw new Error('Mission needs a title.');
    await req('POST', '/api/missions', m);
  } catch (ex) {
    if (!input.value) input.value = text;
    err.textContent = '⚠ ' + ex.message; err.hidden = false;
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement.tagName !== 'INPUT') { e.preventDefault(); $('cmdInput').focus(); }
});

// ---- list rendering ----
// Don't rebuild the list under someone's finger: if a slider is mid-drag, render once they let go.
let dragging = false, pendingRender = false;
$('list').addEventListener('pointerdown', (e) => { if (e.target.type === 'range') dragging = true; });
addEventListener('pointerup', () => setTimeout(() => {
  if (!dragging) return;
  dragging = false;
  if (pendingRender) { pendingRender = false; renderList(); }
}, 60)); // after the slider's own change event has fired

function renderList() {
  if (dragging) { pendingRender = true; return; }
  const items = [...missions.values()]
    .filter((m) => filter === 'all' || m.status === filter)
    .sort((a, b) => RING[a.priority] - RING[b.priority] || b.id - a.id);
  $('list').innerHTML = items.length ? items.map((m) => `
    <li class="item p-${m.priority} ${m.status}" data-id="${m.id}">
      <span class="bar"></span>
      <div>
        <div class="title">${esc(m.title)}</div>
        <div class="meta">#${m.id} · <span class="tag">${esc(m.sector)}</span> · ${m.priority.toUpperCase()} · ${m.status.toUpperCase()} · ${m.progress}%</div>
        <input type="range" min="0" max="100" step="5" value="${m.progress}" aria-label="Progress" />
      </div>
      <div class="acts">
        <button class="act" data-a="cycle" title="Advance status">${NEXT[m.status].toUpperCase()} ›</button>
        <button class="act del" data-a="del" title="Decommission">✕</button>
      </div>
    </li>`).join('') : '<li class="empty">No missions in this sector. Launch one above.</li>';
}
$('list').addEventListener('click', safely(async (e) => {
  const btn = e.target.closest('button'); if (!btn) return;
  const id = btn.closest('.item').dataset.id;
  const m = missions.get(Number(id));
  if (btn.dataset.a === 'cycle') {
    const status = NEXT[m.status];
    await req('PATCH', `/api/missions/${id}`, status === 'queued' ? { status, progress: 0 } : { status });
  } else if (btn.dataset.a === 'del') await req('DELETE', `/api/missions/${id}`);
}));
$('list').addEventListener('change', safely(async (e) => {
  if (e.target.type !== 'range') return;
  const id = e.target.closest('.item').dataset.id;
  const progress = Number(e.target.value);
  const m = missions.get(Number(id));
  const body = { progress };
  if (m.status === 'queued' && progress > 0 && progress < 100) body.status = 'active';
  await req('PATCH', `/api/missions/${id}`, body);
}));
document.querySelector('.filters').addEventListener('click', (e) => {
  if (!e.target.dataset.f) return;
  filter = e.target.dataset.f;
  document.querySelectorAll('.filters button').forEach((b) => b.classList.toggle('on', b === e.target));
  renderList();
});

// ---- stats + log ----
function renderStats(s) {
  $('sTotal').textContent = s.total; $('sQueued').textContent = s.queued;
  document.title = (s.active ? `(${s.active}) ` : '') + 'NEXUS · Mission Control';
  $('sActive').textContent = s.active; $('sDone').textContent = s.done; $('sEff').textContent = s.efficiency + '%';
}
function addLog(ev) {
  const li = document.createElement('li');
  li.className = 'k-' + ev.kind;
  const t = new Date(ev.at.replace(' ', 'T') + 'Z').toLocaleTimeString();
  li.innerHTML = `<time>${t}</time>${esc(ev.message)}`;
  const log = $('log'); log.appendChild(li);
  while (log.children.length > 60) log.firstChild.remove();
  log.scrollTop = log.scrollHeight;
}

// ---- live sync ----
function connect() {
  const es = new EventSource('/api/stream');
  es.addEventListener('hello', safely(async () => {
    $('link').classList.add('on'); $('linkText').textContent = 'UPLINK STABLE';
    const [list, stats, events] = await Promise.all([req('GET', '/api/missions'), req('GET', '/api/stats'), req('GET', '/api/events')]);
    missions.clear(); list.forEach((m) => missions.set(m.id, m));
    renderList(); renderStats(stats);
    $('log').innerHTML = ''; events.forEach(addLog);
  }));
  es.addEventListener('upsert', (e) => { const m = JSON.parse(e.data); missions.set(m.id, m); renderList(); });
  es.addEventListener('remove', (e) => { missions.delete(JSON.parse(e.data).id); renderList(); });
  es.addEventListener('stats', (e) => renderStats(JSON.parse(e.data)));
  es.addEventListener('log', (e) => addLog(JSON.parse(e.data)));
  es.onerror = () => { $('link').classList.remove('on'); $('linkText').textContent = 'SIGNAL LOST · RETRYING'; };
}
connect();
setInterval(() => { $('clock').textContent = new Date().toLocaleTimeString([], { hour12: false }); }, 1000);

// ---- orbital canvas ----
const cv = $('orbit'), ctx = cv.getContext('2d');
let nodes = [], hover = null;
function resize() {
  const dpr = devicePixelRatio || 1, r = cv.getBoundingClientRect();
  cv.width = r.width * dpr; cv.height = r.height * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
addEventListener('resize', resize); resize();

function hashAngle(id) { return ((id * 2654435761) % 360) * Math.PI / 180; }
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
let frozen = 0;
function draw(now) {
  if (document.hidden) { requestAnimationFrame(draw); return; } // no wasted GPU in background tabs
  const t = calm ? (frozen ||= now) : now; // reduced motion: draw a still frame
  const w = cv.clientWidth, h = cv.clientHeight, cx = w / 2, cy = h / 2;
  const base = Math.min(w, h) / 2 - 24;
  ctx.clearRect(0, 0, w, h);

  // core
  const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, 46);
  g.addColorStop(0, 'rgba(63,216,255,.9)'); g.addColorStop(1, 'rgba(63,216,255,0)');
  ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, 46 + Math.sin(t / 500) * 4, 0, 7); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.font = '11px monospace'; ctx.textAlign = 'center'; ctx.fillText('NEXUS', cx, cy + 4);

  // rings
  for (let i = 0; i < 4; i++) {
    const r = base * (0.34 + i * 0.22);
    ctx.strokeStyle = `rgba(63,216,255,${0.25 - i * 0.04})`;
    ctx.setLineDash([4, 8]); ctx.lineDashOffset = -t / 60 * (i % 2 ? 1 : -1);
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, 7); ctx.stroke();
  }
  ctx.setLineDash([]);

  // missions as orbiting nodes: ring = priority, speed = status
  nodes = [];
  for (const m of missions.values()) {
    const ring = RING[m.priority], r = base * (0.34 + ring * 0.22);
    const speed = m.status === 'active' ? 1 / 4000 : m.status === 'queued' ? 1 / 14000 : 1 / 30000;
    const a = hashAngle(m.id) + t * speed * (ring % 2 ? -1 : 1);
    const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r, size = 5 + m.progress / 20;
    const c = COLORS[m.status];
    ctx.shadowColor = c; ctx.shadowBlur = hover === m.id ? 28 : 14;
    ctx.fillStyle = c; ctx.beginPath(); ctx.arc(x, y, size, 0, 7); ctx.fill();
    // progress arc
    ctx.shadowBlur = 0; ctx.strokeStyle = c; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(x, y, size + 5, -Math.PI / 2, -Math.PI / 2 + (m.progress / 100) * Math.PI * 2); ctx.stroke();
    ctx.lineWidth = 1;
    if (m.status === 'active') { ctx.strokeStyle = 'rgba(63,216,255,.15)'; ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(x, y); ctx.stroke(); }
    nodes.push({ id: m.id, x, y, r: size + 6 });
  }
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

cv.addEventListener('mousemove', (e) => {
  const b = cv.getBoundingClientRect(), mx = e.clientX - b.left, my = e.clientY - b.top;
  const hit = nodes.find((n) => Math.hypot(n.x - mx, n.y - my) < n.r);
  hover = hit ? hit.id : null;
  const tip = $('tip');
  if (!hit) { tip.hidden = true; return; }
  const m = missions.get(hit.id);
  tip.innerHTML = `<b>${esc(m.title)}</b><br>#${m.id} · ${esc(m.sector)} · ${m.priority.toUpperCase()}<br>${m.status.toUpperCase()} · ${m.progress}%`;
  tip.style.left = mx + 30 + 'px'; tip.style.top = my + 40 + 'px'; tip.hidden = false;
});
cv.addEventListener('mouseleave', () => { hover = null; $('tip').hidden = true; });
