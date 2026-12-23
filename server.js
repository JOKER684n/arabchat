'use strict';

/*
 * دردشة عربية — سيرفر واحد صغير
 * Express + Socket.IO + SQLite (better-sqlite3)
 * غرفة عامة + محادثات خاصة + مجموعات + قنوات + حالات 24 ساعة
 */

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/* ---------------- مفتاح الجلسات ---------------- */
let SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET) {
  const secretFile = path.join(DATA_DIR, 'session.key');
  if (fs.existsSync(secretFile)) SESSION_SECRET = fs.readFileSync(secretFile, 'utf8').trim();
  else {
    SESSION_SECRET = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretFile, SESSION_SECRET, { mode: 0o600 });
  }
}

/* ---------------- قاعدة البيانات ---------------- */
const db = new Database(path.join(DATA_DIR, 'chat.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    username_lower TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL CHECK (type IN ('group', 'channel')),
    name TEXT NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS members (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    role TEXT NOT NULL DEFAULT 'member',
    created_at TEXT NOT NULL,
    PRIMARY KEY (conversation_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL CHECK (scope IN ('public', 'dm', 'group', 'channel')),
    conversation_id INTEGER REFERENCES conversations(id),
    dm_user_id INTEGER REFERENCES users(id),
    sender_id INTEGER NOT NULL REFERENCES users(id),
    body TEXT NOT NULL,
    image TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS statuses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    body TEXT,
    image TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS status_views (
    status_id INTEGER NOT NULL REFERENCES statuses(id),
    viewer_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    PRIMARY KEY (status_id, viewer_id)
  );
  CREATE INDEX IF NOT EXISTS idx_messages_public ON messages (scope, id);
  CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages (conversation_id, id);
  CREATE INDEX IF NOT EXISTS idx_messages_dm ON messages (dm_user_id, sender_id, id);
  CREATE INDEX IF NOT EXISTS idx_statuses_user ON statuses (user_id, id);
`);

/* ترقية قاعدة بيانات قديمة: عمود الصورة في الرسايل */
const messageColumns = db.prepare('PRAGMA table_info(messages)').all().map(function (col) { return col.name; });
if (messageColumns.indexOf('image') === -1) db.exec('ALTER TABLE messages ADD COLUMN image TEXT');

const q = {
  insertUser: db.prepare('INSERT INTO users (username, username_lower, password_hash, created_at) VALUES (?, ?, ?, ?)'),
  userByName: db.prepare('SELECT * FROM users WHERE username_lower = ?'),
  userById: db.prepare('SELECT id, username FROM users WHERE id = ?'),
  listUsers: db.prepare('SELECT id, username FROM users WHERE id != ? ORDER BY username_lower'),
  insertConversation: db.prepare('INSERT INTO conversations (type, name, owner_id, created_at) VALUES (?, ?, ?, ?)'),
  conversationById: db.prepare('SELECT * FROM conversations WHERE id = ?'),
  addMember: db.prepare('INSERT OR IGNORE INTO members (conversation_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'),
  memberRow: db.prepare('SELECT * FROM members WHERE conversation_id = ? AND user_id = ?'),
  conversationMembers: db.prepare(`SELECT u.id, u.username, m.role FROM members m JOIN users u ON u.id = m.user_id
      WHERE m.conversation_id = ? ORDER BY m.role = 'owner' DESC, u.username_lower`),
  myConversations: db.prepare(`SELECT c.*, m.role FROM members m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.user_id = ? ORDER BY c.id DESC`),
  discoverConversations: db.prepare(`SELECT c.* FROM conversations c
      WHERE NOT EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id AND m.user_id = ?)
      ORDER BY c.id DESC`),
  insertMessage: db.prepare('INSERT INTO messages (scope, conversation_id, dm_user_id, sender_id, body, image, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  messageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
  publicMessages: db.prepare("SELECT * FROM messages WHERE scope = 'public' AND id > ? ORDER BY id ASC LIMIT ?"),
  convMessages: db.prepare("SELECT * FROM messages WHERE scope = ? AND conversation_id = ? AND id > ? ORDER BY id ASC LIMIT ?"),
  dmMessages: db.prepare(`SELECT * FROM messages WHERE scope = 'dm' AND id > ?
      AND ((sender_id = ? AND dm_user_id = ?) OR (sender_id = ? AND dm_user_id = ?)) ORDER BY id ASC LIMIT ?`),
  publicLatest: db.prepare("SELECT * FROM messages WHERE scope = 'public' ORDER BY id DESC LIMIT ?"),
  convLatest: db.prepare('SELECT * FROM messages WHERE scope = ? AND conversation_id = ? ORDER BY id DESC LIMIT ?'),
  dmLatest: db.prepare(`SELECT * FROM messages WHERE scope = 'dm'
      AND ((sender_id = ? AND dm_user_id = ?) OR (sender_id = ? AND dm_user_id = ?)) ORDER BY id DESC LIMIT ?`),
  insertStatus: db.prepare('INSERT INTO statuses (user_id, body, image, created_at) VALUES (?, ?, ?, ?)'),
  statusById: db.prepare('SELECT * FROM statuses WHERE id = ?'),
  activeStatuses: db.prepare('SELECT * FROM statuses WHERE created_at > ? ORDER BY id ASC'),
  deleteOldStatuses: db.prepare('DELETE FROM statuses WHERE created_at <= ?'),
  viewStatus: db.prepare('INSERT OR IGNORE INTO status_views (status_id, viewer_id, created_at) VALUES (?, ?, ?)'),
  statusViewers: db.prepare('SELECT viewer_id FROM status_views WHERE status_id = ?')
};

/* ---------------- كلمات المرور ---------------- */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return 'scrypt$' + salt + '$' + hash;
}

function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const candidate = crypto.scryptSync(password, parts[1], 64);
  const expected = Buffer.from(parts[2], 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

/* ---------------- الجلسة ---------------- */
const SESSION_COOKIE = 'sid';
const SESSION_DAYS = 30;

function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');
}

function makeSession(userId) {
  const payload = Buffer.from(JSON.stringify({ uid: userId, exp: Date.now() + SESSION_DAYS * 864e5 })).toString('base64url');
  return payload + '.' + sign(payload);
}

function readSession(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = sign(payload);
  if (mac.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || typeof data.uid !== 'number' || typeof data.exp !== 'number') return null;
    if (Date.now() > data.exp) return null;
    return data;
  } catch (e) {
    return null;
  }
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}

function cookieForSession(token, secure) {
  const bits = [SESSION_COOKIE + '=' + encodeURIComponent(token), 'Path=/', 'HttpOnly', 'SameSite=Lax',
    'Max-Age=' + SESSION_DAYS * 24 * 60 * 60];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

/* ---------------- التطبيق ---------------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '6mb' }));
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d', immutable: true }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0, etag: true }));

function isSecure(req) {
  return req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function currentUser(req) {
  const session = readSession(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
  if (!session) return null;
  return q.userById.get(session.uid) || null;
}

function requireUser(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'لازم تسجل الدخول الأول' });
  req.user = user;
  next();
}

function cleanText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function validateBody(body, hasImage) {
  const text = typeof body === 'string' ? body.trim() : '';
  if (!text && !hasImage) return 'الرسالة فاضية';
  if (text.length > 2000) return 'الرسالة طويلة جداً (الحد 2000 حرف)';
  return null;
}

function validateCredentials(username, password) {
  if (username.length < 2 || username.length > 24) return 'اسم المستخدم لازم يكون من 2 إلى 24 حرف';
  if (!/^[\p{L}\p{N}_.\- ]+$/u.test(username)) return 'اسم المستخدم يقبل حروف وأرقام و _ . - فقط';
  if (typeof password !== 'string' || password.length < 6 || password.length > 128) return 'كلمة السر لازم تكون 6 أحرف على الأقل';
  return null;
}

function serializeMessage(row) {
  const sender = q.userById.get(row.sender_id);
  return {
    id: row.id,
    scope: row.scope,
    conversationId: row.conversation_id,
    dmUserId: row.dm_user_id,
    body: row.body,
    image: row.image || null,
    created_at: row.created_at,
    from: sender ? { id: sender.id, username: sender.username } : { id: row.sender_id, username: '؟' }
  };
}

/* ---------------- الحسابات ---------------- */
app.post('/api/register', (req, res) => {
  const username = cleanText(req.body && req.body.username, 24);
  const password = req.body && req.body.password;
  const error = validateCredentials(username, password);
  if (error) return res.status(400).json({ error });
  const lower = username.toLowerCase();
  if (q.userByName.get(lower)) return res.status(409).json({ error: 'الاسم ده محجوز، جرب اسم تاني' });
  let info;
  try {
    info = q.insertUser.run(username, lower, hashPassword(password), new Date().toISOString());
  } catch (e) {
    return res.status(409).json({ error: 'الاسم ده محجوز، جرب اسم تاني' });
  }
  const id = Number(info.lastInsertRowid);
  res.setHeader('Set-Cookie', cookieForSession(makeSession(id), isSecure(req)));
  res.json({ user: { id, username } });
});

app.post('/api/login', (req, res) => {
  const username = cleanText(req.body && req.body.username, 24);
  const password = req.body && req.body.password;
  if (!username || typeof password !== 'string' || !password) return res.status(400).json({ error: 'اكتب اسم المستخدم وكلمة السر' });
  const user = q.userByName.get(username.toLowerCase());
  if (!user || !verifyPassword(password, user.password_hash)) return res.status(401).json({ error: 'اسم المستخدم أو كلمة السر غلط' });
  res.setHeader('Set-Cookie', cookieForSession(makeSession(user.id), isSecure(req)));
  res.json({ user: { id: user.id, username: user.username } });
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/me', requireUser, (req, res) => res.json({ user: req.user }));

app.get('/api/users', requireUser, (req, res) => res.json({ users: q.listUsers.all(req.user.id) }));

/* ---------------- المحادثات ---------------- */
function conversationView(row) {
  const members = q.conversationMembers.all(row.id);
  return { id: row.id, type: row.type, name: row.name, ownerId: row.owner_id, members, role: row.role };
}

app.get('/api/conversations', requireUser, (req, res) => {
  const mine = q.myConversations.all(req.user.id).map(conversationView);
  const discover = q.discoverConversations.all(req.user.id).map(function (row) {
    return { id: row.id, type: row.type, name: row.name, ownerId: row.owner_id, members: q.conversationMembers.all(row.id) };
  });
  res.json({
    users: q.listUsers.all(req.user.id),
    groups: mine.filter(function (c) { return c.type === 'group'; }),
    channels: mine.filter(function (c) { return c.type === 'channel'; }),
    discover: discover
  });
});

app.post('/api/groups', requireUser, (req, res) => {
  const name = cleanText(req.body && req.body.name, 40);
  if (name.length < 2) return res.status(400).json({ error: 'اكتب اسم للمجموعة (حرفين على الأقل)' });
  const memberIds = Array.isArray(req.body && req.body.memberIds) ? req.body.memberIds : [];
  const info = q.insertConversation.run('group', name, req.user.id, new Date().toISOString());
  const id = Number(info.lastInsertRowid);
  q.addMember.run(id, req.user.id, 'owner', new Date().toISOString());
  memberIds.forEach(function (rawId) {
    const user = q.userById.get(Number(rawId));
    if (user && user.id !== req.user.id) q.addMember.run(id, user.id, 'member', new Date().toISOString());
  });
  const row = q.conversationById.get(id);
  row.role = 'owner';
  res.json({ conversation: conversationView(row) });
});

app.post('/api/channels', requireUser, (req, res) => {
  const name = cleanText(req.body && req.body.name, 40);
  if (name.length < 2) return res.status(400).json({ error: 'اكتب اسم للقناة (حرفين على الأقل)' });
  const info = q.insertConversation.run('channel', name, req.user.id, new Date().toISOString());
  const id = Number(info.lastInsertRowid);
  q.addMember.run(id, req.user.id, 'owner', new Date().toISOString());
  const row = q.conversationById.get(id);
  row.role = 'owner';
  res.json({ conversation: conversationView(row) });
});

app.post('/api/conversations/:id/join', requireUser, (req, res) => {
  const conv = q.conversationById.get(Number(req.params.id));
  if (!conv) return res.status(404).json({ error: 'المجموعة أو القناة مش موجودة' });
  q.addMember.run(conv.id, req.user.id, conv.type === 'channel' ? 'reader' : 'member', new Date().toISOString());
  const row = q.conversationById.get(conv.id);
  row.role = q.memberRow.get(conv.id, req.user.id).role;
  res.json({ conversation: conversationView(row) });
});

app.get('/api/conversations/:id', requireUser, (req, res) => {
  const conv = q.conversationById.get(Number(req.params.id));
  if (!conv) return res.status(404).json({ error: 'مش موجود' });
  const member = q.memberRow.get(conv.id, req.user.id);
  if (!member) return res.status(403).json({ error: 'انت مش عضو هنا' });
  conv.role = member.role;
  res.json({ conversation: conversationView(conv) });
});

/* ---------------- الرسائل ---------------- */
function canPost(userId, scope, id) {
  if (scope === 'public') return { ok: true };
  if (scope === 'dm') {
    const other = q.userById.get(Number(id));
    if (!other) return { error: 'المستخدم مش موجود' };
    if (other.id === userId) return { error: 'مش ممكن تبعت لنفسك' };
    return { ok: true, dmUserId: other.id };
  }
  if (scope === 'group' || scope === 'channel') {
    const conv = q.conversationById.get(Number(id));
    if (!conv) return { error: 'المحادثة مش موجودة' };
    if (conv.type !== scope) return { error: 'نوع المحادثة غلط' };
    const member = q.memberRow.get(conv.id, userId);
    if (!member) return { error: 'انت مش عضو هنا' };
    if (scope === 'channel' && member.role !== 'owner') return { error: 'القناة دي للقراءة بس، صاحبها اللي بينشر' };
    return { ok: true, conversationId: conv.id };
  }
  return { error: 'نوع الرسالة غلط' };
}

function saveMessage(userId, scope, target, body, image) {
  const now = new Date().toISOString();
  const info = q.insertMessage.run(scope, target.conversationId || null, target.dmUserId || null, userId, body, image || null, now);
  return serializeMessage(q.messageById.get(Number(info.lastInsertRowid)));
}

function roomsFor(message) {
  if (message.scope === 'public') return ['public'];
  if (message.scope === 'dm') return ['u:' + message.from.id, 'u:' + message.dmUserId];
  return ['c:' + message.conversationId];
}

app.get('/api/overview', requireUser, (req, res) => {
  const last = {};
  const pub = q.publicLatest.get(1);
  if (pub) last.public = serializeMessage(pub);
  q.myConversations.all(req.user.id).forEach(function (conv) {
    const row = q.convLatest.get(conv.type, conv.id, 1);
    if (row) last[conv.type + ':' + conv.id] = serializeMessage(row);
  });
  q.listUsers.all(req.user.id).forEach(function (user) {
    const row = q.dmLatest.get(req.user.id, user.id, user.id, req.user.id, 1);
    if (row) last['dm:' + user.id] = serializeMessage(row);
  });
  res.json({ last: last });
});

app.get('/api/messages', requireUser, (req, res) => {
  const scope = String(req.query.scope || 'public');
  const after = Number(req.query.after || 0) || 0;
  const limit = Math.min(Math.max(Number(req.query.limit || 200) || 200, 1), 500);
  if (scope === 'public') return res.json({ messages: q.publicMessages.all(after, limit).map(serializeMessage) });
  if (scope === 'dm') {
    const other = q.userById.get(Number(req.query.id));
    if (!other) return res.status(404).json({ error: 'المستخدم مش موجود' });
    const rows = q.dmMessages.all(after, req.user.id, other.id, other.id, req.user.id, limit);
    return res.json({ messages: rows.map(serializeMessage) });
  }
  if (scope === 'group' || scope === 'channel') {
    const conv = q.conversationById.get(Number(req.query.id));
    if (!conv) return res.status(404).json({ error: 'المحادثة مش موجودة' });
    if (!q.memberRow.get(conv.id, req.user.id)) return res.status(403).json({ error: 'انت مش عضو هنا' });
    return res.json({ messages: q.convMessages.all(scope, conv.id, after, limit).map(serializeMessage) });
  }
  res.status(400).json({ error: 'نوع الرسالة غلط' });
});

app.post('/api/messages', requireUser, (req, res) => {
  const scope = String((req.body && req.body.scope) || 'public');
  let image = null;
  if (req.body && req.body.image) {
    image = saveImageDataUrl(req.body.image);
    if (!image) return res.status(400).json({ error: 'الصورة غير مدعومة أو كبيرة (الحد 4 ميجا)' });
  }
  const error = validateBody(req.body && req.body.body, !!image);
  if (error) return res.status(400).json({ error });
  const check = canPost(req.user.id, scope, req.body && req.body.id);
  if (check.error) return res.status(403).json({ error: check.error });
  const message = saveMessage(req.user.id, scope, check, String((req.body && req.body.body) || '').trim(), image);
  roomsFor(message).forEach(function (room) { io.to(room).emit('message:new', message); });
  res.json({ message });
});

/* ---------------- الحالات (24 ساعة) ---------------- */
const STATUS_TTL_MS = 24 * 60 * 60 * 1000;

function saveImageDataUrl(dataUrl) {
  const match = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!match) return null;
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > 4 * 1024 * 1024) return null;
  const name = crypto.randomBytes(16).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buffer);
  return '/uploads/' + name;
}

app.get('/api/statuses', requireUser, (req, res) => {
  const cutoff = new Date(Date.now() - STATUS_TTL_MS).toISOString();
  q.deleteOldStatuses.run(cutoff);
  const rows = q.activeStatuses.all(cutoff);
  const byUser = new Map();
  rows.forEach(function (row) {
    if (!byUser.has(row.user_id)) {
      const user = q.userById.get(row.user_id);
      if (!user) return;
      byUser.set(row.user_id, { user, items: [], allViewed: true });
    }
    const entry = byUser.get(row.user_id);
    const viewed = q.statusViewers.all(row.id).some(function (v) { return v.viewer_id === req.user.id; });
    if (!viewed) entry.allViewed = false;
    entry.items.push({ id: row.id, body: row.body, image: row.image, created_at: row.created_at, viewed });
  });
  const groups = Array.from(byUser.values()).sort(function (a, b) {
    if (a.user.id === req.user.id) return -1;
    if (b.user.id === req.user.id) return 1;
    return b.items[b.items.length - 1].id - a.items[a.items.length - 1].id;
  });
  res.json({ statuses: groups });
});

app.post('/api/statuses', requireUser, (req, res) => {
  const body = cleanText(req.body && req.body.body, 500);
  const imageData = req.body && req.body.image;
  let image = null;
  if (imageData) {
    image = saveImageDataUrl(imageData);
    if (!image) return res.status(400).json({ error: 'الصورة غير مدعومة أو كبيرة (الحد 4 ميجا)' });
  }
  if (!body && !image) return res.status(400).json({ error: 'اكتب نص أو اختار صورة للحالة' });
  const info = q.insertStatus.run(req.user.id, body || null, image, new Date().toISOString());
  const row = q.statusById.get(Number(info.lastInsertRowid));
  const payload = { id: row.id, body: row.body, image: row.image, created_at: row.created_at, user: req.user };
  io.emit('status:new', payload);
  res.json({ status: payload });
});

app.post('/api/statuses/:id/view', requireUser, (req, res) => {
  const row = q.statusById.get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'الحالة مش موجودة' });
  q.viewStatus.run(row.id, req.user.id, new Date().toISOString());
  res.json({ ok: true });
});

/* ---------------- السيرفر + Socket.IO ---------------- */
const server = http.createServer(app);
const io = new Server(server);

io.use(function (socket, next) {
  const session = readSession(parseCookies(socket.handshake.headers.cookie)[SESSION_COOKIE]);
  if (!session) return next(new Error('unauthorized'));
  const user = q.userById.get(session.uid);
  if (!user) return next(new Error('unauthorized'));
  socket.user = user;
  next();
});

io.on('connection', function (socket) {
  socket.join('u:' + socket.user.id);
  socket.join('public');
  q.myConversations.all(socket.user.id).forEach(function (conv) { socket.join('c:' + conv.id); });

  socket.on('message:send', function (payload, ack) {
    if (typeof ack !== 'function') ack = function () {};
    const scope = String((payload && payload.scope) || 'public');
    let image = null;
    if (payload && payload.image) {
      image = saveImageDataUrl(payload.image);
      if (!image) return ack({ error: 'الصورة غير مدعومة أو كبيرة (الحد 4 ميجا)' });
    }
    const error = validateBody(payload && payload.body, !!image);
    if (error) return ack({ error });
    const check = canPost(socket.user.id, scope, payload && payload.id);
    if (check.error) return ack({ error: check.error });
    const message = saveMessage(socket.user.id, scope, check, String((payload && payload.body) || '').trim(), image);
    roomsFor(message).forEach(function (room) { io.to(room).emit('message:new', message); });
    ack({ message });
  });

  socket.on('typing', function (payload) {
    const scope = String((payload && payload.scope) || 'public');
    const id = Number(payload && payload.id) || 0;
    const from = { id: socket.user.id, username: socket.user.username };
    if (scope === 'public') {
      socket.to('public').emit('typing', { scope: 'public', from });
      return;
    }
    if (scope === 'dm') {
      const other = q.userById.get(id);
      if (!other || other.id === socket.user.id) return;
      io.to('u:' + other.id).emit('typing', { scope: 'dm', dmUserId: other.id, from });
      return;
    }
    if (scope === 'group' || scope === 'channel') {
      if (!q.memberRow.get(id, socket.user.id)) return;
      socket.to('c:' + id).emit('typing', { scope: scope, conversationId: id, from: from });
    }
  });

  socket.on('conversation:join', function (payload, ack) {
    const conv = q.conversationById.get(Number(payload && payload.id));
    if (!conv) return typeof ack === 'function' && ack({ error: 'مش موجود' });
    if (!q.memberRow.get(conv.id, socket.user.id)) return typeof ack === 'function' && ack({ error: 'انت مش عضو هنا' });
    socket.join('c:' + conv.id);
    if (typeof ack === 'function') ack({ ok: true });
  });
});

/* ---------------- تحميل تطبيق الأندرويد ---------------- */
const APP_APK = path.join(DATA_DIR, 'app.apk');
app.get('/app.apk', function (req, res) {
  if (!fs.existsSync(APP_APK)) return res.status(404).json({ error: 'ملف التطبيق مش موجود' });
  const size = fs.statSync(APP_APK).size;
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', 'attachment; filename="arabchat-2.1.0.apk"');
  res.setHeader('Content-Length', String(size));
  res.setHeader('Cache-Control', 'public, max-age=600');
  fs.createReadStream(APP_APK).pipe(res);
});

app.get('/healthz', function (req, res) { res.json({ ok: true }); });

app.use(function (req, res) {
  res.status(404).json({ error: 'مش موجود' });
});

server.listen(PORT, '0.0.0.0', function () {
  console.log('arabchat شغال على المنفذ ' + PORT);
});
