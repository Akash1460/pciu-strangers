// PCIU Strangers - anonymous random text chat server
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ''; // admin panel is disabled if empty
const RELAX_MS = 6000;          // after this, interest match relaxes to "anyone"
const MAX_MSG = 1000;
const REPORT_BAN_THRESHOLD = 3; // reports within 24h => auto ban
const BAN_HOURS = 24;
const DATA_FILE = path.join(__dirname, 'data.json');

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '10kb' }));
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e4 });

/* ---------- persistent store (reports + bans) ---------- */
let store = { reports: [], bans: {} };
try { store = Object.assign(store, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) {}
function save() { fs.writeFile(DATA_FILE, JSON.stringify(store, null, 2), () => {}); }

/* ---------- state ---------- */
const queue = new Set();            // socket ids waiting
const blocks = new Map();           // clientId -> Set(clientId)
const REASONS = ['spam', 'bot', 'abuse', 'underage'];

function ipOf(s) {
  const xf = s.handshake.headers['x-forwarded-for'];
  return (xf ? xf.split(',')[0].trim() : s.handshake.address) || 'unknown';
}
function banUntil(s) {
  const now = Date.now();
  const a = store.bans['c:' + s.data.clientId] || 0;
  const b = store.bans['i:' + ipOf(s)] || 0;
  return Math.max(a, b) > now ? Math.max(a, b) : 0;
}
function cleanInterests(a) {
  if (!Array.isArray(a)) return [];
  return [...new Set(a.map(x => String(x).trim().toLowerCase().slice(0, 24)).filter(Boolean))].slice(0, 12);
}
function broadcastOnline() { io.emit('online', io.engine.clientsCount); }

/* ---------- matching ---------- */
function relaxed(u, now) { return u.interests.length === 0 || now - u.since >= RELAX_MS; }
function compatible(a, b, now) {
  if ((blocks.get(a.clientId) || new Set()).has(b.clientId)) return null;
  if ((blocks.get(b.clientId) || new Set()).has(a.clientId)) return null;
  if (a.clientId === b.clientId) return null;
  const shared = a.interests.filter(i => b.interests.includes(i));
  if (shared.length) return shared;
  if (relaxed(a, now) && relaxed(b, now)) return [];
  return null;
}
function pair(a, b, shared) {
  queue.delete(a.id); queue.delete(b.id);
  const chat = { id: Date.now() + '-' + Math.random().toString(36).slice(2, 7), log: [] };
  a.data.partner = b.id; b.data.partner = a.id;
  a.data.chat = chat; b.data.chat = chat;
  const sameDept = !!a.data.dept && a.data.dept === b.data.dept;
  a.emit('matched', { shared, sameDept });
  b.emit('matched', { shared, sameDept });
}
function matchAll() {
  const now = Date.now();
  const list = [...queue].map(id => io.sockets.sockets.get(id)).filter(Boolean)
    .sort((x, y) => x.data.since - y.data.since);
  const used = new Set();
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (used.has(a.id)) continue;
    let best = null, bestShared = null;
    for (let j = i + 1; j < list.length; j++) {
      const b = list[j];
      if (used.has(b.id)) continue;
      const sh = compatible(a.data, b.data, now);
      if (sh && (!best || sh.length > bestShared.length)) { best = b; bestShared = sh; }
    }
    if (best) { used.add(a.id); used.add(best.id); pair(a, best, bestShared); }
  }
}
setInterval(matchAll, 1000);

function leaveChat(s, notify = true) {
  queue.delete(s.id);
  const pid = s.data.partner;
  if (pid) {
    s.data.partner = null;
    const p = io.sockets.sockets.get(pid);
    if (p) { p.data.partner = null; if (notify) p.emit('partner_left'); }
  }
}

/* ---------- sockets ---------- */
io.on('connection', socket => {
  socket.data = { clientId: null, interests: [], dept: '', partner: null, chat: null, since: 0, times: [] };
  broadcastOnline();

  socket.on('find', (p = {}) => {
    const cid = String(p.clientId || '').slice(0, 64);
    if (!cid) return;
    socket.data.clientId = cid;
    const until = banUntil(socket);
    if (until) return socket.emit('banned', { until });
    leaveChat(socket);
    socket.data.interests = cleanInterests(p.interests);
    socket.data.dept = String(p.dept || '').trim().toLowerCase().slice(0, 40);
    socket.data.since = Date.now();
    queue.add(socket.id);
    socket.emit('searching');
    matchAll();
  });

  socket.on('msg', text => {
    const pid = socket.data.partner;
    if (!pid || typeof text !== 'string') return;
    text = text.replace(/\s+/g, ' ').trim().slice(0, MAX_MSG);
    if (!text) return;
    const now = Date.now();
    socket.data.times = socket.data.times.filter(t => now - t < 10000);
    if (socket.data.times.length >= 15 || (socket.data.times.at(-1) && now - socket.data.times.at(-1) < 300)) {
      return socket.emit('slow_down');
    }
    socket.data.times.push(now);
    const p = io.sockets.sockets.get(pid);
    if (!p) return;
    socket.data.chat.log.push({ t: now, from: socket.data.clientId, text });
    if (socket.data.chat.log.length > 60) socket.data.chat.log.shift();
    p.emit('msg', text);
  });

  socket.on('typing', on => {
    const p = io.sockets.sockets.get(socket.data.partner);
    if (p) p.emit('typing', !!on);
  });

  socket.on('leave', () => { leaveChat(socket); });

  socket.on('block', () => {
    const p = io.sockets.sockets.get(socket.data.partner);
    if (!p) return;
    const me = socket.data.clientId;
    if (!blocks.has(me)) blocks.set(me, new Set());
    blocks.get(me).add(p.data.clientId);
    leaveChat(socket);
    socket.emit('blocked');
  });

  socket.on('report', reason => {
    const p = io.sockets.sockets.get(socket.data.partner);
    if (!p || !REASONS.includes(reason)) return;
    const now = Date.now();
    store.reports.push({
      id: now + '-' + Math.random().toString(36).slice(2, 6),
      time: now, reason, status: 'open',
      reporter: socket.data.clientId, reported: p.data.clientId, reportedIp: ipOf(p),
      messages: (socket.data.chat?.log || []).slice(-30)
    });
    const recent = store.reports.filter(r => r.reported === p.data.clientId && now - r.time < 864e5).length;
    if (recent >= REPORT_BAN_THRESHOLD) {
      const until = now + BAN_HOURS * 36e5;
      store.bans['c:' + p.data.clientId] = until;
      store.bans['i:' + ipOf(p)] = until;
      p.emit('banned', { until });
    }
    save();
    leaveChat(socket);
    socket.emit('reported');
  });

  socket.on('disconnect', () => { leaveChat(socket); broadcastOnline(); });
});

/* ---------- admin ---------- */
function adminAuth(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).send('Admin disabled. Set ADMIN_PASSWORD.');
  const h = req.headers.authorization || '';
  const pw = Buffer.from(h.split(' ')[1] || '', 'base64').toString().split(':').slice(1).join(':');
  if (pw === ADMIN_PASSWORD) return next();
  res.set('WWW-Authenticate', 'Basic realm="PCIU Strangers Admin"').status(401).send('Login required');
}
app.get('/admin', adminAuth, (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
app.get('/admin/api/reports', adminAuth, (req, res) => {
  res.json({ reports: [...store.reports].reverse().slice(0, 200), bans: store.bans });
});
app.post('/admin/api/ban', adminAuth, (req, res) => {
  const { clientId, ip, hours } = req.body || {};
  const until = Date.now() + (Number(hours) || 24) * 36e5;
  if (clientId) store.bans['c:' + clientId] = until;
  if (ip) store.bans['i:' + ip] = until;
  save(); res.json({ ok: true });
});
app.post('/admin/api/resolve', adminAuth, (req, res) => {
  const r = store.reports.find(x => x.id === (req.body || {}).id);
  if (r) { r.status = 'resolved'; save(); }
  res.json({ ok: true });
});

app.get('/healthz', (req, res) => res.send('ok'));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/logo.png', (req, res) => res.sendFile(path.join(__dirname, 'logo.png')));
server.listen(PORT, () => console.log('PCIU Strangers running on http://localhost:' + PORT));
