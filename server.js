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
// حد الرفع الواحد. الخام مش بيتضخم بالـ base64 فـ25 ميجا معقولة.
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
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

// بحث عربي (بند «البحث الذكي»): تطبيع الحروف قبل المقارنة، عشان «احمد» يلاقي
// «أحمد»، و«مكالمه» تلاقي «مكالمة»، والتشكيل ما يفرقش. الدالة بتتسجل في SQLite
// وبتتستخدم في الاستعلام نفسه، فمفيش نسخة زيادة من المحتوى ولا فهرس جديد.
function normArabic(v) {
  return String(v == null ? '' : v)
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
    .replace(/\u0629/g, '\u0647')
    .replace(/\u0649/g, '\u064A')
    .replace(/\u0624/g, '\u0648')
    .replace(/\u0626/g, '\u064A')
    .toLowerCase();
}
try { db.function('norm', { deterministic: true }, normArabic); } catch (e) {}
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
if (messageColumns.indexOf('reply_to') === -1) db.exec('ALTER TABLE messages ADD COLUMN reply_to INTEGER');
if (messageColumns.indexOf('deleted') === -1) db.exec('ALTER TABLE messages ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
const userColumns = db.prepare('PRAGMA table_info(users)').all().map(function (c) { return c.name; });
// هوية رقمية ثابتة لكل حساب (رقم عرب شات)، منفصلة عن المعرّف المكتوب.
if (userColumns.indexOf('arabchat_id') === -1) {
  db.exec('ALTER TABLE users ADD COLUMN arabchat_id TEXT');
}
db.exec('UPDATE users SET arabchat_id = CAST(100000000 + id AS TEXT) WHERE arabchat_id IS NULL OR arabchat_id = \'\'');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_arabchat_id ON users(arabchat_id)');
try {
  db.exec("INSERT INTO user_events (user_id, kind, value, at) SELECT id, 'joined', '1', created_at FROM users WHERE id NOT IN (SELECT user_id FROM user_events WHERE kind = 'joined')");
} catch (e) {}
// الحالة المزاجية ورسالة الترحيب: نص حر قصير بيتغير من التطبيق.
// التوثيق بالنجوم: تاريخ انتهاء بيتحسب عليه الشعار، فبينتهي لوحده.
if (userColumns.indexOf('verified_until') === -1) {
  db.exec('ALTER TABLE users ADD COLUMN verified_until TEXT');
}
if (userColumns.indexOf('mood') === -1) {
  db.exec('ALTER TABLE users ADD COLUMN mood TEXT');
}
// فرق التوقيت بالساعات*60 (دقايق): بيخلي التطبيق يعرض ساعة الطرف التاني.
if (userColumns.indexOf('tz_offset') === -1) {
  db.exec('ALTER TABLE users ADD COLUMN tz_offset INTEGER');
}
if (userColumns.indexOf('welcome') === -1) {
  db.exec('ALTER TABLE users ADD COLUMN welcome TEXT');
}
if (userColumns.indexOf('avatar') === -1) db.exec('ALTER TABLE users ADD COLUMN avatar TEXT');
// دليل ArabChat: الظهور فيه اختياري ومقفول افتراضيًا. الحساب مش بيتعرض لأي حد
// غير لما صاحبه يفتحه بنفسه، والقفل بيرجّعه مخفي فورًا.
if (userColumns.indexOf('directory_optin') === -1) {
  db.exec('ALTER TABLE users ADD COLUMN directory_optin INTEGER NOT NULL DEFAULT 0');
}
const conversationColumns = db.prepare('PRAGMA table_info(conversations)').all().map(function (c) { return c.name; });
if (conversationColumns.indexOf('avatar') === -1) db.exec('ALTER TABLE conversations ADD COLUMN avatar TEXT');
if (userColumns.indexOf('last_seen') === -1) db.exec('ALTER TABLE users ADD COLUMN last_seen TEXT');
// Who may start a conversation with me: everyone, only people I already talk to,
// or nobody. Kept on the user row and enforced on the server, not in the app.
if (userColumns.indexOf('msg_from') === -1) db.exec("ALTER TABLE users ADD COLUMN msg_from TEXT NOT NULL DEFAULT 'everyone'");
// A real, server-side verified flag: any account can be marked, the client only renders it.
if (userColumns.indexOf('verified') === -1) db.exec('ALTER TABLE users ADD COLUMN verified INTEGER NOT NULL DEFAULT 0');
if (userColumns.indexOf('email') === -1) db.exec('ALTER TABLE users ADD COLUMN email TEXT');
// اسم العرض حقل حر، والمعرّف (@) هو اللي بيستخدمه البحث وقواعد الآي دي.
if (userColumns.indexOf('display_name') === -1) {
  db.exec('ALTER TABLE users ADD COLUMN display_name TEXT');
  // Nobody ends up nameless: the old single value becomes both.
  db.exec("UPDATE users SET display_name = username WHERE display_name IS NULL OR display_name = ''");
}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users(email) WHERE email IS NOT NULL'); } catch (e) {}
// Seeded verified accounts: a real column, so anyone can be marked later.
try {
  db.prepare("UPDATE users SET verified = 1 WHERE username_lower IN ('arab.chat','m.song')").run();
} catch (e) { /* table not ready yet on a brand new database */ }
if (messageColumns.indexOf('audio') === -1) db.exec('ALTER TABLE messages ADD COLUMN audio TEXT');
// Real delivery and read state, per message: the sender's ticks read from these.
if (messageColumns.indexOf('delivered_at') === -1) db.exec('ALTER TABLE messages ADD COLUMN delivered_at TEXT');
if (messageColumns.indexOf('read_at') === -1) db.exec('ALTER TABLE messages ADD COLUMN read_at TEXT');
// Thumbnail of a photo message: a small blurred copy the recipient sees before
// they decide to download the full picture on their own connection.
if (messageColumns.indexOf('thumb') === -1) db.exec('ALTER TABLE messages ADD COLUMN thumb TEXT');
if (messageColumns.indexOf('whisper') === -1) db.exec('ALTER TABLE messages ADD COLUMN whisper INTEGER NOT NULL DEFAULT 0');
if (messageColumns.indexOf('whisper_seen_at') === -1) db.exec('ALTER TABLE messages ADD COLUMN whisper_seen_at TEXT');
if (messageColumns.indexOf('quick') === -1) db.exec('ALTER TABLE messages ADD COLUMN quick INTEGER NOT NULL DEFAULT 0');
db.exec('CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages (dm_user_id, sender_id, read_at)');
if (conversationColumns.indexOf('username') === -1) db.exec('ALTER TABLE conversations ADD COLUMN username TEXT');
if (conversationColumns.indexOf('invite_token') === -1) db.exec('ALTER TABLE conversations ADD COLUMN invite_token TEXT');
if (conversationColumns.indexOf('description') === -1) db.exec('ALTER TABLE conversations ADD COLUMN description TEXT');
if (conversationColumns.indexOf('is_public') === -1) db.exec('ALTER TABLE conversations ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0');
if (conversationColumns.indexOf('locked') === -1) db.exec('ALTER TABLE conversations ADD COLUMN locked INTEGER NOT NULL DEFAULT 0');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_username ON conversations (username) WHERE username IS NOT NULL');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_invite ON conversations (invite_token) WHERE invite_token IS NOT NULL');
db.exec('CREATE TABLE IF NOT EXISTS blocks (blocker_id INTEGER NOT NULL REFERENCES users(id), blocked_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY (blocker_id, blocked_id))');
// تقييمات القنوات العامة (بند 21): صف واحد لكل مشترك في القناة — القيد الأساسي نفسه
// هو اللي بيمنع التكرار، والتقييم مسموح للمشتركين الحقيقيين بس (بيتأكد في المسار).
// المنشورات المحفوظة (بند 23): صف واحد لكل (حساب، منشور). الحفظ بيشتغل على منشورات
// القنوات اللي يقدر يشوفها، والقايمة بترجع له منشوراته هو بس.
db.exec(`CREATE TABLE IF NOT EXISTS saved_posts (
  user_id INTEGER NOT NULL REFERENCES users(id),
  message_id INTEGER NOT NULL REFERENCES messages(id),
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, message_id)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS channel_ratings (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  stars INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, user_id)
)`);
// سجل الهدايا (بند 26): صف واحد لكل هدية اتبعتت — مين بعت، مين استلم، أي هدية،
// سعرها، والرسالة اللي وصلت في الشات. UNIQUE(message_id) يمنع أي تكرار.
db.exec(`CREATE TABLE IF NOT EXISTS gift_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id INTEGER NOT NULL REFERENCES users(id),
  to_id INTEGER NOT NULL REFERENCES users(id),
  gift_id TEXT NOT NULL,
  price INTEGER NOT NULL,
  message_id INTEGER UNIQUE REFERENCES messages(id),
  created_at TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_gift_log_from ON gift_log (from_id, id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_gift_log_to ON gift_log (to_id, id)');
// A changed ID stays with its old owner for a while: nobody else can take it
// the same day he lets it go.
db.exec('CREATE TABLE IF NOT EXISTS id_holds (username_lower TEXT PRIMARY KEY, user_id INTEGER NOT NULL, until TEXT NOT NULL)');
// A private name one account keeps for another. It belongs to the owner only:
// it is never attached to the other person's user object, a message, a member
// list or anything they receive.
db.exec(`CREATE TABLE IF NOT EXISTS nicknames (
  owner_id INTEGER NOT NULL,
  target_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, target_id)
)`);
// How an account presents itself: a short title, an avatar frame, a name colour
// and a badge. Nothing here is bought; the locked ones wait for a way to earn
// them, and the server refuses them until then.
// ---- الحساب الاجتماعي: نقاط، أصدقاء، متابعة، منشورات، مشاهدات القناة ----
// كل الأرقام دي بتتحسب على السيرفر من حاجات هو شايفها، فالعميل المعدل ما يقدرش
// يكتب لنفسه مستوى ولا نقاط.
db.exec(`
  CREATE TABLE IF NOT EXISTS user_stats (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    messages_sent INTEGER NOT NULL DEFAULT 0,
    calls_started INTEGER NOT NULL DEFAULT 0,
    active_days INTEGER NOT NULL DEFAULT 0,
    last_active_day TEXT,
    xp INTEGER NOT NULL DEFAULT 0
  );
  -- أيام النشاط: صف واحد لكل يوم لكل حساب. منها بنحسب أطول ستريك من داتا
  -- حقيقية، مش من رقم مخزّن ممكن يغلط.
  CREATE TABLE IF NOT EXISTS active_days (
    user_id INTEGER NOT NULL REFERENCES users(id),
    day TEXT NOT NULL,
    PRIMARY KEY (user_id, day)
  );
  CREATE TABLE IF NOT EXISTS friends (
    a_id INTEGER NOT NULL REFERENCES users(id),
    b_id INTEGER NOT NULL REFERENCES users(id),
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
    requested_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    PRIMARY KEY (a_id, b_id)
  );
  CREATE TABLE IF NOT EXISTS follows (
    follower_id INTEGER NOT NULL REFERENCES users(id),
    followee_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    PRIMARY KEY (follower_id, followee_id)
  );
  CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    body TEXT NOT NULL,
    image TEXT,
    created_at TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS channel_views (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    PRIMARY KEY (conversation_id, user_id)
  );
`);

// سجل المكالمات (بند 15 — مدة المكالمة): صف واحد لكل مكالمة انتهت، فيه وقت
// القبول والانتهاء. المدة بتتحسب على السيرفر من الساعتين دول، مش من العميل.
db.exec(`
  CREATE TABLE IF NOT EXISTS call_log (
    call_id TEXT PRIMARY KEY,
    from_id INTEGER NOT NULL REFERENCES users(id),
    to_id INTEGER NOT NULL REFERENCES users(id),
    started_at TEXT NOT NULL,
    accepted_at TEXT,
    ended_at TEXT NOT NULL,
    seconds INTEGER NOT NULL DEFAULT 0,
    result TEXT NOT NULL
  );
`);

// مشاركة الموقع (مواصفة صاحبة التطبيق، ١٩ صفحة): اتجاه لكل (مالك، مشاهد)،
// والمستوى approximate دايم أو live بمدة محددة. لقطة واحدة لكل اتجاه — مفيش
// سجل مواقع، وأي إيقاف أو انتهاء بيمسح اللقطة.
db.exec(`
  CREATE TABLE IF NOT EXISTS location_shares (
    id TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    viewer_id INTEGER NOT NULL REFERENCES users(id),
    level TEXT NOT NULL CHECK (level IN ('approximate', 'live')),
    activated_at TEXT NOT NULL,
    expires_at TEXT,
    ended_at TEXT,
    ended_reason TEXT,
    UNIQUE (owner_id, viewer_id)
  );
`);
db.exec(`CREATE TABLE IF NOT EXISTS location_snapshots (
    share_id TEXT PRIMARY KEY REFERENCES location_shares(id),
    lat REAL, lon REAL, accuracy_m INTEGER,
    city TEXT, district TEXT,
    updated_at TEXT NOT NULL
  );`);
db.exec(`CREATE TABLE IF NOT EXISTS location_requests (
    id TEXT PRIMARY KEY,
    requester_id INTEGER NOT NULL REFERENCES users(id),
    target_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    seen_at TEXT, dismissed_at TEXT,
    UNIQUE (requester_id, target_id)
  );`);

// النجوم: رصيد ودفتر حركات. كل تغيير بيتكتب في الدفتر، والرصيد بيتحسب على
// السيرفر بس — العميل ما بيبعتش رصيد ولا بيحدد سعر.
db.exec(`
  CREATE TABLE IF NOT EXISTS star_balance (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    balance INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS star_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    delta INTEGER NOT NULL,
    reason TEXT NOT NULL,
    peer_id INTEGER REFERENCES users(id),
    note TEXT,
    created_at TEXT NOT NULL
  );

  -- أوامر شراء النجوم. كل محاولة ليها order_id، والمرجع من بوابة الدفع فريد،
  -- وكل تسليم webhook بيتسجل عشان مايتحسبش مرتين.
  CREATE TABLE IF NOT EXISTS star_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    pack_id TEXT NOT NULL,
    stars INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    number TEXT NOT NULL,
    method TEXT NOT NULL,
    reference TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    instruction TEXT,
    created_at TEXT NOT NULL,
    paid_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS star_orders_reference ON star_orders(reference);
  -- أحداث الحساب: الانضمام، طلوع المستوى، وأول مرة في كل حاجة. دي مادة
  -- الملف الشخصي الزمني، وبتتكتب مرة واحدة لكل نوع.
  CREATE TABLE IF NOT EXISTS user_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL,
    value TEXT,
    at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS user_events_once ON user_events(user_id, kind, value);
  -- رسايل مجدولة: بتتبعت من السيرفر في وقتها حتى لو التليفون مقفول.
  CREATE TABLE IF NOT EXISTS scheduled_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    scope TEXT NOT NULL,
    conv_id INTEGER,
    dm_user_id INTEGER,
    body TEXT NOT NULL,
    send_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    message_id INTEGER
  );
  CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled_messages(status, send_at);
  -- تذكير بالرد: واحد لكل محادثة مش متجاوب عليها، وبيت cleared أول ما يجي رد.
  CREATE TABLE IF NOT EXISTS reply_reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    peer_id INTEGER NOT NULL REFERENCES users(id),
    message_id INTEGER NOT NULL,
    due_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS reply_reminders_pending ON reply_reminders(user_id, peer_id) WHERE status = 'pending';
  -- ملاحظات خاصة: لصاحب الحساب بس، وعمرها ما بتدخل رسالة ولا payload.
  CREATE TABLE IF NOT EXISTS chat_notes (
    user_id INTEGER NOT NULL REFERENCES users(id),
    scope TEXT NOT NULL,
    target_id INTEGER NOT NULL,
    body TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, scope, target_id)
  );
  -- إعدادات بتتغير من السيرفر: الأسعار والباقات وإصدار التطبيق.
  CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS star_order_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_row INTEGER NOT NULL REFERENCES star_orders(id),
    reference TEXT,
    delivery_id TEXT,
    event TEXT,
    status TEXT,
    amount INTEGER,
    note TEXT,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS star_order_events_delivery ON star_order_events(delivery_id);
`);

// إطارات المناسبات (بند 28): صف لكل (حساب، إطار) خده في موسمه.
// توثيق القنوات (بند 29): شارة «قناة رسمية» بتتمنح من الإدارة بس، مش بتتباع
// ومش صاحب القناة اللي بيحطها لنفسه. منفصلة عن توثيق الحساب العادي.
db.exec(`CREATE TABLE IF NOT EXISTS channel_official (
  conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id),
  granted_at TEXT NOT NULL,
  note TEXT
)`);
db.exec(`CREATE TABLE IF NOT EXISTS frame_claims (
  user_id INTEGER NOT NULL REFERENCES users(id),
  frame TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  PRIMARY KEY (user_id, frame)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS decorations (
  user_id INTEGER PRIMARY KEY,
  title TEXT,
  frame TEXT NOT NULL DEFAULT 'none',
  name_color TEXT NOT NULL DEFAULT 'default',
  badge TEXT NOT NULL DEFAULT 'none',
  updated_at TEXT NOT NULL
)`);
db.prepare('SELECT id FROM conversations WHERE invite_token IS NULL').all().forEach(function (row) {
  db.prepare('UPDATE conversations SET invite_token = ? WHERE id = ?').run(crypto.randomBytes(6).toString('hex'), row.id);
});
db.exec(`
  CREATE TABLE IF NOT EXISTS reactions (
    message_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    emoji TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (message_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS reads (
    chat_key TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    last_id INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (chat_key, user_id)
  );
`);

const q = {
  insertUser: db.prepare('INSERT INTO users (username, username_lower, password_hash, created_at, display_name) VALUES (?, ?, ?, ?, ?)'),
  userByName: db.prepare('SELECT * FROM users WHERE username_lower = ?'),
  userById: db.prepare('SELECT id, username, display_name, arabchat_id, mood, welcome, avatar, verified, verified_until, last_seen, msg_from, created_at, tz_offset FROM users WHERE id = ?'),
  userByHandle: db.prepare('SELECT id, username, display_name, arabchat_id, mood, welcome, avatar, verified, verified_until, created_at, tz_offset FROM users WHERE username_lower = ?'),
  setArabchatId: db.prepare('UPDATE users SET arabchat_id = ? WHERE id = ? AND (arabchat_id IS NULL OR arabchat_id = \'\')'),
  setMood: db.prepare('UPDATE users SET mood = ? WHERE id = ?'),
  setVerifiedUntil: db.prepare('UPDATE users SET verified_until = ? WHERE id = ?'),
  setWelcome: db.prepare('UPDATE users SET welcome = ? WHERE id = ?'),
  schedAdd: db.prepare('INSERT INTO scheduled_messages (user_id, scope, conv_id, dm_user_id, body, send_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?, \'pending\', ?)'),
  schedMine: db.prepare("SELECT * FROM scheduled_messages WHERE user_id = ? AND status = 'pending' ORDER BY send_at ASC"),
  schedById: db.prepare('SELECT * FROM scheduled_messages WHERE id = ?'),
  schedDue: db.prepare("SELECT * FROM scheduled_messages WHERE status = 'pending' AND send_at <= ? ORDER BY send_at ASC LIMIT 20"),
  schedDone: db.prepare('UPDATE scheduled_messages SET status = ?, message_id = ? WHERE id = ?'),
  reminderAdd: db.prepare('INSERT INTO reply_reminders (user_id, peer_id, message_id, due_at, status, created_at) VALUES (?, ?, ?, ?, \'pending\', ?) ON CONFLICT(user_id, peer_id) WHERE status = \'pending\' DO NOTHING'),
  reminderClear: db.prepare("UPDATE reply_reminders SET status = 'cleared' WHERE user_id = ? AND peer_id = ? AND status = 'pending'"),
  reminderDue: db.prepare("SELECT * FROM reply_reminders WHERE status = 'pending' AND due_at <= ? LIMIT 20"),
  reminderSent: db.prepare("UPDATE reply_reminders SET status = 'sent' WHERE id = ?"),
  noteGet: db.prepare('SELECT body, updated_at FROM chat_notes WHERE user_id = ? AND scope = ? AND target_id = ?'),
  noteSet: db.prepare('INSERT INTO chat_notes (user_id, scope, target_id, body, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, scope, target_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at'),
  noteDel: db.prepare('DELETE FROM chat_notes WHERE user_id = ? AND scope = ? AND target_id = ?'),
  eventAdd: db.prepare('INSERT INTO user_events (user_id, kind, value, at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, kind, value) DO NOTHING'),
  eventsFor: db.prepare('SELECT kind, value, at FROM user_events WHERE user_id = ? ORDER BY at DESC, id DESC LIMIT ?'),
  userByEmail: db.prepare('SELECT id, username, avatar, verified, verified_until, last_seen, msg_from FROM users WHERE email = ?'),
  setUserEmail: db.prepare('UPDATE users SET email = ? WHERE id = ?'),
  listUsers: db.prepare('SELECT id, username, avatar, verified, verified_until, last_seen FROM users WHERE id != ? ORDER BY username_lower'),
  // Privacy: no directory. Only people the caller already shares a DM or a group with.
  // دليل ArabChat (بند 19): القنوات العامة بس، والناس اللي فعّلوا الظهور بنفسهم بس.
  directoryChannels: db.prepare(`SELECT c.id, c.name, c.avatar, c.description, c.owner_id, c.created_at,
        (SELECT COUNT(*) FROM members m WHERE m.conversation_id = c.id) AS member_count
      FROM conversations c
      WHERE c.type = 'channel' AND c.is_public = 1
        AND (? = '' OR lower(c.name) LIKE ? ESCAPE '\\')
      ORDER BY member_count DESC, c.id DESC LIMIT ?`),
  directoryChannelById: db.prepare(`SELECT c.id, c.name, c.avatar, c.description, c.owner_id, c.created_at,
        (SELECT COUNT(*) FROM members m WHERE m.conversation_id = c.id) AS member_count
      FROM conversations c WHERE c.id = ? AND c.type = 'channel' AND c.is_public = 1`),
  // الناس: قايمة اللي فعّلوا الظهور، أو مطابقة بالظبط (مفيش بحث جزئي بيرجّع مستخدمين).
  directoryPeople: db.prepare(`SELECT id, username, display_name, arabchat_id, avatar, verified, verified_until, mood, welcome, created_at
      FROM users WHERE directory_optin = 1 AND id != ? ORDER BY id DESC LIMIT ?`),
  directoryPeopleExact: db.prepare(`SELECT id, username, display_name, arabchat_id, avatar, verified, verified_until, mood, welcome, created_at
      FROM users WHERE directory_optin = 1 AND id != ?
        AND (username_lower = ? OR (arabchat_id IS NOT NULL AND arabchat_id = ?))
      LIMIT 20`),
  // صفحات عامة (بند 20): القناة لازم تكون عامة، والحساب لازم يكون فعّل الظهور بنفسه.
  // أي حاجة مش عامة بترجّع 404 — مش 403 — عشان الصفحة ما تقولش إن الحساب موجود أصلاً.
  publicChannelPage: db.prepare(`SELECT c.id, c.name, c.avatar, c.description, c.owner_id, c.created_at,
        (SELECT COUNT(*) FROM members m WHERE m.conversation_id = c.id) AS member_count,
        (SELECT COUNT(*) FROM messages msg WHERE msg.scope = 'channel' AND msg.conversation_id = c.id) AS post_count
      FROM conversations c WHERE c.id = ? AND c.type = 'channel' AND c.is_public = 1`),
  publicChannelPosts: db.prepare(`SELECT msg.id, msg.body, (msg.image IS NOT NULL) AS has_image, msg.created_at,
        u.username AS sender_username, u.display_name AS sender_name
      FROM messages msg JOIN users u ON u.id = msg.sender_id
      WHERE msg.scope = 'channel' AND msg.conversation_id = ?
      ORDER BY msg.id DESC LIMIT ?`),
  publicUserPage: db.prepare(`SELECT id, username, display_name, arabchat_id, avatar, verified, verified_until, mood, welcome, created_at
      FROM users WHERE id = ? AND directory_optin = 1`),
  publicUserChannels: db.prepare(`SELECT c.id, c.name, c.avatar, c.description,
        (SELECT COUNT(*) FROM members m WHERE m.conversation_id = c.id) AS member_count
      FROM conversations c WHERE c.owner_id = ? AND c.type = 'channel' AND c.is_public = 1
      ORDER BY member_count DESC, c.id DESC LIMIT 30`),
  setDirectoryOptin: db.prepare('UPDATE users SET directory_optin = ? WHERE id = ?'),
  userDirectoryOptin: db.prepare('SELECT directory_optin FROM users WHERE id = ?'),
  listKnownUsers: db.prepare(`SELECT DISTINCT u.id, u.username, u.avatar, u.verified, u.verified_until, u.last_seen FROM users u
      WHERE u.id != ?
        AND (
          u.id IN (SELECT dm_user_id FROM messages WHERE scope = 'dm' AND sender_id = ?)
          OR u.id IN (SELECT sender_id FROM messages WHERE scope = 'dm' AND dm_user_id = ?)
          OR u.id IN (SELECT m2.user_id FROM members m2
                      WHERE m2.conversation_id IN (SELECT conversation_id FROM members WHERE user_id = ?))
        )
      ORDER BY u.username_lower`),
  userByArabchatId: db.prepare('SELECT id FROM users WHERE arabchat_id = ?'),
  insertConversation: db.prepare('INSERT INTO conversations (type, name, owner_id, created_at) VALUES (?, ?, ?, ?)'),
  conversationById: db.prepare('SELECT * FROM conversations WHERE id = ?'),
  addMember: db.prepare('INSERT OR IGNORE INTO members (conversation_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'),
  memberRow: db.prepare('SELECT * FROM members WHERE conversation_id = ? AND user_id = ?'),
  conversationMembers: db.prepare(`SELECT u.id, u.username, u.avatar, u.verified, u.verified_until, u.last_seen, m.role FROM members m JOIN users u ON u.id = m.user_id
      WHERE m.conversation_id = ? ORDER BY m.role = 'owner' DESC, u.username_lower`),
  myConversations: db.prepare(`SELECT c.*, m.role FROM members m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.user_id = ? ORDER BY c.id DESC`),
  // Explore shows public channels only. Groups are never listed to non-members:
  // you get into a group through an invite, not by finding it.
  discoverConversations: db.prepare(`SELECT c.* FROM conversations c
      WHERE c.type = 'channel' AND c.is_public = 1
        AND NOT EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id AND m.user_id = ?)
      ORDER BY c.id DESC`),
  insertMessage: db.prepare('INSERT INTO messages (scope, conversation_id, dm_user_id, sender_id, body, image, thumb, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  messageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
  publicMessages: db.prepare("SELECT * FROM messages WHERE scope = 'public' AND id > ? ORDER BY id ASC LIMIT ?"),
  convMessages: db.prepare("SELECT * FROM messages WHERE scope = ? AND conversation_id = ? AND id > ? ORDER BY id ASC LIMIT ?"),
  dmMessages: db.prepare(`SELECT * FROM messages WHERE scope = 'dm' AND id > ?
      AND ((sender_id = ? AND dm_user_id = ?) OR (sender_id = ? AND dm_user_id = ?)) ORDER BY id ASC LIMIT ?`),
  publicLatest: db.prepare("SELECT * FROM messages WHERE scope = 'public' ORDER BY id DESC LIMIT ?"),
  convLatest: db.prepare('SELECT * FROM messages WHERE scope = ? AND conversation_id = ? ORDER BY id DESC LIMIT ?'),
  dmLatest: db.prepare(`SELECT * FROM messages WHERE scope = 'dm'
      AND ((sender_id = ? AND dm_user_id = ?) OR (sender_id = ? AND dm_user_id = ?)) ORDER BY id DESC LIMIT ?`),
  insertMessageReply: db.prepare('INSERT INTO messages (scope, conversation_id, dm_user_id, sender_id, body, image, thumb, created_at, reply_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  setUserName: db.prepare('UPDATE users SET username = ?, username_lower = ? WHERE id = ?'),
  setDisplayName: db.prepare('UPDATE users SET display_name = ? WHERE id = ?'),
  setUserAvatar: db.prepare('UPDATE users SET avatar = ? WHERE id = ?'),
  setConversationName: db.prepare('UPDATE conversations SET name = ? WHERE id = ?'),
  setConversationAvatar: db.prepare('UPDATE conversations SET avatar = ? WHERE id = ?'),
  removeMember: db.prepare('DELETE FROM members WHERE conversation_id = ? AND user_id = ?'),
  setMemberRole: db.prepare('UPDATE members SET role = ? WHERE conversation_id = ? AND user_id = ?'),
  memberCount: db.prepare('SELECT COUNT(*) AS n FROM members WHERE conversation_id = ?'),
  softDeleteMessage: db.prepare("UPDATE messages SET deleted = 1, body = '', image = NULL WHERE id = ?"),
  setUserSeen: db.prepare('UPDATE users SET last_seen = ? WHERE id = ?'),
  markDeliveredDm: db.prepare("UPDATE messages SET delivered_at = ? WHERE scope = 'dm' AND dm_user_id = ? AND sender_id = ? AND delivered_at IS NULL"),
  markReadDm: db.prepare("UPDATE messages SET read_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE scope = 'dm' AND dm_user_id = ? AND sender_id = ? AND read_at IS NULL AND id <= ?"),
  markDeliveredConv: db.prepare("UPDATE messages SET delivered_at = ? WHERE scope = ? AND conversation_id = ? AND sender_id != ? AND delivered_at IS NULL"),
  markReadConv: db.prepare("UPDATE messages SET read_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE scope = ? AND conversation_id = ? AND sender_id != ? AND read_at IS NULL AND id <= ?"),
  unreadDm: db.prepare("SELECT sender_id AS peer, COUNT(*) AS n FROM messages WHERE scope = 'dm' AND dm_user_id = ? AND read_at IS NULL AND deleted = 0 GROUP BY sender_id"),
  unreadConv: db.prepare("SELECT conversation_id AS peer, COUNT(*) AS n FROM messages WHERE scope IN ('group','channel') AND conversation_id IS NOT NULL AND sender_id != ? AND read_at IS NULL AND deleted = 0 GROUP BY conversation_id"),
  insertMessageAudio: db.prepare('INSERT INTO messages (scope, conversation_id, dm_user_id, sender_id, body, image, thumb, audio, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  insertMessageAudioReply: db.prepare('INSERT INTO messages (scope, conversation_id, dm_user_id, sender_id, body, image, thumb, audio, created_at, reply_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  setReaction: db.prepare('INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(message_id, user_id) DO UPDATE SET emoji = excluded.emoji'),
  clearReaction: db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ?'),
  msgPref: db.prepare('SELECT msg_from AS value FROM users WHERE id = ?'),
  getDecoration: db.prepare('SELECT title, frame, name_color, badge FROM decorations WHERE user_id = ?'),
  channelOfficial: db.prepare('SELECT conversation_id, granted_at, note FROM channel_official WHERE conversation_id = ?'),
  channelOfficialSet: db.prepare('INSERT INTO channel_official (conversation_id, granted_at, note) VALUES (?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET granted_at = excluded.granted_at, note = excluded.note'),
  channelOfficialClear: db.prepare('DELETE FROM channel_official WHERE conversation_id = ?'),
  claimFrame: db.prepare('INSERT OR IGNORE INTO frame_claims (user_id, frame, claimed_at) VALUES (?, ?, ?)'),
  myFrameClaims: db.prepare('SELECT frame, claimed_at FROM frame_claims WHERE user_id = ?'),
  hasFrameClaim: db.prepare('SELECT 1 AS ok FROM frame_claims WHERE user_id = ? AND frame = ?'),
  setDecoration: db.prepare('INSERT INTO decorations (user_id, title, frame, name_color, badge, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET title = excluded.title, frame = excluded.frame, name_color = excluded.name_color, badge = excluded.badge, updated_at = excluded.updated_at'),
  myNicknames: db.prepare('SELECT target_id, name FROM nicknames WHERE owner_id = ?'),
  setNickname: db.prepare('INSERT INTO nicknames (owner_id, target_id, name, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(owner_id, target_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at'),
  clearNickname: db.prepare('DELETE FROM nicknames WHERE owner_id = ? AND target_id = ?'),
  getStars: db.prepare('SELECT balance FROM star_balance WHERE user_id = ?'),
  setStars: db.prepare('INSERT INTO star_balance (user_id, balance) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET balance = excluded.balance'),
  addLedger: db.prepare('INSERT INTO star_ledger (user_id, delta, reason, peer_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
  ledgerFor: db.prepare('SELECT * FROM star_ledger WHERE user_id = ? ORDER BY id DESC LIMIT ?'),
  orderInsert: db.prepare('INSERT INTO star_orders (order_id, user_id, pack_id, stars, amount, number, method, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  orderById: db.prepare('SELECT * FROM star_orders WHERE order_id = ?'),
  orderByRowId: db.prepare('SELECT * FROM star_orders WHERE id = ?'),
  orderByReference: db.prepare('SELECT * FROM star_orders WHERE reference = ?'),
  orderSetCreated: db.prepare("UPDATE star_orders SET reference = ?, instruction = ? WHERE id = ? AND status = 'pending'"),
  orderSetStatus: db.prepare('UPDATE star_orders SET status = ? WHERE id = ?'),
  orderSetPaid: db.prepare("UPDATE star_orders SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'pending'"),
  orderPending: db.prepare("SELECT * FROM star_orders WHERE status = 'pending' AND reference IS NOT NULL AND created_at < ? ORDER BY id ASC LIMIT ?"),
  orderForUser: db.prepare('SELECT * FROM star_orders WHERE user_id = ? ORDER BY id DESC LIMIT ?'),
  configGet: db.prepare('SELECT value FROM app_config WHERE key = ?'),
  configSet: db.prepare('INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'),
  eventInsert: db.prepare('INSERT INTO star_order_events (order_row, reference, delivery_id, event, status, amount, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(delivery_id) DO NOTHING'),
  getStats: db.prepare('SELECT * FROM user_stats WHERE user_id = ?'),
  initStats: db.prepare('INSERT OR IGNORE INTO user_stats (user_id) VALUES (?)'),
  addXp: db.prepare('UPDATE user_stats SET xp = xp + ? WHERE user_id = ?'),
  bumpMessages: db.prepare('UPDATE user_stats SET messages_sent = messages_sent + 1 WHERE user_id = ?'),
  bumpCalls: db.prepare('UPDATE user_stats SET calls_started = calls_started + 1 WHERE user_id = ?'),
  logCall: db.prepare('INSERT OR IGNORE INTO call_log (call_id, from_id, to_id, started_at, accepted_at, ended_at, seconds, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  callTotals: db.prepare(`SELECT COUNT(*) AS calls, IFNULL(SUM(seconds), 0) AS seconds,
      SUM(CASE WHEN accepted_at IS NOT NULL THEN 1 ELSE 0 END) AS answered
    FROM call_log WHERE from_id = ? OR to_id = ?`),
  bumpActiveDays: db.prepare('UPDATE user_stats SET active_days = active_days + 1 WHERE user_id = ?'),
  setActiveDay: db.prepare('UPDATE user_stats SET last_active_day = ? WHERE user_id = ?'),
  markDay: db.prepare('INSERT OR IGNORE INTO active_days (user_id, day) VALUES (?, ?)'),
  daysOf: db.prepare('SELECT day FROM active_days WHERE user_id = ? ORDER BY day'),
  friendRows: db.prepare("SELECT a_id, b_id, status, requested_by FROM friends WHERE a_id = ? OR b_id = ?"),
  // هل بين الحسابين حاجة حقيقية؟ (محادثة خاصة أو جروب/قناة مشتركين) — ده شرط فتح
  // الملف الكامل، عشان رقم الهوية لوحده ما يبقاش مفتاح لملف أي حد.
  connectedPair: db.prepare(`SELECT 1 AS ok WHERE
      EXISTS (SELECT 1 FROM messages WHERE scope = 'dm'
              AND ((sender_id = ? AND dm_user_id = ?) OR (sender_id = ? AND dm_user_id = ?)))
      OR EXISTS (SELECT 1 FROM members m1 JOIN members m2 ON m1.conversation_id = m2.conversation_id
                 WHERE m1.user_id = ? AND m2.user_id = ?)`),
  friendOne: db.prepare('SELECT a_id, b_id, status, requested_by FROM friends WHERE a_id = ? AND b_id = ?'),
  addFriend: db.prepare("INSERT INTO friends (a_id, b_id, status, requested_by, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(a_id, b_id) DO UPDATE SET status = excluded.status"),
  acceptFriend: db.prepare("UPDATE friends SET status = 'accepted' WHERE a_id = ? AND b_id = ?"),
  dropFriend: db.prepare('DELETE FROM friends WHERE a_id = ? AND b_id = ?'),
  addFollow: db.prepare('INSERT OR IGNORE INTO follows (follower_id, followee_id, created_at) VALUES (?, ?, ?)'),
  dropFollow: db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?'),
  countFollowers: db.prepare('SELECT COUNT(*) AS n FROM follows WHERE followee_id = ?'),
  countFollowing: db.prepare('SELECT COUNT(*) AS n FROM follows WHERE follower_id = ?'),
  isFollowing: db.prepare('SELECT 1 AS ok FROM follows WHERE follower_id = ? AND followee_id = ?'),
  countPosts: db.prepare('SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND deleted = 0'),
  insertPost: db.prepare('INSERT INTO posts (user_id, body, image, created_at) VALUES (?, ?, ?, ?)'),
  postById: db.prepare('SELECT * FROM posts WHERE id = ?'),
  postsByUser: db.prepare('SELECT * FROM posts WHERE user_id = ? AND deleted = 0 ORDER BY id DESC LIMIT ?'),
  feedFor: db.prepare(`SELECT p.* FROM posts p WHERE p.deleted = 0 AND (p.user_id = ? OR p.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?)) ORDER BY p.id DESC LIMIT ?`),
  softDeletePost: db.prepare('UPDATE posts SET deleted = 1 WHERE id = ?'),
  addChannelView: db.prepare('INSERT OR IGNORE INTO channel_views (conversation_id, user_id, created_at) VALUES (?, ?, ?)'),
  channelRatingSummary: db.prepare('SELECT COUNT(*) AS n, AVG(stars) AS avg FROM channel_ratings WHERE conversation_id = ?'),
  channelRatingMine: db.prepare('SELECT stars FROM channel_ratings WHERE conversation_id = ? AND user_id = ?'),
  channelRatingPut: db.prepare(`INSERT INTO channel_ratings (conversation_id, user_id, stars, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id, user_id) DO UPDATE SET stars = excluded.stars, updated_at = excluded.updated_at`),
  channelRatingDel: db.prepare('DELETE FROM channel_ratings WHERE conversation_id = ? AND user_id = ?'),
  // اهتمامات المستخدم من تفاعل حقيقي: قنوات هو مشترك فيها، أو قيّمها 4+، أو كتب فيها.
  interestChannels: db.prepare(`SELECT DISTINCT c.id, c.name, c.description FROM conversations c
      WHERE c.type = 'channel' AND (
        EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id AND m.user_id = ?)
        OR EXISTS (SELECT 1 FROM channel_ratings r WHERE r.conversation_id = c.id AND r.user_id = ? AND r.stars >= 4)
        OR EXISTS (SELECT 1 FROM messages msg WHERE msg.scope = 'channel' AND msg.conversation_id = c.id AND msg.sender_id = ?)
      ) LIMIT 100`),
  // المرشحين: قنوات عامة مش مشترك فيها، بكل أرقامها الحقيقية.
  giftLogAdd: db.prepare('INSERT OR IGNORE INTO gift_log (from_id, to_id, gift_id, price, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
  giftLogSent: db.prepare(`SELECT g.*, g.to_id AS peer_id, u.username, u.display_name, u.avatar, u.arabchat_id
      FROM gift_log g LEFT JOIN users u ON u.id = g.to_id
      WHERE g.from_id = ? ORDER BY g.id DESC LIMIT ?`),
  giftLogReceived: db.prepare(`SELECT g.*, g.from_id AS peer_id, u.username, u.display_name, u.avatar, u.arabchat_id
      FROM gift_log g LEFT JOIN users u ON u.id = g.from_id
      WHERE g.to_id = ? ORDER BY g.id DESC LIMIT ?`),
  giftLogStats: db.prepare(`SELECT
      (SELECT COUNT(*) FROM gift_log WHERE from_id = ?) AS sent_count,
      (SELECT COALESCE(SUM(price), 0) FROM gift_log WHERE from_id = ?) AS sent_stars,
      (SELECT COUNT(*) FROM gift_log WHERE to_id = ?) AS received_count,
      (SELECT COALESCE(SUM(price), 0) FROM gift_log WHERE to_id = ?) AS received_stars`),
  savePost: db.prepare(`INSERT INTO saved_posts (user_id, message_id, conversation_id, created_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(user_id, message_id) DO NOTHING`),
  unsavePost: db.prepare('DELETE FROM saved_posts WHERE user_id = ? AND message_id = ?'),
  savedPosts: db.prepare(`SELECT sp.message_id, sp.conversation_id, sp.created_at AS saved_at,
        msg.body, (msg.image IS NOT NULL) AS has_image, msg.created_at AS post_at,
        c.name AS channel_name, c.avatar AS channel_avatar,
        u.username AS sender_username, u.display_name AS sender_name
      FROM saved_posts sp
      JOIN messages msg ON msg.id = sp.message_id
      JOIN conversations c ON c.id = sp.conversation_id
      JOIN users u ON u.id = msg.sender_id
      WHERE sp.user_id = ?
      ORDER BY sp.created_at DESC LIMIT 100`),
  // الرائج: منشورات القنوات العامة في آخر فترة، بالكلمات والناس اللي كتبوها.
  trendingPosts: db.prepare(`SELECT msg.id, msg.body, msg.sender_id, msg.conversation_id
      FROM messages msg JOIN conversations c ON c.id = msg.conversation_id
      WHERE msg.scope = 'channel' AND c.type = 'channel' AND c.is_public = 1
        AND msg.created_at >= ?
      ORDER BY msg.id DESC LIMIT ?`),
  // مركز الإنجازات (بند 25): كل الأرقام من عدادات حقيقية موجودة أصلاً.
  countMyChannels: db.prepare(`SELECT COUNT(*) AS n FROM members m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.user_id = ? AND c.type = 'channel'`),
  countMyRatings: db.prepare('SELECT COUNT(*) AS n FROM channel_ratings WHERE user_id = ?'),
  countMySaved: db.prepare('SELECT COUNT(*) AS n FROM saved_posts WHERE user_id = ?'),
  savedPostOne: db.prepare('SELECT 1 AS ok FROM saved_posts WHERE user_id = ? AND message_id = ?'),
  suggestionCandidates: db.prepare(`SELECT c.id, c.name, c.avatar, c.description,
        (SELECT COUNT(*) FROM members m WHERE m.conversation_id = c.id) AS member_count,
        (SELECT COUNT(*) FROM messages msg WHERE msg.scope = 'channel' AND msg.conversation_id = c.id) AS post_count,
        (SELECT AVG(stars) FROM channel_ratings r WHERE r.conversation_id = c.id) AS rating_avg,
        (SELECT COUNT(*) FROM channel_ratings r WHERE r.conversation_id = c.id) AS rating_count
      FROM conversations c
      WHERE c.type = 'channel' AND c.is_public = 1
        AND NOT EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id AND m.user_id = ?)
      LIMIT 200`),

  countChannelViews: db.prepare('SELECT COUNT(*) AS n FROM channel_views WHERE conversation_id = ?'),
  // بند 30 (ArabChat Creator): أرقام صاحب القناة — كلها من صفوف موجودة فعلًا.
  channelPostsTotal: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE scope = 'channel' AND conversation_id = ?"),
  channelPostsSince: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE scope = 'channel' AND conversation_id = ? AND created_at >= ?"),
  channelReactionsTotal: db.prepare("SELECT COUNT(*) AS n FROM reactions r JOIN messages m ON m.id = r.message_id WHERE m.scope = 'channel' AND m.conversation_id = ?"),
  channelReactionsSince: db.prepare("SELECT COUNT(*) AS n FROM reactions r JOIN messages m ON m.id = r.message_id WHERE m.scope = 'channel' AND m.conversation_id = ? AND r.created_at >= ?"),
  channelTopPosts: db.prepare("SELECT m.id, m.body, m.created_at, COUNT(r.user_id) AS n FROM messages m LEFT JOIN reactions r ON r.message_id = m.id WHERE m.scope = 'channel' AND m.conversation_id = ? GROUP BY m.id ORDER BY n DESC, m.id DESC LIMIT 5"),
  membersSince: db.prepare('SELECT COUNT(*) AS n FROM members WHERE conversation_id = ? AND created_at >= ?'),
  channelViewersSince: db.prepare('SELECT COUNT(*) AS n FROM channel_views WHERE conversation_id = ? AND created_at >= ?'),
  channelReaders: db.prepare('SELECT COUNT(*) AS n FROM reads WHERE chat_key = ?'),
  // مشاركة الموقع
  locShareByPair: db.prepare('SELECT * FROM location_shares WHERE owner_id = ? AND viewer_id = ?'),
  locShareInsert: db.prepare(`INSERT INTO location_shares (id, owner_id, viewer_id, level, activated_at, expires_at, ended_at, ended_reason)
    VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
    ON CONFLICT(owner_id, viewer_id) DO UPDATE SET level = excluded.level, activated_at = excluded.activated_at,
      expires_at = excluded.expires_at, ended_at = NULL, ended_reason = NULL`),
  locShareEnd: db.prepare('UPDATE location_shares SET ended_at = ?, ended_reason = ? WHERE id = ?'),
  locSharesOut: db.prepare('SELECT * FROM location_shares WHERE owner_id = ?'),
  locSharesIn: db.prepare('SELECT * FROM location_shares WHERE viewer_id = ?'),
  locShareById: db.prepare('SELECT * FROM location_shares WHERE id = ?'),
  locSnapshotUpsert: db.prepare(`INSERT INTO location_snapshots (share_id, lat, lon, accuracy_m, city, district, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(share_id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon, accuracy_m = excluded.accuracy_m,
      city = excluded.city, district = excluded.district, updated_at = excluded.updated_at`),
  locSnapshotGet: db.prepare('SELECT * FROM location_snapshots WHERE share_id = ?'),
  locSnapshotDelete: db.prepare('DELETE FROM location_snapshots WHERE share_id = ?'),
  locRequestByPair: db.prepare('SELECT * FROM location_requests WHERE requester_id = ? AND target_id = ?'),
  locRequestInsert: db.prepare(`INSERT INTO location_requests (id, requester_id, target_id, created_at, seen_at, dismissed_at)
    VALUES (?, ?, ?, ?, NULL, NULL)
    ON CONFLICT(requester_id, target_id) DO UPDATE SET created_at = excluded.created_at, dismissed_at = NULL`),
  locRequestById: db.prepare('SELECT * FROM location_requests WHERE id = ?'),
  locRequestDismiss: db.prepare('UPDATE location_requests SET dismissed_at = ? WHERE id = ?'),
  locRequestsForMe: db.prepare('SELECT * FROM location_requests WHERE target_id = ? AND dismissed_at IS NULL'),
  // البحث الذكي: كل صف هنا المستخدم شايفه أصلًا (عضو أو طرف أو عام).
  searchMessages: db.prepare(`SELECT m.id, m.scope, m.conversation_id, m.dm_user_id, m.sender_id, m.body, m.created_at, m.image, m.audio,
      c.name AS conv_name, c.type AS conv_type
    FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id
    WHERE m.deleted = 0 AND (
      (m.scope IN ('group','channel') AND m.conversation_id IN (SELECT conversation_id FROM members WHERE user_id = ?))
      OR (m.scope = 'dm' AND (m.sender_id = ? OR m.dm_user_id = ?))
      OR (m.scope = 'public')
    )
    AND (norm(m.body) LIKE ? ESCAPE '\\'
      OR norm(IFNULL(m.image,'')) LIKE ? ESCAPE '\\'
      OR norm(IFNULL(m.audio,'')) LIKE ? ESCAPE '\\')
    ORDER BY m.id DESC LIMIT 25`),
  searchMessagesNoAudio: db.prepare(`SELECT m.id, m.scope, m.conversation_id, m.dm_user_id, m.sender_id, m.body, m.created_at, m.image,
      c.name AS conv_name, c.type AS conv_type
    FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id
    WHERE m.deleted = 0 AND (
      (m.scope IN ('group','channel') AND m.conversation_id IN (SELECT conversation_id FROM members WHERE user_id = ?))
      OR (m.scope = 'dm' AND (m.sender_id = ? OR m.dm_user_id = ?))
      OR (m.scope = 'public')
    )
    AND (norm(m.body) LIKE ? ESCAPE '\\'
      OR norm(IFNULL(m.image,'')) LIKE ? ESCAPE '\\')
    ORDER BY m.id DESC LIMIT 25`),
  searchChannels: db.prepare(`SELECT c.id, c.name, c.description,
      (SELECT COUNT(*) FROM members mm WHERE mm.conversation_id = c.id) AS members
    FROM conversations c
    WHERE c.type = 'channel' AND c.is_public = 1
      AND (norm(c.name) LIKE ? ESCAPE '\\' OR norm(IFNULL(c.description,'')) LIKE ? ESCAPE '\\'
           OR norm(c.name) LIKE ? ESCAPE '\\')
    LIMIT 10`),
  idHold: db.prepare('SELECT user_id, until FROM id_holds WHERE username_lower = ?'),
  setIdHold: db.prepare('INSERT INTO id_holds (username_lower, user_id, until) VALUES (?, ?, ?) ON CONFLICT(username_lower) DO UPDATE SET user_id = excluded.user_id, until = excluded.until'),
  dropIdHold: db.prepare('DELETE FROM id_holds WHERE username_lower = ?'),
  setMsgFrom: db.prepare('UPDATE users SET msg_from = ? WHERE id = ?'),
  hasTalked: db.prepare("SELECT 1 AS ok FROM messages WHERE scope = 'dm' AND ((sender_id = ? AND dm_user_id = ?) OR (sender_id = ? AND dm_user_id = ?)) LIMIT 1"),
  messageReactions: db.prepare('SELECT r.emoji, r.user_id, u.username FROM reactions r JOIN users u ON u.id = r.user_id WHERE r.message_id = ?'),
  upsertRead: db.prepare('INSERT INTO reads (chat_key, user_id, last_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(chat_key, user_id) DO UPDATE SET last_id = MAX(last_id, excluded.last_id), updated_at = excluded.updated_at'),
  readsFor: db.prepare('SELECT chat_key, user_id, last_id FROM reads'),
  conversationByUsername: db.prepare('SELECT * FROM conversations WHERE username = ?'),
  conversationByInvite: db.prepare('SELECT * FROM conversations WHERE invite_token = ?'),
  setConversationUsername: db.prepare('UPDATE conversations SET username = ? WHERE id = ?'),
  setConversationInvite: db.prepare('UPDATE conversations SET invite_token = ? WHERE id = ?'),
  blockRow: db.prepare('SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?'),
  addBlock: db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)'),
  removeBlock: db.prepare('DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?'),
  myBlocks: db.prepare('SELECT blocked_id, created_at FROM blocks WHERE blocker_id = ? ORDER BY created_at DESC'),
  setConversationDescription: db.prepare('UPDATE conversations SET description = ? WHERE id = ?'),
  conversationPostCount: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?'),
  setConversationLocked: db.prepare('UPDATE conversations SET locked = ? WHERE id = ?'),
  setConversationOwner: db.prepare('UPDATE conversations SET owner_id = ? WHERE id = ?'),
  deleteConversation: db.prepare('DELETE FROM conversations WHERE id = ?'),
  deleteConversationMembers: db.prepare('DELETE FROM members WHERE conversation_id = ?'),
  deleteConversationMessages: db.prepare('DELETE FROM messages WHERE conversation_id = ?'),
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
app.use(express.json({ limit: '34mb' }));
app.use(express.urlencoded({ extended: false, limit: '64kb' }));
// publishedApkRoute: a published APK (posted to /api/app-apk) must win over the
// copy committed in public/, or an upload would silently change nothing.
// An APK uploaded through /api/app-apk lives on the data volume and always wins
// over the copy committed in public/. Deploys must never overwrite a publish.
function publishedApk(name) {
  const onVolume = path.join(DATA_DIR, name);
  try {
    if (fs.existsSync(onVolume) && fs.statSync(onVolume).size > 1024 * 1024) return onVolume;
  } catch (e) {}
  return null;
}
// /app.apk: آخر نسخة بتكسب. في نسخة قديمة على الفوليوم (نشر إداري قديم) وفي
// نسخة أحدث في public/arabchat-latest.apk — بنقارن وقت التعديل ونخدم الأحدث،
// فالراوت الصريح بيكسب على الملف الساكن وما بيسيبش نسخة قديمة تتخدم. النشر
// الإداري (/api/app-apk) لسه بيكسب لو هو الأحدث.
function newestApk(volumeName, publicName) {
  const volume = publishedApk(volumeName);
  const pub = path.join(__dirname, 'public', publicName);
  const stamp = function (f) {
    try { return fs.statSync(f).mtimeMs; } catch (e) { return -1; }
  };
  const pubOk = (function () {
    try { return fs.statSync(pub).size > 1024 * 1024; } catch (e) { return false; }
  })();
  // لو الاتنين بنفس الوقت، الأحدث المنشور من الريبو (public) هو المرجع.
  if (volume && (!pubOk || stamp(volume) > stamp(pub))) return volume;
  if (pubOk) return pub;
  return volume || null;
}
function sendApk(res, file, downloadName) {
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (downloadName) res.setHeader('Content-Disposition', 'attachment; filename="' + downloadName + '"');
  return res.sendFile(file);
}
app.get('/app.apk', function (req, res) {
  const f = newestApk('app.apk', 'arabchat-latest.apk');
  if (!f) return res.status(404).json({ error: 'مفيش نسخة منشورة' });
  return sendApk(res, f, 'arabchat.apk');
});
// نفس الحاجة لللينك الثابت: صريح، بنفس النوع، ومن غير كاش.
app.get('/arabchat-latest.apk', function (req, res) {
  const f = newestApk('app.apk', 'arabchat-latest.apk');
  if (!f) return res.status(404).json({ error: 'مفيش نسخة منشورة' });
  return sendApk(res, f, 'arabchat-latest.apk');
});
app.get('/arabchat-test.apk', function (req, res, next) {
  const f = publishedApk('arabchat-test.apk');
  if (f) return res.sendFile(f);
  next();
});
// الملفات بتتقدم كتحميل مش كصفحة: أي حاجة مش صورة بتاخد Content-Disposition
// attachment، فالمتصفح بينزّلها بدل ما يفتحها. الصور بتفضل inline عشان تتعرض
// جوه المحادثة (والتطبيق بينزّلها بنفسه على الجهاز).
app.use('/uploads', function (req, res, next) {
  const name = path.basename(decodeURIComponent(req.path));
  const file = path.join(UPLOAD_DIR, name);
  if (name.indexOf('..') !== -1 || !fs.existsSync(file)) return next();
  const image = /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(name);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!image) res.setHeader('Content-Disposition', 'attachment; filename="' + name.replace(/"/g, '') + '"');
  return res.sendFile(file, { maxAge: '7d', immutable: true });
});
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

const seenTouch = new Map();
// One active-day touch per account per day, kept in memory so the guard costs nothing.
const touchedDay = new Map();
function requireUser(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'لازم تسجل الدخول الأول' });
  req.user = user;
  const today = new Date().toISOString().slice(0, 10);
  if (touchedDay.get(user.id) !== today) {
    touchedDay.set(user.id, today);
    touchActiveDay(user.id);
  }
  const nowMs = Date.now();
  const prev = seenTouch.get(user.id) || 0;
  if (nowMs - prev > 60000) {
    seenTouch.set(user.id, nowMs);
    try { q.setUserSeen.run(new Date(nowMs).toISOString(), user.id); } catch (e) {}
  }
  next();
}

function cleanText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

// An ArabChat ID is the account's username, so its rules live in one place:
// what the service keeps for itself, and what is still on hold because its
// owner changed it recently.
const RESERVED_IDS = ['admin', 'administrator', 'support', 'help', 'arabchat', 'arab.chat', 'arab_chat',
  'system', 'official', 'owner', 'me', 'all', 'public', 'settings', 'security', 'root', 'mod', 'moderator',
  'ادارة', 'الدعم', 'دعم', 'المطور', 'مسؤول'];
const ID_HOLD_DAYS = 30;

const DECOR_FRAMES = ['none', 'violet', 'mint', 'sky', 'gold', 'rose'];
const DECOR_COLORS = ['default', 'violet', 'mint', 'sky', 'gold', 'rose'];
const DECOR_BADGES = ['none', 'early', 'verified'];
// Locked until there is a way to earn them. No purchase path exists, by design.
const DECOR_LOCKED = ['gold', 'rose'];

/* إطارات المناسبات (بند 28): إطار لكل موسم، بيتاخد مجانًا وهو شغّال بس، وبيفضل
   مع صاحبه بعد كده للأبد. مفيش نجوم ولا دفع — اللي بيحدد الإتاحة هو التاريخ. */
const OCCASION_FRAMES = [
  { id: 'ramadan', season: 'ramadan', name: 'رمضان', colors: ['#C9A227', '#F5E6A8'] },
  { id: 'eid', season: 'eid-fitr', name: 'العيد', colors: ['#3FA9C9', '#A8E6F2'] },
  { id: 'adha', season: 'eid-adha', name: 'الأضحى', colors: ['#2FA36B', '#9BE7C4'] },
  { id: 'mawlid', season: 'mawlid', name: 'المولد', colors: ['#7A9E5B', '#CDE3B4'] },
  { id: 'newyear', season: 'new-year', name: 'رأس السنة', colors: ['#E0A93B', '#FFE3A3'] },
];
const OCCASION_IDS = OCCASION_FRAMES.map(function (f) { return f.id; });
const ALL_FRAMES = DECOR_FRAMES.concat(OCCASION_IDS);
function occasionFrameById(id) {
  return OCCASION_FRAMES.find(function (f) { return f.id === id; }) || null;
}

function decorationFor(userId) {
  const row = q.getDecoration.get(userId);
  return {
    title: row && row.title ? row.title : '',
    frame: row ? row.frame : 'none',
    nameColor: row ? row.name_color : 'default',
    badge: row ? row.badge : 'none'
  };
}

/* ---------------- النقاط والمستويات ----------------
   القاعدة بسيطة ومكتوبة هنا في مكان واحد:
   +1 لكل رسالة تتبعت، +5 لكل مكالمة تبدأ، +20 لأول نشاط في اليوم.
   المستوى = floor(sqrt(xp / 50)) + 1، والشريط بيقيس المسافة للمستوى اللي بعده.
   كل الحساب على السيرفر من عدادات هو شايفها، فالعميل ما يقدرش يكتب لنفسه رقم. */
const XP_MESSAGE = 1;
const XP_CALL = 5;
const XP_DAY = 20;

function levelForXp(xp) {
  return Math.floor(Math.sqrt(Math.max(0, xp) / 50)) + 1;
}
function xpForLevel(level) {
  const n = Math.max(1, level) - 1;
  return 50 * n * n;
}
function statsRow(userId) {
  try {
    const row = q.getStats.get(userId);
    if (row) return row;
    q.initStats.run(userId);
    return q.getStats.get(userId) || { user_id: userId, messages_sent: 0, calls_started: 0, active_days: 0, last_active_day: null, xp: 0 };
  } catch (e) {
    return { user_id: userId, messages_sent: 0, calls_started: 0, active_days: 0, last_active_day: null, xp: 0 };
  }
}
/* ---------------- النجوم ----------------
   القاعدة: ٥ نجوم كل ما المستوى يطلع، ونجمة كل يوم نشاط (مرة في اليوم).
   التحويل والهدايا بيتخصموا من الرصيد اللي على السيرفر، ومافيش رصيد بالسالب،
   وكل حركة بتتكتب في دفتر بالطرف التاني والسبب. الشراء بالفلوس مش مبني خالص. */
const STARS_PER_LEVEL = 5;
const STARS_PER_DAY = 1;

const GIFT_CATALOGUE = [
  { id: 'rose', name: 'وردة', emoji: '🌹', price: 5 },
  { id: 'heart', name: 'قلب', emoji: '💜', price: 10 },
  { id: 'crown', name: 'تاج', emoji: '👑', price: 25 },
  { id: 'rocket', name: 'صاروخ', emoji: '🚀', price: 50 },
  { id: 'diamond', name: 'ألماسة', emoji: '💎', price: 100 },
];

// الهدايا اللي اتبعتت قبل ما السجل يتعمل بتتقرأ من رسايلها نفسها مرة واحدة عند
// التشغيل. UNIQUE(message_id) بيخلي التكرار مستحيل، فأي تشغيل تاني مش بيضيف حاجة.
(function backfillGiftLog() {
  try {
    const rows = db.prepare("SELECT id, sender_id, dm_user_id, body, created_at FROM messages WHERE scope = 'dm' AND dm_user_id IS NOT NULL AND body LIKE '%— هدية (%'").all();
    const ins = db.prepare('INSERT OR IGNORE INTO gift_log (from_id, to_id, gift_id, price, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    let added = 0;
    rows.forEach(function (r) {
      const g = GIFT_CATALOGUE.find(function (x) { return String(r.body).indexOf(x.emoji + ' ' + x.name + ' — هدية (') === 0; });
      if (!g) return;
      ins.run(r.sender_id, r.dm_user_id, g.id, g.price, r.id, r.created_at);
      added++;
    });
    if (added) console.log('gift log backfill: ' + added + ' gift(s)');
  } catch (e) { console.error('gift log backfill failed', e.message); }
})();

function starBalance(userId) {
  const row = q.getStars.get(userId);
  return row ? row.balance : 0;
}

// One movement, one ledger row, inside one transaction. Returns the new balance
// or null when the account cannot cover it.
const moveStars = db.transaction(function (userId, delta, reason, peerId, note) {
  const current = starBalance(userId);
  const next = current + delta;
  if (next < 0) return null;
  q.setStars.run(userId, next);
  q.addLedger.run(userId, delta, reason, peerId || null, note || null, new Date().toISOString());
  return next;
});

function grantStars(userId, delta, reason, peerId, note) {
  if (!delta) return starBalance(userId);
  const next = moveStars(userId, delta, reason, peerId, note);
  return next == null ? starBalance(userId) : next;
}

function addXp(userId, amount) {
  try {
    const before = levelForXp(statsRow(userId).xp || 0);
    q.addXp.run(amount, userId);
    const after = levelForXp(statsRow(userId).xp || 0);
    if (after > before) {
      grantStars(userId, STARS_PER_LEVEL * (after - before), 'level_up', null, 'level ' + after);
      addUserEvent(userId, 'level_up', String(after));
    }
  } catch (e) {}
}
// One touch per user per day: the first request of the day counts as active.
function touchActiveDay(userId) {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const row = statsRow(userId);
    if (row.last_active_day === day) return;
    q.setActiveDay.run(day, userId);
    q.bumpActiveDays.run(userId);
    try { q.markDay.run(userId, day); } catch (e) {}
    addUserEvent(userId, 'first_day', '1');
    addXp(userId, XP_DAY);
    grantStars(userId, STARS_PER_DAY, 'active_day', null, day);
  } catch (e) {}
}
// أطول ستريك: أطول سلسلة أيام متتالية موجودة فعلاً في active_days.
function longestStreakOf(userId) {
  let days = [];
  try {
    days = q.daysOf.all(userId).map(function (r) { return String(r.day); });
  } catch (e) {
    days = [];
  }
  let best = 0;
  let run = 0;
  let prev = null;
  for (const day of days) {
    if (prev != null) {
      const gap = Math.round((Date.parse(day + 'T00:00:00Z') - Date.parse(prev + 'T00:00:00Z')) / 86400000);
      run = gap === 1 ? run + 1 : 1;
    } else {
      run = 1;
    }
    if (run > best) best = run;
    prev = day;
  }
  return best;
}
function statsView(userId) {
  const row = statsRow(userId);
  const xp = row.xp || 0;
  const level = levelForXp(xp);
  const base = xpForLevel(level);
  const next = xpForLevel(level + 1);
  let since = null;
  try {
    const u = q.userById.get(userId);
    since = u && u.created_at ? String(u.created_at) : null;
  } catch (e) {}
  let callTotals = { calls: 0, seconds: 0, answered: 0 };
  try {
    const t = q.callTotals.get(userId, userId);
    callTotals = { calls: t.calls || 0, seconds: t.seconds || 0, answered: t.answered || 0 };
  } catch (e) {}
  return {
    xp: xp,
    level: level,
    levelXp: xp - base,
    nextXp: next - base,
    messagesSent: row.messages_sent || 0,
    callsStarted: row.calls_started || 0,
    calls: callTotals.calls,
    callSeconds: callTotals.seconds,
    callsAnswered: callTotals.answered,
    activeDays: row.active_days || 0,
    longestStreak: longestStreakOf(userId),
    since: since,
  };
}
function withStats(user) {
  if (!user) return user;
  return Object.assign({}, user, { stats: statsView(user.id) });
}

// أحداث الحساب: بتتكتب مرة واحدة لكل نوع، وهي مادة الملف الزمني.
function addUserEvent(userId, kind, value) {
  try { q.eventAdd.run(userId, kind, value == null ? null : String(value), new Date().toISOString()); } catch (e) {}
}

// رابط الحساب: نفس المسار اللي السيرفر بيخدمه فعلاً (مش نطاق مش مملوك).
function publicProfileLink(handle) {
  const host = (process.env.PUBLIC_BASE_URL || 'https://arab-chat.song-dev.my.id').replace(/\/$/, '');
  return host + '/u/' + encodeURIComponent(String(handle || ''));
}

// اللي بيطلع لأي حد تاني: حقول عامة بس. صف المستخدم كامل فيه الهاش والإيميل
// وأشياء مالهاش لازمة بره السيرفر، فمابنمررهوش زي ما هو.
function publicUser(row) {
  if (!row) return null;
  return withDecor({
    id: row.id,
    username: row.username,
    display_name: row.display_name,
    arabchat_id: row.arabchat_id,
    mood: row.mood,
    welcome: row.welcome,
    avatar: row.avatar || null,
    verified: !!row.verified,
    verified_until: row.verified_until || null,
    last_seen: row.last_seen || null,
    created_at: row.created_at || null,
  });
}

function withDecor(user) {
  if (!user) return user;
  return Object.assign({}, user, {
    decoration: decorationFor(user.id),
    // الشعار بيتحسب من تاريخ الانتهاء: بينتهي لوحده، والعميل ما بيحددهوش.
    verified: !!(user.verified || (user.verified_until && Date.parse(user.verified_until) > Date.now())),
    verified_until: user.verified_until || null,
    // Falls back to the username, so an older row can never render nameless.
    display_name: (user.display_name && String(user.display_name).trim()) || user.username,
    // رقم عرب شات: هوية ثابتة، مش بتتغير لو المعرّف اتغير.
    arabchat_id: user.arabchat_id || null,
    mood: user.mood || null,
    tzOffset: user.tz_offset == null ? null : Number(user.tz_offset),
    welcome: user.welcome || null,
    // رابط الحساب بيتحسب من المعرّف الحالي، فتغيير المعرّف بيغيّر الرابط.
    link: publicProfileLink(user.username),
  });
}

function idError(username, userId) {
  const lower = String(username || '').toLowerCase();
  if (RESERVED_IDS.indexOf(lower) !== -1) return 'المعرف ده محجوز للتطبيق — اختار غيره';
  const hold = q.idHold.get(lower);
  if (hold && hold.user_id !== userId) {
    const until = new Date(hold.until);
    if (until.getTime() > Date.now()) {
      return 'المعرف ده متوقف لحد ' + until.toISOString().slice(0, 10) + ' — صاحبه غيّره قريب';
    }
  }
  return null;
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

function replyView(id) {
  const parent = q.messageById.get(Number(id));
  if (!parent) return null;
  const parentSender = q.userById.get(parent.sender_id);
  return {
    id: parent.id,
    body: parent.deleted ? '' : parent.body,
    image: parent.deleted ? null : (parent.image || null),
    audio: parent.deleted ? null : (parent.audio || null),
    from: parentSender ? parentSender.username : '؟',
    deleted: !!parent.deleted
  };
}

function serializeMessage(row) {
  const sender = q.userById.get(row.sender_id);
  const whisperGone = !!row.whisper && !!row.whisper_seen_at;
  return {
    id: row.id,
    scope: row.scope,
    conversationId: row.conversation_id,
    dmUserId: row.dm_user_id,
    body: whisperGone ? '' : row.body,
    image: row.image || null,
    thumb: row.thumb || null,
    created_at: row.created_at,
    from: sender ? withDecor({ id: sender.id, username: sender.username, display_name: sender.display_name || sender.username, avatar: sender.avatar || null, verified: !!sender.verified, verified_until: sender.verified_until || null, last_seen: sender.last_seen || null }) : { id: row.sender_id, username: '؟' },
    audio: row.audio || null,
    // همسة: بتختفي بعد أول قراءة، فالنص بيرجع فاضي بعد كده.
    whisper: !!row.whisper,
    whisperRead: !!row.whisper_seen_at,
    quick: !!row.quick,
    deliveredAt: row.delivered_at || null,
    readAt: row.read_at || null,
    deleted: !!row.deleted,
    replyTo: row.reply_to ? replyView(row.reply_to) : null,
    reactions: q.messageReactions.all(row.id).map(function (r) {
      return { emoji: r.emoji, userId: r.user_id, username: r.username };
    })
  };
}

/* ---------------- الحسابات ---------------- */
app.post('/api/register', (req, res) => {
  const username = cleanText(req.body && req.body.username, 24);
  const displayName = cleanText(req.body && req.body.display_name, 40);
  const password = req.body && req.body.password;
  const error = validateCredentials(username, password);
  if (error) return res.status(400).json({ error });
  const lower = username.toLowerCase();
  const reserved = idError(username, 0);
  if (reserved) return res.status(409).json({ error: reserved });
  if (q.userByName.get(lower)) return res.status(409).json({ error: 'الاسم ده محجوز، جرب اسم تاني' });
  let info;
  try {
    info = q.insertUser.run(username, lower, hashPassword(password), new Date().toISOString(), displayName || username);
  } catch (e) {
    return res.status(409).json({ error: 'الاسم ده محجوز، جرب اسم تاني' });
  }
  const id = Number(info.lastInsertRowid);
  q.setArabchatId.run(String(100000000 + id), id);
  addUserEvent(id, 'joined', '1');
  res.setHeader('Set-Cookie', cookieForSession(makeSession(id), isSecure(req)));
  res.json({ user: { id: id, username: username, display_name: displayName || username } });
});

app.post('/api/login', (req, res) => {
  const username = cleanText(req.body && req.body.username, 24);
  const password = req.body && req.body.password;
  if (!username || typeof password !== 'string' || !password) return res.status(400).json({ error: 'اكتب اسم المستخدم وكلمة السر' });
  const user = q.userByName.get(username.toLowerCase());
  if (!user || !verifyPassword(password, user.password_hash)) return res.status(401).json({ error: 'اسم المستخدم أو كلمة السر غلط' });
  res.setHeader('Set-Cookie', cookieForSession(makeSession(user.id), isSecure(req)));
  res.json({ user: { id: user.id, username: user.username, avatar: user.avatar || null, verified: !!user.verified } });
});

/* ---------------- الحظر: نقاط النهاية ---------------- */
app.post('/api/users/:id/block', requireUser, (req, res) => {
  const target = q.userById.get(Number(req.params.id));
  if (!target) return res.status(404).json({ error: 'المستخدم مش موجود' });
  if (target.id === req.user.id) return res.status(400).json({ error: 'مش ممكن تحظر نفسك' });
  q.addBlock.run(req.user.id, target.id, new Date().toISOString());
  // الحظر أقوى من أي مشاركة: بنقفل الاتجاهين في نفس اللحظة وبنمسح اللقطتين.
  try {
    const now = new Date().toISOString();
    [q.locShareByPair.get(req.user.id, target.id), q.locShareByPair.get(target.id, req.user.id)].forEach(function (row) {
      if (!row || row.ended_at) return;
      q.locShareEnd.run(now, 'blocked', row.id);
      q.locSnapshotDelete.run(row.id);
    });
    locEmit(req.user.id, target.id, 'location:ended', { ownerId: req.user.id, viewerId: target.id, reason: 'blocked' });
  } catch (e) {}
  // The existing chat is kept, but neither side can write into it while the block
  // stands; unblocking reopens writing and restores nothing that was removed.
  res.json({ blocked: true, userId: target.id });
});

app.delete('/api/users/:id/block', requireUser, (req, res) => {
  q.removeBlock.run(req.user.id, Number(req.params.id));
  res.json({ blocked: false, userId: Number(req.params.id) });
});

app.get('/api/blocks', requireUser, (req, res) => {
  const rows = q.myBlocks.all(req.user.id).map(function (r) {
    const u = q.userById.get(r.blocked_id);
    return u ? { id: u.id, username: u.username, avatar: u.avatar || null, since: r.created_at } : null;
  }).filter(Boolean);
  res.json({ blocks: rows });
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

// A plain answer to "is the server up", for a browser or a check that has no
// account. It says nothing about anyone.
app.get('/api/health', (req, res) => {
  // Deliberately says nothing about anyone: just that the app is answering.
  // seed: ماذا فعلت تعبئة المالك عند الإقلاع (اسم الملف وخطوة بس، مفيش أي
  // بيانات حساب) — عشان نقدر نتأكد من بره من غير لوج.
  let seed = null;
  try { seed = JSON.parse(configGet('seed_report') || 'null'); } catch (e) { seed = null; }
  // حالة بوت الصوت: بوليان بس — مفيش كود ولا أرقام. مؤقت لحد ما الربط يخلص.
  let bot = null;
  try {
    const dir = path.join(DATA_DIR, 'songbot');
    const session = path.join(dir, 'session');
    let pairingFile = '';
    try { pairingFile = fs.readFileSync(path.join(session, 'pairing.txt'), 'utf8').trim(); } catch (_) {}
    let logErrors = 0;
    let errorsSinceBoot = 0;
    let logLines = 0;
    let botUp = false;
    let lastErrors = [];
    try {
      const text = fs.readFileSync(path.join(dir, 'bot.log'), 'utf8');
      const lines = text.split('\n').filter(function (l) { return l.trim().length > 0; });
      logLines = lines.length;
      const ERR_RE = /error|Error|خطأ|Cannot find|does not provide/;
      logErrors = lines.filter(function (l) { return ERR_RE.test(l); }).length;
      // اللوج تراكمي على الفوليوم (بيتقصّر عند 200KB بس)، فعدّاد الأخطاء الكلي
      // مش بيقول حاجة عن التشغيل الحالي. ده عدّاد من آخر «تشغيل البوت» بس.
      try {
        const idx = text.lastIndexOf('تشغيل البوت');
        const since = idx === -1 ? text : text.slice(idx);
        errorsSinceBoot = since.split('\n').filter(function (l) { return l.trim().length > 0 && ERR_RE.test(l); }).length;
      } catch (_) { errorsSinceBoot = 0; }
      // البوت "شغّال" لو آخر "تشغيل البوت" بعد آخر "البوت وقف". قبل كده كنا
      // بنبص على آخر 40 سطر بس، وده كان بيقول false غلط لما اللوج يكبر من
      // نشاط البوت العادي.
      const lastStart = text.lastIndexOf('تشغيل البوت');
      const lastStop = text.lastIndexOf('البوت وقف');
      botUp = lastStart !== -1 && lastStart > lastStop;
      // آخر سطور الخطأ (مؤقت للتشخيص): أرقام الهواتف بتتشال قبل العرض.
      lastErrors = lines
        .filter(function (l) { return /error|Error|خطأ|Cannot find|does not provide|Error:|failed/.test(l); })
        .slice(-3)
        .map(function (l) { return l.replace(/[0-9]{6,}/g, '######').slice(0, 300); });
    } catch (_) {}
    bot = {
      configured: fs.existsSync(path.join(dir, 'env.json')) || !!process.env.PAIR_PHONE
        || fs.existsSync(path.join(__dirname, 'songbot', 'env.json')),
      sessionFiles: fs.existsSync(session) ? fs.readdirSync(session).length : 0,
      pairingPending: pairingFile.length > 0 && pairingFile.indexOf('PAIRED') !== 0,
      paired: pairingFile.indexOf('PAIRED') === 0,
      replies: String(process.env.BOT_LIVE ?? '1') !== '0',
      cookies: (function () {
        try { return fs.statSync(path.join(dir, 'cookies.txt')).size > 0 } catch (_) { return false }
      })(),
      // بصمة بناء كود البوت (سطر واحد): من الصورة ومن الفوليوم لو موجودة.
      // بوليان مش كفاية هنا — عايزين نعرف أي بناء شغّال فعلاً من بره من غير لوج.
      build: (function () {
        try { return fs.readFileSync(path.join(__dirname, 'songbot', 'BUILD'), 'utf8').trim().slice(0, 200) } catch (_) { return '' }
      })(),
      volumeBuild: (function () {
        try { return fs.readFileSync(path.join(dir, 'BUILD'), 'utf8').trim().slice(0, 200) } catch (_) { return '' }
      })(),
      running: botUp,
      logLines: logLines,
      logErrors: logErrors,
      errorsSinceBoot: errorsSinceBoot,
      lastErrors: lastErrors
    };
  } catch (_) {
    bot = null;
  }
  res.json({
    ok: true,
    time: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    seed: seed,
    songbot: bot
  });
});

// ---------------- دليل ArabChat (بند 19) ----------------
// قواعد الخصوصية اللي البريف طلبها بالحرف، وكلها هنا في مكان واحد:
// 1) القنوات العامة بس، ومفيش مجموعات في الدليل خالص (المجموعة بتتجاب بدعوة).
// 2) البروفايل ما يظهرش غير لو صاحبه فعّل الظهور بنفسه (opt-in، مقفول افتراضيًا).
// 3) مفيش بحث جزئي بالأسماء بيرجّع قايمة مستخدمين: المطابقة بالظبط على المعرف أو رقم عرب شات.
// 4) المحظور بين الطرفين ما بيظهرش، وآخر ظهور ما بيتبعتش في الدليل أصلاً.
function directoryPersonView(row, viewerId) {
  const u = publicUser(row);
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    display_name: u.display_name,
    arabchat_id: u.arabchat_id || null,
    avatar: u.avatar || null,
    mood: u.mood || null,
    welcome: u.welcome || null,
    verified: u.verified,
    verified_until: u.verified_until || null,
    decoration: u.decoration,
    // دليل مش حضور: مفيش last_seen ولا online هنا.
    online: false,
    last_seen: null
  };
}

function directoryChannelView(row, viewerId) {
  let joined = false;
  try { joined = !!q.memberRow.get(row.id, viewerId); } catch (e) { joined = false; }
  return {
    id: row.id,
    type: 'channel',
    name: row.name,
    avatar: row.avatar || null,
    description: row.description || null,
    owner_id: row.owner_id,
    member_count: row.member_count || 0,
    joined: joined,
    official: !!q.channelOfficial.get(row.id)
  };
}

app.get('/api/directory', requireUser, (req, res) => {
  const type = String((req.query || {}).type || 'channels');
  const raw = cleanText((req.query || {}).q, 40);
  const optin = !!((q.userDirectoryOptin.get(req.user.id) || {}).directory_optin);
  if (type === 'people') {
    let rows = [];
    if (raw) {
      // مطابقة بالظبط: المعرف أو رقم عرب شات، مش بحث جزئي.
      const needle = raw.replace(/^@/, '').toLowerCase();
      const digits = /^\d+$/.test(raw) ? raw : '\u0000';
      rows = q.directoryPeopleExact.all(req.user.id, needle, digits);
    } else {
      rows = q.directoryPeople.all(req.user.id, 50);
    }
    const people = rows
      .filter(function (r) { return !eitherBlocked(req.user.id, r.id); })
      .map(function (r) { return directoryPersonView(r, req.user.id); })
      .filter(Boolean);
    return res.json({ type: 'people', q: raw, optin: optin, people: people, exact: !!raw });
  }
  // القنوات: الاسم ممكن يتدوّر عليه جزئيًا، لأن ده قناة مش مستخدم.
  const like = '%' + raw.toLowerCase().replace(/[\\%_]/g, function (m) { return '\\' + m; }) + '%';
  const rows = q.directoryChannels.all(raw, like, 50);
  res.json({
    type: 'channels',
    q: raw,
    optin: optin,
    channels: rows.map(function (r) { return directoryChannelView(r, req.user.id); })
  });
});

// ---------------- المنشورات المحفوظة (بند 23) ----------------
// الحفظ لمنشورات القنوات اللي يقدر يشوفها: قناة عامة أو هو مشترك فيها. القايمة بتاعته هو بس.
function savablePost(messageId, userId) {
  const msg = q.messageById.get(Number(messageId));
  if (!msg || msg.scope !== 'channel' || !msg.conversation_id) return null;
  const conv = q.conversationById.get(msg.conversation_id);
  if (!conv || conv.type !== 'channel') return null;
  const member = !!q.memberRow.get(conv.id, userId);
  if (!member && !conv.is_public) return null;
  return { msg: msg, conv: conv };
}

app.post('/api/posts/:id/save', requireUser, (req, res) => {
  const hit = savablePost(req.params.id, req.user.id);
  if (!hit) return res.status(404).json({ error: 'المنشور مش موجود' });
  q.savePost.run(req.user.id, hit.msg.id, hit.conv.id, new Date().toISOString());
  res.json({ ok: true, saved: true, messageId: hit.msg.id });
});

app.delete('/api/posts/:id/save', requireUser, (req, res) => {
  q.unsavePost.run(req.user.id, Number(req.params.id));
  res.json({ ok: true, saved: false, messageId: Number(req.params.id) });
});

app.get('/api/saved', requireUser, (req, res) => {
  const rows = q.savedPosts.all(req.user.id).map(function (r) {
    return {
      messageId: r.message_id,
      conversationId: r.conversation_id,
      channelName: r.channel_name,
      channelAvatar: r.channel_avatar || null,
      body: r.body,
      hasImage: !!r.has_image,
      postAt: r.post_at,
      savedAt: r.saved_at,
      senderName: r.sender_name || r.sender_username
    };
  });
  res.json({ saved: rows });
});

// ---------------- قنوات مقترحة (بند 22) ----------------
// الاقتراح من تفاعل حقيقي بس: القنوات اللي هو مشترك فيها أو قيّمها 4+ أو كتب فيها بتحدد
// الكلمات اللي بيهتم بيها، وبعدها بنرشّح قنوات عامة مشتركش فيها بتشارك نفس الكلمات.
// كل رقم في الاقتراح حقيقي (أعضاء، منشورات، متوسط تقييم) — مفيش أرقام مزينة.
const SUGGEST_STOP = ['قناة', 'القناة', 'قنوات', 'جروب', 'مجموعة', 'المجموعة', 'channel', 'group', 'the', 'and', 'for', 'with', 'from', 'this'];

function interestTokens(text) {
  const parts = String(text || '').toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const out = [];
  parts.forEach(function (t) {
    if (t.length >= 3 && SUGGEST_STOP.indexOf(t) === -1 && out.indexOf(t) === -1) out.push(t);
  });
  return out;
}

// ---------------- مركز الإنجازات (بند 25) ----------------
// صفحة واحدة بتجمع اللي الحساب عمله فعلاً: المستوى، الشارات، والإنجازات بمدى تقدّمها.
// مفيش إنجاز بيتفتح بكلام — كل واحد مربوط بعدّاد حقيقي على السيرفر.
const ACHIEVEMENTS = [
  { id: 'messages', title: 'بداية الكلام', titleEn: 'First words', metric: 'messagesSent', tiers: [1, 10, 100, 1000] },
  { id: 'calls', title: 'صوتك مسموع', titleEn: 'On the line', metric: 'callsStarted', tiers: [1, 10, 50] },
  { id: 'days', title: 'حاضر كل يوم', titleEn: 'Shows up', metric: 'activeDays', tiers: [7, 30, 100] },
  { id: 'streak', title: 'مش بتبطّل', titleEn: 'Streak', metric: 'longestStreak', tiers: [3, 7, 30] },
  { id: 'friends', title: 'صحاب', titleEn: 'Friends', metric: 'friends', tiers: [1, 5, 20] },
  { id: 'channels', title: 'متابع قنوات', titleEn: 'Channel follower', metric: 'channels', tiers: [1, 5, 20] },
  { id: 'ratings', title: 'رأيك بيفرق', titleEn: 'Your vote counts', metric: 'ratings', tiers: [1, 5, 20] },
  { id: 'saved', title: 'بتحفظ اللي يعجبك', titleEn: 'Collector', metric: 'saved', tiers: [1, 10, 50] }
];

/* ---------------- المظهر الموسمي (بند 27) ----------------
   موسوم واحد بس في المرة: الشكل بيتغير لوحده في المناسبات والأعياد. التاريخ
   الهجري بيتحسب بتقويم أم القرى من Intl (مفيش مكتبة زيادة)، والمناسبات
   الميلادية بتواريخ ثابتة. صاحب التطبيق يقدر يثبّت موسوم للتجربة من
   /api/admin/seasonal، والرد نفسه مش فيه أي بيانات مستخدم.
*/
const SEASONS = [
  { id: 'eid-adha', name: 'عيد الأضحى', message: 'عيد أضحى مبارك', accent: '#2FA36B' },
  { id: 'eid-fitr', name: 'عيد الفطر', message: 'عيد فطر مبارك', accent: '#3FA9C9' },
  { id: 'ramadan', name: 'رمضان', message: 'رمضان كريم', accent: '#C9A227' },
  { id: 'mawlid', name: 'المولد النبوي', message: 'كل سنة وأنت طيب', accent: '#7A9E5B' },
  { id: 'new-year', name: 'رأس السنة', message: 'كل سنة وأنت طيب', accent: '#E0A93B' },
  { id: 'mothers-day', name: 'عيد الأم', message: 'كل سنة وست الحبايب طيبة', accent: '#D9537A' },
];
function seasonById(id) {
  return SEASONS.find(function (s) { return s.id === id; }) || null;
}
// التقويم الهجري (أم القرى) لتحديد رمضان والعيدين والمولد.
function hijriParts(date) {
  try {
    const f = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', {
      timeZone: 'Africa/Cairo', day: 'numeric', month: 'numeric', year: 'numeric',
    });
    const out = {};
    f.formatToParts(date).forEach(function (p) { if (p.type !== 'literal') out[p.type] = Number(p.value); });
    return out.month ? out : null;
  } catch (e) { return null; }
}
// يوم القاهرة: بنفصل الأيام بتوقيت مصر مهما كان توقيت السيرفر.
function cairoDay(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date); // YYYY-MM-DD
}
function seasonFor(date) {
  const day = cairoDay(date);
  const md = day.slice(5);              // MM-DD
  const h = hijriParts(date);
  if (h) {
    if (h.month === 12 && h.day >= 10 && h.day <= 13) return seasonById('eid-adha');
    if (h.month === 10 && h.day >= 1 && h.day <= 3) return seasonById('eid-fitr');
    if (h.month === 9) return seasonById('ramadan');
    if (h.month === 3 && h.day === 12) return seasonById('mawlid');
  }
  if (md === '12-28' || md === '12-29' || md === '12-30' || md === '12-31' || md === '01-01' || md === '01-02') {
    return seasonById('new-year');
  }
  if (md === '03-18' || md === '03-19' || md === '03-20' || md === '03-21') return seasonById('mothers-day');
  return null;
}
// آخر يوم في الموسم الحالي: بنمشي لقدام لحد ما الموسوم يتغير (سقف ٤٠ يوم).
function seasonEnd(date, season) {
  for (let i = 1; i <= 40; i++) {
    const d = new Date(date.getTime() + i * 86400000);
    const s = seasonFor(d);
    if (!s || s.id !== season.id) return cairoDay(new Date(date.getTime() + (i - 1) * 86400000));
  }
  return null;
}
function seasonalView(now) {
  const override = configGet('seasonal_override');
  if (override === 'off') return { active: false, override: true };
  const forced = override ? seasonById(override) : null;
  if (forced) {
    return {
      active: true,
      id: forced.id,
      name: forced.name,
      message: forced.message,
      accent: forced.accent,
      until: null,
      forced: true,
    };
  }
  const s = seasonFor(now);
  if (!s) return { active: false };
  return {
    active: true,
    id: s.id,
    name: s.name,
    message: s.message,
    accent: s.accent,
    until: seasonEnd(now, s),
  };
}
// عام عن قصد: مجرد تحية، ومفيش أي بيانات مستخدم في الرد.
app.get('/api/seasonal', (req, res) => {
  const raw = String((req.query && req.query.date) || '');
  let now = new Date();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const d = new Date(raw + 'T12:00:00+02:00');
    if (!isNaN(d.getTime())) now = d;
  }
  res.json(seasonalView(now));
});

// تثبيت موسوم للتجربة أو إطفاؤه: نفس حماية تعبئة النجوم.
app.post('/api/admin/seasonal', optionalUser, (req, res) => {
  const token = process.env.APK_TOKEN || '';
  const byToken = !!token && String(req.headers['x-apk-token'] || '') === token;
  if (!byToken && !(req.user && isOwnerAccount(req.user))) return res.status(403).json({ error: 'forbidden' });
  const id = String((req.body && req.body.id) || '').trim();
  if (id && id !== 'off' && !seasonById(id)) return res.status(404).json({ error: 'no such season' });
  configSet('seasonal_override', id);
  res.json({ ok: true, override: id || null, seasonal: seasonalView(new Date()) });
});

app.get('/api/achievements', requireUser, (req, res) => {
  const stats = statsView(req.user.id);
  const social = socialCounts(req.user.id);
  const values = {
    messagesSent: stats.messagesSent,
    callsStarted: stats.callsStarted,
    activeDays: stats.activeDays,
    longestStreak: stats.longestStreak,
    friends: social.friends,
    channels: q.countMyChannels.get(req.user.id).n,
    ratings: q.countMyRatings.get(req.user.id).n,
    saved: q.countMySaved.get(req.user.id).n
  };
  const list = ACHIEVEMENTS.map(function (a) {
    const value = Number(values[a.metric]) || 0;
    const tiers = a.tiers.map(function (target) {
      return { target: target, earned: value >= target };
    });
    const earnedTiers = tiers.filter(function (t) { return t.earned; }).length;
    const next = a.tiers.find(function (t) { return value < t; });
    return {
      id: a.id,
      title: a.title,
      titleEn: a.titleEn,
      value: value,
      earned: earnedTiers,
      total: a.tiers.length,
      tiers: tiers,
      nextTarget: next == null ? null : next,
      progress: next == null ? 1 : Math.max(0, Math.min(1, value / next))
    };
  });
  const me = withDecor(req.user);
  res.json({
    stats: stats,
    decoration: me.decoration,
    achievements: list,
    earnedCount: list.filter(function (a) { return a.earned > 0; }).length,
    totalCount: list.length
  });
});

// ---------------- المواضيع الرائجة (بند 24) ----------------
// الرائج من تفاعل حقيقي بس: كلمات بتتكرر في منشورات القنوات العامة خلال آخر 7 أيام،
// وبنرتّب بعدد **الناس** اللي كتبوها مش بعدد الرسايل — عشان حساب واحد مش يزوّق الترند.
const TRENDING_DAYS = 7;
const TRENDING_STOP = SUGGEST_STOP.concat(['انا', 'انت', 'هو', 'هي', 'احنا', 'على', 'علي', 'الى', 'الي', 'من', 'في', 'عن', 'مع', 'كان', 'كانت', 'هذا', 'هذه', 'ذلك', 'التي', 'الذي', 'what', 'that', 'you', 'your', 'are', 'was', 'were', 'have', 'has', 'not', 'but', 'all', 'can', 'out', 'one', 'how', 'why', 'who', 'when', 'where']);

function trendingTokens(text) {
  const parts = String(text || '').toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const out = [];
  parts.forEach(function (t) {
    if (t.length >= 3 && TRENDING_STOP.indexOf(t) === -1 && out.indexOf(t) === -1) out.push(t);
  });
  return out;
}

app.get('/api/trending', requireUser, (req, res) => {
  const since = new Date(Date.now() - TRENDING_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const rows = q.trendingPosts.all(since, 800);
  const topics = new Map();
  rows.forEach(function (m) {
    trendingTokens(m.body).forEach(function (t) {
      const cur = topics.get(t) || { topic: t, posts: 0, authors: new Set(), channels: new Set() };
      cur.posts += 1;
      cur.authors.add(m.sender_id);
      cur.channels.add(m.conversation_id);
      topics.set(t, cur);
    });
  });
  const list = [];
  topics.forEach(function (v) {
    // موضوع محتاج صوتين مختلفين على الأقل — كلمة كتبها واحد مش «ترند».
    if (v.authors.size < 2) return;
    list.push({ topic: v.topic, posts: v.posts, authors: v.authors.size, channels: v.channels.size });
  });
  list.sort(function (a, b) {
    return b.authors - a.authors || b.posts - a.posts || a.topic.localeCompare(b.topic);
  });
  res.json({ windowDays: TRENDING_DAYS, topics: list.slice(0, 12) });
});

app.get('/api/channels/suggested', requireUser, (req, res) => {
  const mine = q.interestChannels.all(req.user.id, req.user.id, req.user.id);
  const weights = new Map();
  mine.forEach(function (c) {
    interestTokens((c.name || '') + ' ' + (c.description || '')).forEach(function (t) {
      weights.set(t, (weights.get(t) || 0) + 1);
    });
  });
  const candidates = q.suggestionCandidates.all(req.user.id);
  const scored = [];
  candidates.forEach(function (c) {
    const tokens = interestTokens((c.name || '') + ' ' + (c.description || ''));
    let score = 0;
    const shared = [];
    tokens.forEach(function (t) {
      const w = weights.get(t) || 0;
      if (w > 0) {
        score += w;
        shared.push(t);
      }
    });
    // القناة اللي فيها ناس فعلاً ونشاط حقيقي بتاخد دفعة صغيرة — من أرقامها الحقيقية.
    score += Math.min(3, Math.floor((c.member_count || 0) / 10));
    if (!score) return;
    scored.push({
      id: c.id,
      type: 'channel',
      name: c.name,
      avatar: c.avatar || null,
      description: c.description || null,
      member_count: c.member_count || 0,
      post_count: c.post_count || 0,
      rating_average: c.rating_count ? Math.round(Number(c.rating_avg) * 10) / 10 : 0,
      rating_count: c.rating_count || 0,
      joined: false,
      score: score,
      reason: shared.slice(0, 2)
    });
  });
  scored.sort(function (a, b) { return b.score - a.score || b.member_count - a.member_count; });
  res.json({
    // لو مفيش تفاعل لسه، بنقولها صريحة: مفيش اهتمامات معروفة، مش بنخترع اقتراحات.
    basedOn: mine.length,
    suggestions: scored.slice(0, 10)
  });
});

// ---------------- تقييمات القنوات العامة (بند 21) ----------------
// القواعد: القناة عامة، والمقيّم مشترك فيها فعلاً، وصوت واحد لكل حساب (بيتحدّث، مش بيتكرر).
// المتوسط من الأصوات الحقيقية بس — مفيش أرقام مزينة.
function channelRatingView(convId, viewerId) {
  const sum = q.channelRatingSummary.get(convId) || { n: 0, avg: null };
  const mine = q.channelRatingMine.get(convId, viewerId);
  return {
    average: sum.n ? Math.round(Number(sum.avg) * 10) / 10 : 0,
    count: sum.n || 0,
    mine: mine ? mine.stars : null
  };
}

function ratableChannel(id) {
  const conv = q.conversationById.get(Number(id));
  if (!conv || conv.type !== 'channel' || !conv.is_public) return null;
  return conv;
}

app.post('/api/channels/:id/rating', requireUser, (req, res) => {
  const conv = ratableChannel(req.params.id);
  if (!conv) return res.status(404).json({ error: 'القناة مش موجودة' });
  if (!q.memberRow.get(conv.id, req.user.id)) {
    return res.status(403).json({ error: 'التقييم للمشتركين في القناة بس — انضم الأول وبعدين قيّم' });
  }
  const stars = Math.round(Number(req.body && req.body.stars));
  if (!(stars >= 1 && stars <= 5)) return res.status(400).json({ error: 'التقييم من 1 لـ5 نجوم' });
  const now = new Date().toISOString();
  q.channelRatingPut.run(conv.id, req.user.id, stars, now, now);
  res.json({ ok: true, rating: channelRatingView(conv.id, req.user.id) });
});

app.delete('/api/channels/:id/rating', requireUser, (req, res) => {
  const conv = ratableChannel(req.params.id);
  if (!conv) return res.status(404).json({ error: 'القناة مش موجودة' });
  q.channelRatingDel.run(conv.id, req.user.id);
  res.json({ ok: true, rating: channelRatingView(conv.id, req.user.id) });
});

app.get('/api/channels/:id/rating', requireUser, (req, res) => {
  const conv = ratableChannel(req.params.id);
  if (!conv) return res.status(404).json({ error: 'القناة مش موجودة' });
  res.json({ rating: channelRatingView(conv.id, req.user.id) });
});

// ---------------- الصفحات العامة (بند 20) ----------------
// صفحة المبدع/الشخصية/المجتمع: نفس قواعد الدليل. القناة العامة بس، والحساب اللي فعّل الظهور بس،
// والأرقام من الداتا الحقيقية (أعضاء ومنشورات فعلية). مفيش آخر ظهور ولا أرقام مزينة.
function publicPageChannel(id, viewerId) {
  const row = q.publicChannelPage.get(id);
  if (!row) return null;
  // صاحب القناة بيظهر باسمه بس لو هو نفسه فعّل الظهور؛ غير كده الصفحة بتتكلم عن القناة مش عنه.
  let owner = null;
  const ownerRow = q.publicUserPage.get(row.owner_id);
  if (ownerRow) {
    const u = publicUser(ownerRow);
    owner = { id: u.id, display_name: u.display_name, username: u.username, avatar: u.avatar || null, verified: u.verified, decoration: u.decoration };
  }
  return {
    kind: 'channel',
    id: row.id,
    name: row.name,
    avatar: row.avatar || null,
    description: row.description || null,
    member_count: row.member_count || 0,
    post_count: row.post_count || 0,
    created_at: row.created_at || null,
    joined: !!q.memberRow.get(row.id, viewerId),
    owner: owner
  };
}

app.get('/api/page/channel/:id', requireUser, (req, res) => {
  const page = publicPageChannel(Number(req.params.id), req.user.id);
  if (!page) return res.status(404).json({ error: 'الصفحة مش موجودة' });
  const posts = q.publicChannelPosts.all(page.id, 10).map(function (m) {
    return {
      id: m.id,
      body: m.body,
      has_image: !!m.has_image,
      created_at: m.created_at,
      sender: { name: m.sender_name || m.sender_username, username: m.sender_username }
    };
  });
  res.json({ page: page, posts: posts, rating: channelRatingView(page.id, req.user.id) });
});

app.get('/api/page/user/:id', requireUser, (req, res) => {
  const row = q.publicUserPage.get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'الصفحة مش موجودة' });
  const u = publicUser(row);
  const channels = q.publicUserChannels.all(u.id).map(function (c) {
    return {
      id: c.id,
      name: c.name,
      avatar: c.avatar || null,
      description: c.description || null,
      member_count: c.member_count || 0,
      joined: !!q.memberRow.get(c.id, req.user.id)
    };
  });
  res.json({
    page: {
      kind: 'user',
      id: u.id,
      display_name: u.display_name,
      username: u.username,
      arabchat_id: u.arabchat_id || null,
      avatar: u.avatar || null,
      verified: u.verified,
      decoration: u.decoration,
      welcome: u.welcome || null,
      created_at: u.created_at || null
    },
    channels: channels
  });
});

app.post('/api/directory/optin', requireUser, (req, res) => {
  const on = !!(req.body && req.body.enabled);
  q.setDirectoryOptin.run(on ? 1 : 0, req.user.id);
  res.json({ ok: true, optin: on });
});

app.get('/api/me', requireUser, (req, res) => {
  const row = q.userDirectoryOptin.get(req.user.id) || {};
  res.json({ user: withStats(withDecor(req.user)), directoryOptin: !!row.directory_optin });
});

// Explains "the call never rang": my own socket count, live sockets per user,
// and the last call attempts with how many sockets the callee had.
// Owner-only diagnostic: it names other accounts' live sockets and recent calls,
// which is nobody else's business.
// One account, gone: its messages, memberships, reactions, blocks, decoration,
// holds and reads. Shared by the owner's housekeeping route and by a person
// deleting their own account.
function deleteAccountRows(id) {
  db.prepare('DELETE FROM messages WHERE sender_id = ?').run(id);
  db.prepare('DELETE FROM messages WHERE scope = ? AND dm_user_id = ?').run('dm', id);
  db.prepare('DELETE FROM reactions WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM members WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM blocks WHERE blocker_id = ? OR blocked_id = ?').run(id, id);
  db.prepare('DELETE FROM decorations WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM id_holds WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM reads WHERE user_id = ?').run(id);
  try { db.prepare('DELETE FROM statuses WHERE user_id = ?').run(id); } catch (e) {}
  try { db.prepare('DELETE FROM status_views WHERE viewer_id = ?').run(id); } catch (e) {}
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
}

// A person may close their own account. Their messages go with it, so nothing
// they wrote stays behind under their name.
app.delete('/api/me', requireUser, (req, res) => {
  const id = req.user.id;
  try {
    deleteAccountRows(id);
  } catch (e) {
    return res.status(500).json({ error: 'مش عارف أمسح الحساب: ' + String(e.message || e) });
  }
  io.emit('presence:update', { userId: id, online: false, last_seen: new Date().toISOString() });
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true, id: id });
});

// Owner-only housekeeping: what accounts exist, and the ability to remove a
// test or junk account completely. Nothing here is reachable by a normal user.
function isOwnerAccount(user) {
  const name = String((user && (user.username_lower || user.username)) || '').toLowerCase();
  return name === 'm.song' || name === 'arab.chat' || !!(user && user.verified);
}

// Housekeeping may also be done with the publishing token, so a test account can
// be removed without anyone's password. The token can never touch a verified or
// owner account, so it cannot lock the real owner out.
function adminTokenOk(req) {
  const token = process.env.APK_TOKEN;
  if (!token) return false;
  return String(req.headers['x-apk-token'] || '') === token;
}

// Resolves the session when there is one, without rejecting anyone: the admin
// routes accept either a signed-in owner or the publishing token.
function optionalUser(req, res, next) {
  try { req.user = currentUser(req) || null; } catch (e) { req.user = null; }
  next();
}

app.get('/api/admin/users', optionalUser, (req, res) => {
  if (!adminTokenOk(req) && !(req.user && isOwnerAccount(req.user))) return res.status(403).json({ error: 'ده للأدمن بس' });
  const rows = db.prepare('SELECT id, username, created_at, verified, last_seen FROM users ORDER BY id DESC LIMIT 200').all();
  res.json({ users: rows, count: rows.length });
});

app.delete('/api/admin/users/:id', optionalUser, (req, res) => {
  const byToken = adminTokenOk(req);
  if (!byToken && !(req.user && isOwnerAccount(req.user))) return res.status(403).json({ error: 'ده للأدمن بس' });
  const id = Number(req.params.id);
  if (!id || (req.user && id === req.user.id)) return res.status(400).json({ error: 'مش ممكن تمسح حسابك' });
  const target = q.userById.get(id);
  if (!target) return res.status(404).json({ error: 'الحساب مش موجود' });
  if (byToken && (target.verified || isOwnerAccount(target))) {
    return res.status(403).json({ error: 'التوكن مش بيمسح حساب موثّق' });
  }
  try {
    deleteAccountRows(id);
  } catch (e) {
    return res.status(500).json({ error: 'مش عارف أمسح الحساب: ' + String(e.message || e) });
  }
  io.emit('presence:update', { userId: id, online: false, last_seen: new Date().toISOString() });
  res.json({ ok: true, id: id, username: target.username });
});

app.get('/api/call-diag', requireUser, (req, res) => {
  const owner = String(req.user.username_lower || req.user.username || '').toLowerCase();
  if (owner !== 'm.song' && owner !== 'arab.chat' && !req.user.verified) {
    return res.status(403).json({ error: 'ده للأدمن بس' });
  }
  const rooms = {};
  for (const [name, set] of io.sockets.adapter.rooms.entries()) {
    if (name.indexOf('u:') === 0) rooms[name.slice(2)] = set.size;
  }
  res.json({
    user: req.user.id,
    mySockets: rooms[String(req.user.id)] || 0,
    usersOnline: Object.keys(rooms).length,
    rooms: rooms,
    calls: callLog.slice(-25)
  });
});

app.get('/api/users', requireUser, (req, res) => {
  // No query: only people this account already talks to.
  const raw = String((req.query && req.query.q) || '').trim();
  if (!raw) return res.json({ users: q.listKnownUsers.all(req.user.id, req.user.id, req.user.id, req.user.id).map(withDecor) });
  // البحث بالظبط بس: @المعرّف زي ما هو، أو رقم عرب شات التسع أرقام. أي حاجة
  // أقل من كده بترجع فاضي، فمفيش دليل ولا بحث بالاسم الناقص.
  const needle = raw.replace(/^@/, '').trim();
  if (!needle) return res.json({ users: [] });
  let row = null;
  if (/^[0-9]{9}$/.test(needle)) {
    const hit = q.userByArabchatId.get(needle);
    if (hit) row = q.userById.get(hit.id);
  }
  if (!row) row = q.userByName.get(needle.toLowerCase());
  if (!row || row.id === req.user.id) return res.json({ users: [] });
  // اللي مخبّي نفسه (مش عايز حد يلاقيه) مايظهرش، والمحظور مايظهرش.
  const pref = q.msgPref.get(row.id);
  const mode = (pref && pref.value) || 'everyone';
  if (mode === 'nobody' || mode === 'contacts') return res.json({ users: [] });
  if (eitherBlocked(req.user.id, row.id)) return res.json({ users: [] });
  // البحث بالظبط بيرجّع الحساب عشان تقدر تبدأ محادثة، بس من غير «آخر ظهور» لو مش
  // بينكم حاجة وهو مش فعّل الظهور — الحضور مش جزء من حق المعرفة بالمعرّف.
  const view = publicUser(row);
  if (!canSeeFullProfile(req.user.id, row.id)) {
    view.last_seen = null;
    view.online = false;
  }
  res.json({ users: [view] });
});

/* ---------------- أصدقاء، متابعة، منشورات ---------------- */
function pairIds(a, b) {
  return a < b ? [a, b] : [b, a];
}
function friendState(viewerId, otherId) {
  if (viewerId === otherId) return 'self';
  const [a, b] = pairIds(viewerId, otherId);
  const row = q.friendOne.get(a, b);
  if (!row) return 'none';
  if (row.status === 'accepted') return 'friends';
  return row.requested_by === viewerId ? 'requested' : 'incoming';
}
function socialCounts(userId) {
  return {
    friends: q.friendRows.all(userId, userId).filter(function (r) { return r.status === 'accepted'; }).length,
    followers: q.countFollowers.get(userId).n,
    following: q.countFollowing.get(userId).n,
    posts: q.countPosts.get(userId).n,
  };
}
function postView(row, viewerId) {
  const author = q.userById.get(row.user_id);
  return {
    id: row.id,
    body: row.body,
    image: row.image || null,
    createdAt: row.created_at,
    mine: row.user_id === viewerId,
    author: author ? withDecor({ id: author.id, username: author.username, avatar: author.avatar || null, verified: !!author.verified, verified_until: author.verified_until || null }) : null,
  };
}

// Everything one profile screen needs, in one answer.
app.get('/api/users/:id/profile', requireUser, (req, res) => {
  const id = Number(req.params.id) || 0;
  const user = q.userById.get(id);
  if (!user) return res.status(404).json({ error: 'المستخدم مش موجود' });
  if (!canSeeFullProfile(req.user.id, id)) return res.status(404).json({ error: 'المستخدم مش موجود' });
  res.json({
    user: withDecor({ id: user.id, username: user.username, display_name: user.display_name, arabchat_id: user.arabchat_id, mood: user.mood, tzOffset: user.tz_offset == null ? null : Number(user.tz_offset), welcome: user.welcome, avatar: user.avatar || null, verified: !!user.verified, verified_until: user.verified_until || null, last_seen: user.last_seen || null, created_at: user.created_at || null }),
    stats: statsView(id),
    counts: socialCounts(id),
    friendState: friendState(req.user.id, id),
    following: !!q.isFollowing.get(req.user.id, id),
  });
});

const MOODS = ['happy', 'busy', 'open', 'dnd'];

// الحالة المزاجية: واحدة من قايمة ثابتة، أو فاضي يمسحها.
app.patch('/api/me/mood', requireUser, (req, res) => {
  const raw = req.body ? req.body.mood : null;
  const mood = raw == null || raw === '' ? null : String(raw);
  if (mood !== null && MOODS.indexOf(mood) === -1) return res.status(400).json({ error: 'الحالة مش معروفة' });
  q.setMood.run(mood, req.user.id);
  const user = q.userById.get(req.user.id);
  res.json({ user: withDecor(user) });
});

// رسالة الترحيب: نص قصير بيظهر لزوار الملف.
app.patch('/api/me/welcome', requireUser, (req, res) => {
  const raw = req.body ? req.body.welcome : null;
  const text = raw == null ? '' : String(raw).trim();
  if (text.length > 160) return res.status(400).json({ error: 'الرسالة طويلة — ١٦٠ حرف بالكتير' });
  q.setWelcome.run(text || null, req.user.id);
  const user = q.userById.get(req.user.id);
  res.json({ user: withDecor(user) });
});

// الملف الزمني: من أحداث حقيقية مسجلة، مش تزيين.
app.get('/api/users/:id/timeline', requireUser, (req, res) => {
  const id = Number(req.params.id) || 0;
  const user = q.userById.get(id);
  if (!user) return res.status(404).json({ error: 'المستخدم مش موجود' });
  const rows = q.eventsFor.all(id, 40).map(function (r) {
    return { kind: r.kind, value: r.value || null, at: r.at };
  });
  res.json({ items: rows, joinedAt: user.created_at || null, link: publicProfileLink(user.username), arabchatId: user.arabchat_id || null });
});

app.get('/api/friends', requireUser, (req, res) => {
  const me = req.user.id;
  const rows = q.friendRows.all(me, me);
  const friends = [];
  const incoming = [];
  const outgoing = [];
  rows.forEach(function (r) {
    const otherId = r.a_id === me ? r.b_id : r.a_id;
    const other = q.userById.get(otherId);
    if (!other) return;
    const view = withDecor({ id: other.id, username: other.username, avatar: other.avatar || null, verified: !!other.verified, verified_until: other.verified_until || null });
    if (r.status === 'accepted') friends.push(view);
    else if (r.requested_by === me) outgoing.push(view);
    else incoming.push(view);
  });
  res.json({ friends: friends, incoming: incoming, outgoing: outgoing });
});

app.post('/api/friends/:id', requireUser, (req, res) => {
  const otherId = Number(req.params.id) || 0;
  if (otherId === req.user.id) return res.status(400).json({ error: 'ده حسابك' });
  const other = q.userById.get(otherId);
  if (!other) return res.status(404).json({ error: 'المستخدم مش موجود' });
  const state = friendState(req.user.id, otherId);
  if (state === 'friends') return res.json({ friendState: 'friends' });
  if (state === 'requested') return res.json({ friendState: 'requested' });
  if (state === 'incoming') {
    // They asked first: accepting is the same tap.
    const [a, b] = pairIds(req.user.id, otherId);
    q.acceptFriend.run(a, b);
    return res.json({ friendState: 'friends' });
  }
  const [a, b] = pairIds(req.user.id, otherId);
  q.addFriend.run(a, b, 'pending', req.user.id, new Date().toISOString());
  res.json({ friendState: 'requested' });
});

app.delete('/api/friends/:id', requireUser, (req, res) => {
  const otherId = Number(req.params.id) || 0;
  const [a, b] = pairIds(req.user.id, otherId);
  q.dropFriend.run(a, b);
  res.json({ friendState: 'none' });
});

app.post('/api/follow/:id', requireUser, (req, res) => {
  const otherId = Number(req.params.id) || 0;
  if (otherId === req.user.id) return res.status(400).json({ error: 'مش هتتابع نفسك' });
  if (!q.userById.get(otherId)) return res.status(404).json({ error: 'المستخدم مش موجود' });
  q.addFollow.run(req.user.id, otherId, new Date().toISOString());
  res.json({ following: true, counts: socialCounts(otherId) });
});

app.delete('/api/follow/:id', requireUser, (req, res) => {
  const otherId = Number(req.params.id) || 0;
  q.dropFollow.run(req.user.id, otherId);
  res.json({ following: false, counts: socialCounts(otherId) });
});

app.post('/api/posts', requireUser, (req, res) => {
  const body = cleanText(req.body && req.body.body, 1000);
  let image = null;
  if (req.body && req.body.image) {
    image = saveImageDataUrl(req.body.image);
    if (!image) return res.status(400).json({ error: 'الصورة غير مدعومة أو كبيرة (الحد 4 ميجا)' });
  }
  if (!body && !image) return res.status(400).json({ error: 'اكتب حاجة أو حط صورة' });
  const info = q.insertPost.run(req.user.id, body, image, new Date().toISOString());
  const row = q.postById.get(Number(info.lastInsertRowid));
  addXp(req.user.id, 2);
  res.json({ post: postView(row, req.user.id), counts: socialCounts(req.user.id) });
});

app.get('/api/posts', requireUser, (req, res) => {
  const userId = Number((req.query && req.query.user) || 0) || 0;
  const limit = Math.min(50, Math.max(1, Number((req.query && req.query.limit) || 20) || 20));
  const rows = userId > 0 ? q.postsByUser.all(userId, limit) : q.feedFor.all(req.user.id, req.user.id, limit);
  res.json({ posts: rows.map(function (r) { return postView(r, req.user.id); }) });
});

app.delete('/api/posts/:id', requireUser, (req, res) => {
  const id = Number(req.params.id) || 0;
  const row = q.postById.get(id);
  if (!row) return res.status(404).json({ error: 'المنشور مش موجود' });
  if (row.user_id !== req.user.id) return res.status(403).json({ error: 'ده مش منشورك' });
  q.softDeletePost.run(id);
  res.json({ deleted: true, counts: socialCounts(req.user.id) });
});

// A channel view is counted once per account, so the number means people.
app.post('/api/channels/:id/view', requireUser, (req, res) => {
  const id = Number(req.params.id) || 0;
  const conv = q.conversationById.get(id);
  if (!conv || conv.type !== 'channel') return res.status(404).json({ error: 'القناة مش موجودة' });
  q.addChannelView.run(id, req.user.id, new Date().toISOString());
  res.json({ views: q.countChannelViews.get(id).n });
});

/* ---------------- مشاركة الموقع ----------------
   القواعد غير القابلة للتفاوض من المواصفة:
   - مقفولة افتراضيًا: مفيش أي اتجاه بيتفعّل غير بطلب صريح من صاحبه.
   - متبادلة: الخادم ما بيرجّعش موقع حد غير لما الاتجاهين نشطين (دالة one guard).
   - لحظية بمدة (١٥/٦٠/٤٨٠ دقيقة) وتقريبية من غير مدة (وممنوع معاها lat/lon).
   - الخادم هو اللي بيحط activated_at/expires_at/updated_at، والتقريب لـ٤ منازل هنا.
   - إيقاف من أي طرف بينهي الاتجاهين، ويمسح اللقطتين.
   - الحظر أقوى: بيقفل الاتجاهين في نفس اللحظة. */
const LOC_MAX_LIVE_MIN = 480;
const LOC_LEVELS = ['approximate', 'live'];
const LOC_DURATIONS = [15, 60, 480];

function locPairKey(a, b) {
  return 'loc:pair:' + (a < b ? a + ':' + b : b + ':' + a);
}
function locRound(v) {
  return Math.round(Number(v) * 10000) / 10000;
}
function locExpired(row, now) {
  return !!(row && row.expires_at && new Date(row.expires_at).getTime() <= now);
}
// دالة واحدة بس هي اللي بتقرر هل الزوج نشط ومتبادل. كل قراءة لموقع طرف تاني
// لازم تعدي من هنا، عشان مفيش مسار يرجّع موقع بالغلط.
function locPairState(me, other, now) {
  const mine = q.locShareByPair.get(me, other);
  const theirs = q.locShareByPair.get(other, me);
  const mineLive = mine && !mine.ended_at && !locExpired(mine, now);
  const theirsLive = theirs && !theirs.ended_at && !locExpired(theirs, now);
  if (mineLive && theirsLive) return { state: 'active', mine: mine, theirs: theirs };
  if (mineLive) return { state: 'pending', mine: mine, theirs: null };
  if (theirsLive) return { state: 'incoming', mine: null, theirs: theirs };
  return { state: 'none', mine: null, theirs: null };
}
function locSweepExpired() {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  [].concat(q.locSharesOut.all ? [] : []).length;
  try {
    const rows = db.prepare("SELECT * FROM location_shares WHERE ended_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?").all(iso);
    rows.forEach(function (row) {
      q.locShareEnd.run(iso, 'expired', row.id);
      q.locSnapshotDelete.run(row.id);
      locEmit(row.owner_id, row.viewer_id, 'location:ended', { ownerId: row.owner_id, viewerId: row.viewer_id, reason: 'expired' });
    });
  } catch (e) {}
}
setInterval(locSweepExpired, 30000);

function locEmit(a, b, event, payload) {
  try { io.to(locPairKey(a, b)).emit(event, payload); } catch (e) {}
}

function locView(row, now) {
  if (!row) return null;
  const expired = locExpired(row, now);
  const ended = !!row.ended_at || expired;
  return {
    targetUserId: row.viewer_id,
    ownerId: row.owner_id,
    level: row.level,
    state: ended ? 'ended' : 'on',
    activatedAt: row.activated_at,
    expiresAt: row.expires_at || null,
    endedReason: row.ended_at ? row.ended_reason : (expired ? 'expired' : null)
  };
}

// POST /api/location/share — تفعيل اتجاه واحد (أنا ← الهدف). ما بيفعّلش حاجة عند الطرف التاني.
app.post('/api/location/share', requireUser, function (req, res) {
  const body = req.body || {};
  const targetId = Number(body.targetUserId) || 0;
  const level = String(body.level || '');
  if (LOC_LEVELS.indexOf(level) === -1) return res.status(400).json({ error: 'المستوى لازم approximate أو live', code: 'BAD_LEVEL' });
  if (!targetId) return res.status(400).json({ error: 'حدد الطرف التاني', code: 'BAD_TARGET' });
  if (targetId === req.user.id) return res.status(400).json({ error: 'مش ممكن تشارك موقعك مع نفسك', code: 'SELF' });
  const target = q.userById.get(targetId);
  if (!target) return res.status(404).json({ error: 'المستخدم مش موجود', code: 'USER_NOT_FOUND' });
  if (eitherBlocked(req.user.id, targetId)) return res.status(403).json({ error: 'فيه حظر بينكم', code: 'BLOCKED' });
  const now = Date.now();
  let expiresAt = null;
  if (level === 'live') {
    const minutes = Number(body.durationMinutes) || 0;
    if (LOC_DURATIONS.indexOf(minutes) === -1) {
      return res.status(400).json({ error: 'المدة لازم ١٥ أو ٦٠ أو ٤٨٠ دقيقة', code: 'BAD_DURATION' });
    }
    expiresAt = new Date(now + minutes * 60000).toISOString();
  } else if (body.durationMinutes != null) {
    return res.status(400).json({ error: 'المستوى التقريبي من غير مدة', code: 'DURATION_NOT_ALLOWED' });
  }
  const id = 'ls-' + crypto.randomBytes(9).toString('hex');
  q.locShareInsert.run(id, req.user.id, targetId, level, new Date(now).toISOString(), expiresAt);
  const row = q.locShareByPair.get(req.user.id, targetId);
  const pair = locPairState(req.user.id, targetId, now);
  // الغرفة بتفتح عند التفعيل المتبادل بس.
  if (pair.state === 'active') {
    const room = locPairKey(req.user.id, targetId);
    try {
      io.in('u:' + req.user.id).socketsJoin(room);
      io.in('u:' + targetId).socketsJoin(room);
    } catch (e) {}
    locEmit(req.user.id, targetId, 'location:activated', { ownerId: req.user.id, viewerId: targetId, level: level, expiresAt: expiresAt });
    locEmit(targetId, req.user.id, 'location:activated', { ownerId: targetId, viewerId: req.user.id, level: pair.theirs.level, expiresAt: pair.theirs.expires_at || null });
  }
  res.json({ state: pair.state, level: row.level, expiresAt: row.expires_at || null });
});

// DELETE /api/location/share/:targetUserId — إيقاف من أي طرف: بينهي الاتجاهين ويمسح اللقطتين.
app.delete('/api/location/share/:targetUserId', requireUser, function (req, res) {
  const targetId = Number(req.params.targetUserId) || 0;
  const now = new Date().toISOString();
  let ended = 0;
  [q.locShareByPair.get(req.user.id, targetId), q.locShareByPair.get(targetId, req.user.id)].forEach(function (row) {
    if (!row || row.ended_at) return;
    q.locShareEnd.run(now, 'unpaired', row.id);
    q.locSnapshotDelete.run(row.id);
    ended++;
  });
  locEmit(req.user.id, targetId, 'location:ended', { ownerId: req.user.id, viewerId: targetId, reason: 'unpaired' });
  res.json({ state: 'ended', ended: ended });
});

// GET /api/location/shares — حالة كل مشاركة ووقت انتهائها. مفيش إحداثيات ولا أسماء مناطق.
app.get('/api/location/shares', requireUser, function (req, res) {
  locSweepExpired();
  const now = Date.now();
  const out = q.locSharesOut.all(req.user.id).map(function (r) { return locView(r, now); }).filter(function (v) { return v && v.state === 'on'; });
  const inc = q.locSharesIn.all(req.user.id).map(function (r) {
    const v = locView(r, now);
    if (!v || v.state !== 'on') return null;
    return { fromUserId: r.owner_id, level: v.level, activatedAt: v.activatedAt, expiresAt: v.expiresAt };
  }).filter(Boolean);
  const requests = q.locRequestsForMe.all(req.user.id).map(function (r) {
    return { requestId: r.id, fromUserId: r.requester_id, createdAt: r.created_at };
  });
  res.json({ outgoing: out, incoming: inc, requests: requests });
});

// POST /api/location/ping — تحديث اللقطة. بيقبل بس لو فيه اتجاه نشط مني للهدف.
app.post('/api/location/ping', requireUser, function (req, res) {
  const body = req.body || {};
  const targetId = Number(body.targetUserId) || 0;
  const now = Date.now();
  let mine = targetId ? q.locShareByPair.get(req.user.id, targetId) : null;
  if (!mine) {
    // من غير هدف: لو فيه اتجاه واحد نشط بس، نستخدمه.
    const rows = q.locSharesOut.all(req.user.id).filter(function (r) { return !r.ended_at && !locExpired(r, now); });
    if (rows.length === 1) mine = rows[0];
  }
  if (!mine || mine.ended_at || locExpired(mine, now)) {
    return res.status(409).json({ error: 'مفيش مشاركة نشطة', code: 'NO_SHARE' });
  }
  let lat = null, lon = null, accuracy = null, city = null, district = null;
  if (mine.level === 'live') {
    lat = Number(body.lat); lon = Number(body.lon);
    if (!isFinite(lat) || !isFinite(lon)) return res.status(400).json({ error: 'الإحداثيات ناقصة', code: 'BAD_POINT' });
    lat = locRound(lat); lon = locRound(lon);
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return res.status(400).json({ error: 'إحداثيات غلط', code: 'BAD_POINT' });
    accuracy = Number(body.accuracyM);
    if (!isFinite(accuracy) || accuracy < 0) accuracy = null;
  } else {
    if (body.lat != null || body.lon != null) {
      return res.status(400).json({ error: 'المستوى التقريبي من غير إحداثيات', code: 'COORDS_NOT_ALLOWED' });
    }
    city = cleanText(body.city || '', 40) || null;
    district = cleanText(body.district || '', 40) || null;
    if (!city && !district) return res.status(400).json({ error: 'اكتب المدينة أو الحي', code: 'BAD_AREA' });
  }
  q.locSnapshotUpsert.run(mine.id, lat, lon, accuracy, city, district, new Date(now).toISOString());
  const pair = locPairState(req.user.id, mine.viewer_id, now);
  if (pair.state === 'active') {
    locEmit(req.user.id, mine.viewer_id, 'location:update', {
      ownerId: req.user.id, level: mine.level, city: city, district: district,
      lat: lat, lon: lon, accuracyM: accuracy, updatedAt: new Date(now).toISOString(), expiresAt: mine.expires_at || null
    });
  }
  res.json({ ok: true, expiresAt: mine.expires_at || null, state: pair.state });
});

// GET /api/location/partner/:userId — بيانات الطرف التاني بس لو الزوج نشط ومتبادل.
app.get('/api/location/partner/:userId', requireUser, function (req, res) {
  const otherId = Number(req.params.userId) || 0;
  const now = Date.now();
  const pair = locPairState(req.user.id, otherId, now);
  if (pair.state !== 'active') return res.status(403).json({ error: 'مفيش مشاركة متبادلة نشطة', code: 'NOT_ACTIVE' });
  const snap = q.locSnapshotGet.get(pair.theirs.id);
  if (!snap) return res.json({ level: pair.theirs.level, pending: true, expiresAt: pair.theirs.expires_at || null });
  res.json({
    level: pair.theirs.level,
    city: snap.city || null, district: snap.district || null,
    lat: snap.lat, lon: snap.lon, accuracyM: snap.accuracy_m,
    updatedAt: snap.updated_at, expiresAt: pair.theirs.expires_at || null
  });
});

// POST /api/location/request — طلب مشاركة. ما بيفعّلش حاجة، وواحد كل ٢٤ ساعة لكل زوج.
app.post('/api/location/request', requireUser, function (req, res) {
  const targetId = Number((req.body || {}).targetUserId) || 0;
  if (!targetId || targetId === req.user.id) return res.status(400).json({ error: 'حدد الطرف التاني', code: 'BAD_TARGET' });
  const target = q.userById.get(targetId);
  if (!target) return res.status(404).json({ error: 'المستخدم مش موجود', code: 'USER_NOT_FOUND' });
  if (eitherBlocked(req.user.id, targetId)) return res.status(403).json({ error: 'فيه حظر بينكم', code: 'BLOCKED' });
  const existing = q.locRequestByPair.get(req.user.id, targetId);
  if (existing && Date.now() - new Date(existing.created_at).getTime() < 24 * 3600 * 1000) {
    return res.status(429).json({ error: 'طلب واحد كل ٢٤ ساعة', code: 'RATE_LIMIT', requestId: existing.id });
  }
  const id = 'lr-' + crypto.randomBytes(9).toString('hex');
  q.locRequestInsert.run(id, req.user.id, targetId, new Date().toISOString());
  return res.json({ requestId: id, state: 'pending' });
});

app.post('/api/location/request/:id/dismiss', requireUser, function (req, res) {
  const row = q.locRequestById.get(String(req.params.id));
  if (!row || row.target_id !== req.user.id) return res.status(404).json({ error: 'الطلب مش موجود', code: 'NOT_FOUND' });
  q.locRequestDismiss.run(new Date().toISOString(), row.id);
  res.json({ ok: true });
});

/* ---------------- البحث الذكي ----------------
   بحث واحد في الحاجات اللي المستخدم شايفها أصلًا: رسايل محادثاته (جروب/قناة هو
   عضو فيها)، الخاص بتاعه، المنشورات العامة، وأسماء وأوصاف القنوات العامة.
   - بيطابق وسط الكلمة (مش من أولها بس)، وبيتجاهل الهمزات والتاء المربوطة والتشكيل.
   - بيدوّر في أسماء الملفات كمان (مسار الصورة أو الصوت).
   - **مفيش أي بحث في المستخدمين هنا**: مفيش قايمة ناس ولا مطابقة جزئية بالأسماء —
     ده مقفول من الأول وفضل مقفول. البحث في الناس لسه مطابقة بالظبط في الدليل.
   - مفيش محتوى خاص حد تاني: كل صف هنا المستخدم عضو فيه أو عام أصلًا. */
app.get('/api/search', requireUser, (req, res) => {
  const raw = String((req.query && req.query.q) || '').trim().slice(0, 80);
  if (normArabic(raw).length < 2) return res.json({ q: raw, messages: [], channels: [] });
  const like = '%' + normArabic(raw).replace(/[\\%_]/g, function (c) { return '\\' + c; }) + '%';
  const me = req.user.id;
  let rows = [];
  try {
    rows = q.searchMessages.all(me, me, me, like, like, like);
  } catch (e) {
    rows = q.searchMessagesNoAudio.all(me, me, me, like, like);
  }
  const out = rows.map(function (r) {
    const body = String(r.body || '');
    const idx = normArabic(body).indexOf(normArabic(raw));
    const from = idx > 30 ? idx - 30 : 0;
    let excerpt = body.slice(from, from + 120);
    if (from > 0) excerpt = '…' + excerpt;
    if (body.length > from + 120) excerpt = excerpt + '…';
    const chatKey = r.scope === 'public' ? 'public' : r.scope + ':' + (r.scope === 'dm' ? (r.sender_id === me ? r.dm_user_id : r.sender_id) : r.conversation_id);
    return {
      id: r.id,
      scope: r.scope,
      chatKey: chatKey,
      chatTitle: r.scope === 'public' ? 'الحيط العام' : (r.conv_name || ''),
      excerpt: excerpt,
      hasImage: !!r.image,
      hasAudio: !!(r.audio && String(r.audio).length),
      at: r.created_at
    };
  });
  const channels = q.searchChannels.all(like, like, like).map(function (c) {
    return {
      id: c.id,
      name: c.name,
      description: c.description || '',
      memberCount: c.members || 0,
      official: !!q.channelOfficial.get(c.id)
    };
  });
  res.json({ q: raw, messages: out, channels: channels });
});

/* ---------------- ArabChat Creator (بند 30): لوحة أرقام القناة ----------------
   لصاحب القناة بس (أو توكن النشر). كل رقم محسوب من صفوف موجودة فعلًا: الأعضاء،
   المشاهدات، المنشورات، الريأكشنز، وعلامات القراءة. مفيش قايمة مستخدمين ولا
   أسماء ولا بحث بالاسم — الرد أرقام ومنشورات القناة نفسها بس. */
app.get('/api/channels/:id/creator', optionalUser, (req, res) => {
  const token = process.env.APK_TOKEN || '';
  const byToken = !!token && String(req.headers['x-apk-token'] || '') === token;
  const id = Number(req.params.id) || 0;
  const conv = q.conversationById.get(id);
  if (!conv || conv.type !== 'channel') return res.status(404).json({ error: 'القناة مش موجودة' });
  const isMine = !!req.user && conv.owner_id === req.user.id;
  if (!isMine && !byToken && !(req.user && isOwnerAccount(req.user))) {
    return res.status(403).json({ error: 'الأرقام دي لصاحب القناة بس' });
  }
  const now = Date.now();
  const d7 = new Date(now - 7 * 86400000).toISOString();
  const d30 = new Date(now - 30 * 86400000).toISOString();
  const postsTotal = q.channelPostsTotal.get(id).n;
  const reactionsTotal = q.channelReactionsTotal.get(id).n;
  const memberCount = q.memberCount.get(id).n;
  const readers = q.channelReaders.get('channel:' + id).n;
  res.json({
    channel: {
      id: id,
      name: conv.name,
      official: !!q.channelOfficial.get(id),
      isPublic: !!conv.is_public,
      memberCount: memberCount
    },
    members: { total: memberCount, joined7d: q.membersSince.get(id, d7).n, joined30d: q.membersSince.get(id, d30).n },
    reach: {
      viewers: q.countChannelViews.get(id).n,
      viewers7d: q.channelViewersSince.get(id, d7).n,
      readers: readers
    },
    posts: { total: postsTotal, last7d: q.channelPostsSince.get(id, d7).n, last30d: q.channelPostsSince.get(id, d30).n },
    engagement: {
      reactions: reactionsTotal,
      last7d: q.channelReactionsSince.get(id, d7).n,
      perPost: postsTotal ? Math.round((reactionsTotal / postsTotal) * 100) / 100 : 0
    },
    topPosts: q.channelTopPosts.all(id).map(function (r) {
      return { id: r.id, excerpt: cleanText(r.body || '', 90), reactions: r.n, at: r.created_at };
    })
  });
});

/* ---------------- النجوم: الرصيد، التحويل، الهدايا ---------------- */
function ledgerView(row) {
  return {
    id: row.id,
    delta: row.delta,
    reason: row.reason,
    peerId: row.peer_id || null,
    note: row.note || null,
    createdAt: row.created_at,
    balance: starBalance(row.user_id),
  };
}

app.get('/api/stars', requireUser, (req, res) => {
  const limit = Math.min(100, Math.max(1, Number((req.query && req.query.limit) || 40) || 40));
  res.json({
    balance: starBalance(req.user.id),
    ledger: q.ledgerFor.all(req.user.id, limit).map(ledgerView),
    gifts: GIFT_CATALOGUE,
    // Buying stars is not built: there is no payment account yet, and the app
    // must not take money before one exists. The list is here so the screen can
    // show the entry as unavailable instead of hiding it.
    packages: packsView(),
    orders: q.orderForUser.all(req.user.id, 10).map(orderView),
  });
});

// Send stars to another account. The amount is a positive integer, the balance
// is read here, and both sides get a ledger row.
app.post('/api/stars/send', requireUser, (req, res) => {
  const to = Number((req.body && req.body.to) || 0) || 0;
  const amount = Number((req.body && req.body.amount) || 0) || 0;
  if (to === req.user.id) return res.status(400).json({ error: 'مش هتبعت لنفسك' });
  if (!q.userById.get(to)) return res.status(404).json({ error: 'المستخدم مش موجود' });
  if (!Number.isInteger(amount) || amount < 1) return res.status(400).json({ error: 'اكتب عدد نجوم صحيح' });
  if (eitherBlocked(req.user.id, to)) return res.status(403).json({ error: 'مش متاح بينكم' });
  const balance = starBalance(req.user.id);
  if (balance < amount) return res.status(400).json({ error: 'الرصيد مش كفاية — عندك ' + balance + ' نجمة' });
  const mine = moveStars(req.user.id, -amount, 'sent', to, null);
  if (mine == null) return res.status(400).json({ error: 'الرصيد مش كفاية' });
  const theirs = moveStars(to, amount, 'received', req.user.id, null);
  if (theirs == null) {
    // Cannot happen with a positive amount, but undo rather than lose stars.
    moveStars(req.user.id, amount, 'refund', to, 'transfer failed');
    return res.status(500).json({ error: 'مش عارف أحول دلوقتي' });
  }
  res.json({ balance: mine, sent: amount, to: to });
});

// A gift spends stars from the sender and lands in the chat as a message, so
// the other person actually receives something they can see.
app.post('/api/gifts', requireUser, (req, res) => {
  const to = Number((req.body && req.body.to) || 0) || 0;
  const giftId = String((req.body && req.body.gift) || '');
  const gift = GIFT_CATALOGUE.find(function (g) { return g.id === giftId; });
  if (!gift) return res.status(404).json({ error: 'الهدية مش موجودة' });
  if (to === req.user.id) return res.status(400).json({ error: 'مش هتبعت هدية لنفسك' });
  if (!q.userById.get(to)) return res.status(404).json({ error: 'المستخدم مش موجود' });
  if (eitherBlocked(req.user.id, to)) return res.status(403).json({ error: 'مش متاح بينكم' });
  const balance = starBalance(req.user.id);
  if (balance < gift.price) return res.status(400).json({ error: 'محتاج ' + gift.price + ' نجمة — عندك ' + balance });
  const after = moveStars(req.user.id, -gift.price, 'gift', to, gift.id);
  if (after == null) return res.status(400).json({ error: 'الرصيد مش كفاية' });
  const message = saveMessage(req.user.id, 'dm', { dmUserId: to }, gift.emoji + ' ' + gift.name + ' — هدية (' + gift.price + ' نجمة)', null, null, null);
  q.giftLogAdd.run(req.user.id, to, gift.id, gift.price, message.id, new Date().toISOString());
  roomsFor(message).forEach(function (room) { io.to(room).emit('message:new', message); });
  res.json({ balance: after, gift: gift, message: message });
});

// سجل الهدايا (بند 26): اللي بعتها واللي استلمتها، من جدول بيتكتب وقت الإرسال
// نفسه. الرد لصاحب الحساب بس — مفيش صف هنا لطرف تالت، ومفيش قايمة مستخدمين.
app.get('/api/gifts/log', requireUser, (req, res) => {
  const limit = Math.min(200, Math.max(1, Number((req.query && req.query.limit) || 100) || 100));
  const stats = q.giftLogStats.get(req.user.id, req.user.id, req.user.id, req.user.id) || {};
  function view(r) {
    const gift = GIFT_CATALOGUE.find(function (g) { return g.id === r.gift_id; });
    return {
      id: r.id,
      gift: r.gift_id,
      name: gift ? gift.name : r.gift_id,
      emoji: gift ? gift.emoji : '🎁',
      price: r.price,
      messageId: r.message_id || null,
      createdAt: r.created_at,
      peer: {
        id: r.peer_id,
        username: r.username || '',
        displayName: r.display_name || r.username || '',
        arabchatId: r.arabchat_id || null,
        avatar: r.avatar || null,
      },
    };
  }
  res.json({
    sent: q.giftLogSent.all(req.user.id, limit).map(view),
    received: q.giftLogReceived.all(req.user.id, limit).map(view),
    totals: {
      sentCount: stats.sent_count || 0,
      sentStars: stats.sent_stars || 0,
      receivedCount: stats.received_count || 0,
      receivedStars: stats.received_stars || 0,
    },
    catalogue: GIFT_CATALOGUE,
  });
});

/* ---------------- شراء النجوم (بوابة Sha7nawy) ----------------
   الرصيد بيتزاد هنا وبس: بعد webhook متحقق من توقيعه، أو بعد تسوية
   بالاستعلام عن المرجع. العميل ما بيبعتش عدد النجوم ولا السعر — بيبعت
   الباقة ورقم المحفظة، والسعر والعدد من جدول السيرفر.
   المفاتيح في بيئة السيرفر بس، ومش بتوصل التطبيق أبدًا.
*/
const SHA7NAWY_BASE = (process.env.SHA7NAWY_BASE_URL || 'https://gate.sha7nawy.com').replace(/\/+$/, '');
const SHA7NAWY_PUBLIC = process.env.SHA7NAWY_PUBLIC_KEY || '';
const SHA7NAWY_SECRET = process.env.SHA7NAWY_SECRET_KEY || '';
const SHA7_METHODS = ['vf_cash', 'or_cash', 'et_cash'];
// الشراء مقفول لحد ما صاحب المشروع يفتحه من إعدادات السيرفر.
const STARS_BUY_FLAG = process.env.STARS_BUY_ENABLED === '1';
// الأسعار الافتراضية بس — القيمة الحقيقية بتتقري من إعدادات السيرفر
// (جدول app_config أو STAR_PACKS_JSON)، فتغيير السعر مش محتاج بناء تطبيق.
const DEFAULT_STAR_PACKS = [
  { id: 'small', stars: 50, amount: 12 },
  { id: 'medium', stars: 100, amount: 23 },
  { id: 'large', stars: 500, amount: 100 },
];
function configGet(key) {
  try {
    const row = q.configGet.get(key);
    return row ? row.value : null;
  } catch (e) { return null; }
}
function configSet(key, value) {
  q.configSet.run(key, value, new Date().toISOString());
}
function cleanPacks(list) {
  return (Array.isArray(list) ? list : []).map(function (p) {
    return {
      id: String((p && p.id) || ''),
      stars: Math.round(Number(p && p.stars) || 0),
      amount: Math.round(Number(p && p.amount) || 0),
    };
  }).filter(function (p) {
    return p.id && p.stars > 0 && p.amount >= 5 && p.amount <= 10000;
  });
}
function starPacks() {
  const raw = configGet('star_packs') || process.env.STAR_PACKS_JSON || '';
  if (raw) {
    try {
      const clean = cleanPacks(JSON.parse(raw));
      if (clean.length) return clean;
    } catch (e) {}
  }
  return DEFAULT_STAR_PACKS;
}
// إصدار التطبيق اللي التطبيق بيعرض عنه تنبيه تحديث — بيتقري من الإعدادات برضه.
function appVersionInfo() {
  const fallback = {
    versionCode: 0,
    versionName: '',
    url: 'https://github.com/JOKER684n/arabchat/releases/latest',
    notes: '',
  };
  const raw = configGet('app_version') || process.env.APP_VERSION_JSON || '';
  if (raw) {
    try { Object.assign(fallback, JSON.parse(raw)); } catch (e) {}
  }
  return {
    versionCode: Math.max(0, Math.round(Number(fallback.versionCode) || 0)),
    versionName: String(fallback.versionName || ''),
    url: String(fallback.url || ''),
    notes: String(fallback.notes || ''),
  };
}
function buyOpen() {
  return STARS_BUY_FLAG && !!SHA7NAWY_PUBLIC && !!SHA7NAWY_SECRET;
}
function publicBase() {
  return (process.env.PUBLIC_BASE_URL || 'https://arab-chat.song-dev.my.id').replace(/\/$/, '');
}
// الفلوس بالقرش: المقارنة والجمع مايعتمدوش على كسور عايمة.
function moneyCents(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
// 100.0 بيتوقّع "100" — البوابة بتبعت المبلغ عريان من غير كسور.
function signAmount(v) {
  const c = moneyCents(v);
  if (c == null) return String(v);
  return String(c / 100).replace(/\.0+$/, '');
}
function newOrderId(userId) {
  return 'stars-' + userId + '-' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}
function orderView(row) {
  if (!row) return null;
  return {
    orderId: row.order_id,
    packId: row.pack_id,
    stars: row.stars,
    amount: row.amount,
    method: row.method,
    number: row.number,
    reference: row.reference || null,
    status: row.status,
    instruction: row.instruction || null,
    createdAt: row.created_at,
    paidAt: row.paid_at || null,
  };
}
function packsView() {
  const open = buyOpen();
  return starPacks().map(function (p) {
    return { id: p.id, stars: p.stars, price: p.amount, currency: 'EGP', available: open };
  });
}

// تسجيل التسليم + إضافة النجوم، في معاملة واحدة. بيرجع credited:false لما
// التسليم يكون متكرر أو الأمر مش في انتظار أو المبلغ مش مطابق.
const creditStarOrder = db.transaction(function (order, info) {
  const stamp = new Date().toISOString();
  const ins = q.eventInsert.run(order.id, info.reference || null, info.deliveryId || null,
    info.event || null, info.status || null, moneyCents(info.amount), info.note || null, stamp);
  if (!ins.changes) return { credited: false, reason: 'duplicate' };
  const fresh = q.orderByRowId.get(order.id);
  if (!fresh || fresh.status !== 'pending') return { credited: false, reason: 'not_pending' };
  if (moneyCents(info.amount) !== moneyCents(fresh.amount)) return { credited: false, reason: 'amount' };
  const paid = q.orderSetPaid.run(stamp, fresh.id);
  if (!paid.changes) return { credited: false, reason: 'not_pending' };
  moveStars(fresh.user_id, fresh.stars, 'purchase', null, fresh.reference || fresh.order_id);
  return { credited: true, userId: fresh.user_id, stars: fresh.stars };
});

// توقيع البوابة: hex HMAC-SHA256 على reference|number|amount|method|status
// بالمفتاح السري، ومقارنة بزمن ثابت.
function verifySha7Signature(headers, body) {
  const got = String((headers && headers['x-sha7nawy-signature-256']) || '').trim().toLowerCase();
  if (!got || !SHA7NAWY_SECRET) return false;
  const data = (body && body.data) || {};
  const raw = [data.reference, data.number, signAmount(data.amount), data.method, data.status]
    .map(function (v) { return v == null ? '' : String(v); })
    .join('|');
  const mac = crypto.createHmac('sha256', SHA7NAWY_SECRET).update(raw).digest('hex');
  const a = Buffer.from(mac, 'hex');
  const b = Buffer.from(got, 'hex');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function sha7Create(order) {
  const payload = {
    order_id: order.order_id,
    number: order.number,
    amount: order.amount,
    method: order.method,
    description: 'شراء ' + order.stars + ' نجمة — عرب شات',
    webhook_url: publicBase() + '/api/payments/sha7nawy/webhook',
    metadata: { user_id: order.user_id, pack_id: order.pack_id, stars: order.stars },
  };
  const res = await fetch(SHA7NAWY_BASE + '/api/v2/payment/create', {
    method: 'POST',
    headers: {
      Authorization: SHA7NAWY_PUBLIC,
      'X-App-Name': 'ArabChat',
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { ok: res.ok, status: res.status, json: json, text: text };
}

async function sha7Info(reference) {
  const res = await fetch(SHA7NAWY_BASE + '/api/v2/payment/info/' + encodeURIComponent(reference), {
    headers: { Authorization: SHA7NAWY_SECRET, 'X-App-Name': 'ArabChat', Accept: 'application/json' },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { ok: res.ok, status: res.status, json: json, text: text };
}

// التسوية: بنسأل البوابة عن الأمر اللي لسه في الانتظار، ونمرّره على نفس
// دالة الإضافة بالظبط. 401 = مشكلة مفتاح؛ 404 (حتى لو صفحة nginx) = المرجع
// مش موجود، ومش دليل على إن المفتاح غلط.
async function reconcileOrder(row) {
  if (!row || row.status !== 'pending' || !row.reference) return { credited: false, reason: 'skip' };
  let info;
  try { info = await sha7Info(row.reference); } catch (e) { return { credited: false, reason: 'network' }; }
  if (info.status === 401) return { credited: false, reason: 'key' };
  if (info.status === 404) return { credited: false, reason: 'not_found' };
  if (!info.ok || !info.json) return { credited: false, reason: 'bad_response' };
  const data = info.json.data || {};
  if (String(data.status || '').toLowerCase() !== 'completed') return { credited: false, reason: 'not_completed' };
  if (data.reference && String(data.reference) !== String(row.reference)) return { credited: false, reason: 'reference' };
  if (data.metadata && data.metadata.user_id != null && Number(data.metadata.user_id) !== Number(row.user_id)) {
    return { credited: false, reason: 'owner' };
  }
  const out = creditStarOrder(row, {
    reference: row.reference,
    deliveryId: null,
    event: 'reconcile',
    status: 'completed',
    amount: data.amount,
    note: 'reconcile',
  });
  if (out.credited) {
    try { io.to('u:' + out.userId).emit('stars:balance', { balance: starBalance(out.userId) }); } catch (e) {}
  }
  return out;
}

// إصدار التطبيق: التطبيق بيسأل عنه عشان يعرض تنبيه التحديث من غير ما ينزل نسخة.
app.get('/api/app/version', (req, res) => {
  res.json(appVersionInfo());
});

// تغيير الأسعار أو الباقات أو إصدار التطبيق من غير بناء تطبيق. محمي بتوكن
// النشر، ولو التوكن مش متظبط في البيئة الراوت مقفول خالص.
app.post('/api/admin/config', (req, res) => {
  const token = process.env.APK_TOKEN || '';
  if (!token || String(req.headers['x-apk-token'] || '') !== token) return res.status(403).json({ error: 'forbidden' });
  const key = String((req.body && req.body.key) || '');
  if (key !== 'star_packs' && key !== 'app_version') return res.status(400).json({ error: 'unknown key' });
  const value = req.body ? req.body.value : null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (key === 'star_packs') {
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
    const clean = cleanPacks(parsed);
    if (!clean.length) return res.status(400).json({ error: 'bad packs' });
    configSet('star_packs', JSON.stringify(clean));
  } else {
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
    if (!parsed || !Number(parsed.versionCode)) return res.status(400).json({ error: 'bad version' });
    configSet('app_version', JSON.stringify(parsed));
  }
  res.json({ ok: true, starPacks: starPacks(), appVersion: appVersionInfo() });
});

// رصيد النجوم من غير بوابة دفع: للتعبئة اليدوية من صاحب التطبيق بس (أو
// الاختبارات). محمي بنفس توكن النشر، وكل حركة بتتسجل في الليدجر زي أي حركة.
// SQLite INTEGER ٦٤ بيت والـ JS بيتعامل بالأرقام بدقة لحد 2^53، فالسقف هنا
// هو MAX_SAFE_INTEGER عشان الرصيد ما يتحولش لرقم مش دقيق من غير ما حد ياخد باله.
app.post('/api/admin/stars', optionalUser, (req, res) => {
  const token = process.env.APK_TOKEN || '';
  const byToken = !!token && String(req.headers['x-apk-token'] || '') === token;
  if (!byToken && !(req.user && isOwnerAccount(req.user))) return res.status(403).json({ error: 'forbidden' });
  const body = req.body || {};
  const handle = String(body.user || '').trim().replace(/^@/, '').toLowerCase();
  const amount = Math.trunc(Number(body.amount));
  if (!handle) return res.status(400).json({ error: 'user required' });
  if (!Number.isFinite(amount) || amount === 0) return res.status(400).json({ error: 'bad amount' });
  const row = q.userByName.get(handle);
  if (!row) return res.status(404).json({ error: 'no such user' });
  const current = starBalance(row.id);
  const next = current + amount;
  if (!Number.isSafeInteger(next) || next > Number.MAX_SAFE_INTEGER || next < 0) {
    return res.status(400).json({ error: 'balance out of range', balance: current });
  }
  const after = grantStars(row.id, amount, 'admin_grant', null, cleanText(body.note, 80) || 'admin grant');
  try { io.to('u:' + row.id).emit('stars:balance', { balance: after }); } catch (e) {}
  return res.json({ ok: true, user: row.username, userId: row.id, balance: after });
});

// التوثيق بالنجوم: المدد وأسعارها بالنجوم. السعر بالجنيه بيتحسب من أسعار
// الباقات اللي في الإعدادات، مش ثابت في التطبيق.
// المدد وسعرها بالنجوم، والجنيه اللي بيتعرض جنبها. الجنيه هنا رقم صريح
// قرره صاحب المشروع (23 / 75 / 200) وبيتغير من الإعدادات، مش محسوب.
const DEFAULT_VERIFY_PLANS = [
  { id: 'week', days: 7, stars: 100, priceEgp: 23 },
  { id: 'month', days: 30, stars: 350, priceEgp: 75 },
  { id: 'quarter', days: 90, stars: 1000, priceEgp: 200 },
];
function verifyPlans() {
  const raw = configGet('verify_plans') || process.env.VERIFY_PLANS_JSON || '';
  if (raw) {
    try {
      const list = JSON.parse(raw);
      const clean = (Array.isArray(list) ? list : []).map(function (p) {
        return {
          id: String((p && p.id) || ''),
          days: Math.round(Number(p && p.days) || 0),
          stars: Math.round(Number(p && p.stars) || 0),
          priceEgp: Math.round(Number(p && p.priceEgp) || 0),
        };
      }).filter(function (p) { return p.id && p.days > 0 && p.stars > 0; });
      if (clean.length) return clean;
    } catch (e) {}
  }
  return DEFAULT_VERIFY_PLANS;
}
// أرخص طريقة تجيب عدد النجوم ده من الباقات المتاحة (بأي تركيبة)، فالسعر
// بالجنيه بيتبع أسعار الباقات لوحدها.
function starsToEgp(stars, packs) {
  const n = Math.max(0, Math.round(Number(stars) || 0));
  if (!n) return 0;
  const list = (packs && packs.length ? packs : starPacks()).filter(function (p) { return p.stars > 0 && p.amount > 0; });
  if (!list.length) return 0;
  const maxPack = list.reduce(function (m, p) { return Math.max(m, p.stars); }, 0);
  const target = n + maxPack;
  const best = new Array(target + 1).fill(Infinity);
  best[0] = 0;
  for (let i = 1; i <= target; i++) {
    for (const p of list) {
      const from = i - p.stars;
      if (from >= 0 && best[from] + p.amount < best[i]) best[i] = best[from] + p.amount;
    }
  }
  let out = Infinity;
  for (let i = n; i <= target; i++) out = Math.min(out, best[i]);
  return Number.isFinite(out) ? out : 0;
}
function verificationView(userId) {
  const user = q.userById.get(userId);
  const until = user && user.verified_until ? user.verified_until : null;
  const active = !!(until && Date.parse(until) > Date.now());
  const packs = starPacks();
  return {
    plans: verifyPlans().map(function (p) {
      // لو الإعدادات مدّت سعر صريح بنستخدمه زي ما هو، وإلا بنحسبه من الباقات.
      return { id: p.id, days: p.days, stars: p.stars, priceEgp: p.priceEgp || starsToEgp(p.stars, packs) };
    }),
    verified: !!(user && (user.verified || active)),
    purchased: active,
    until: active ? until : null,
  };
}
// التوثيق بيتوهب بالنجوم بس: الخصم والتمديد في معاملة واحدة، والتمديد من
// تاريخ الانتهاء الحالي لو لسه شغال، فمفيش تراكم على الفاضي.
app.get('/api/verification', requireUser, (req, res) => {
  res.json(verificationView(req.user.id));
});

app.post('/api/verification/buy', requireUser, (req, res) => {
  const planId = String((req.body && req.body.plan) || '');
  const plan = verifyPlans().find(function (p) { return p.id === planId; });
  if (!plan) return res.status(404).json({ error: 'الباقة مش موجودة' });
  const balance = starBalance(req.user.id);
  if (balance < plan.stars) {
    return res.status(400).json({ error: 'محتاج ' + plan.stars + ' نجمة — عندك ' + balance });
  }
  const user = q.userById.get(req.user.id);
  const current = user && user.verified_until ? Date.parse(user.verified_until) : 0;
  const base = Math.max(Date.now(), Number.isFinite(current) ? current : 0);
  const until = new Date(base + plan.days * 24 * 60 * 60 * 1000).toISOString();
  const spent = moveStars(req.user.id, -plan.stars, 'verification', null, plan.id);
  if (spent == null) return res.status(400).json({ error: 'الرصيد مش كفاية' });
  q.setVerifiedUntil.run(until, req.user.id);
  res.json(Object.assign(verificationView(req.user.id), { balance: spent }));
});

// طلب شراء باقة: السيرفر بيسأل البوابة، والتطبيق بياخد المرجع والتعليمات.
app.post('/api/stars/buy', requireUser, async (req, res) => {
  if (!buyOpen()) return res.status(403).json({ error: 'شراء النجوم لسه مش متاح', available: false });
  const body = req.body || {};
  const pack = starPacks().find(function (p) { return p.id === String(body.pack_id || ''); });
  if (!pack) return res.status(404).json({ error: 'الباقة مش موجودة' });
  const number = String(body.number || '').replace(/[^0-9]/g, '');
  if (!/^01[0125][0-9]{8}$/.test(number)) {
    return res.status(400).json({ error: 'اكتب رقم محفظة صحيح: 11 رقم يبدأ بـ 010 أو 011 أو 012 أو 015' });
  }
  const method = String(body.method || '');
  if (SHA7_METHODS.indexOf(method) === -1) return res.status(400).json({ error: 'اختار طريقة دفع من المتاح' });
  const orderId = newOrderId(req.user.id);
  q.orderInsert.run(orderId, req.user.id, pack.id, pack.stars, pack.amount, number, method, 'pending', new Date().toISOString());
  const row = q.orderById.get(orderId);
  let out;
  try { out = await sha7Create(row); } catch (e) { out = { ok: false, status: 0 }; }
  const data = (out.json && out.json.data) || {};
  const reference = data.reference ? String(data.reference) : '';
  if (!out.ok || !reference) {
    q.orderSetStatus.run('failed', row.id);
    return res.status(502).json({ error: 'البوابة مش ردت — جرّب تاني', gatewayStatus: out.status });
  }
  const instruction = data.instruction || data.message || null;
  q.orderSetCreated.run(reference, instruction == null ? null : String(instruction), row.id);
  res.json({ order: orderView(q.orderById.get(orderId)), instruction: instruction == null ? null : String(instruction) });
});

// التطبيق بيسأل عن أمره: بنرد بالحالة، ولو لسه في الانتظار بنسأل البوابة
// الأول (بعد ٥ ثواني من الإنشاء عشان ما نضربش البوابة بكل فتحة).
app.get('/api/stars/order/:orderId', requireUser, async (req, res) => {
  const row = q.orderById.get(String(req.params.orderId || ''));
  if (!row || row.user_id !== req.user.id) return res.status(404).json({ error: 'الأمر مش موجود' });
  if (row.status === 'pending' && row.reference && Date.now() - Date.parse(row.created_at) > 5000) {
    try { await reconcileOrder(row); } catch (e) {}
  }
  res.json({ order: orderView(q.orderById.get(row.order_id)), balance: starBalance(req.user.id) });
});

// webhook البوابة. الرد دايمًا 200 بسرعة لأنهم بيعيدوا ٣ مرات بتأخير متزايد،
// والتوقيع الغلط هو الحالة الوحيدة اللي بترجع 401.
app.post('/api/payments/sha7nawy/webhook', (req, res) => {
  const ack = function () { res.status(200).json({ status: 'received' }); };
  const body = req.body || {};
  const data = body.data || {};
  if (!verifySha7Signature(req.headers, body)) return res.status(401).json({ status: 'invalid_signature' });
  const reference = data.reference ? String(data.reference) : '';
  const row = reference ? q.orderByReference.get(reference) : null;
  if (!row) return ack();
  const event = String(body.event || '');
  const status = String(data.status || '').toLowerCase();
  if (event !== 'transaction.completed' || status !== 'completed') return ack();
  if (data.metadata && data.metadata.user_id != null && Number(data.metadata.user_id) !== Number(row.user_id)) return ack();
  const deliveryId = String(req.headers['x-sha7nawy-delivery'] || '') || null;
  let out;
  try {
    out = creditStarOrder(row, { reference: reference, deliveryId: deliveryId, event: event, status: status, amount: data.amount, note: 'webhook' });
  } catch (e) { out = { credited: false, reason: 'error' }; }
  if (out.credited) {
    try { io.to('u:' + out.userId).emit('stars:balance', { balance: starBalance(out.userId) }); } catch (e) {}
  }
  ack();
});

// كل ٣٠ ثانية: الرسايل المجدولة اللي وقتها جه بتتبعت.
{
  const schedSweep = setInterval(function () {
    let rows = [];
    try { rows = q.schedDue.all(new Date().toISOString()); } catch (e) { rows = []; }
    rows.forEach(function (row) {
      try {
        sendScheduled(row);
      } catch (e) {
        try { q.schedDone.run('failed', null, row.id); } catch (e2) {}
      }
    });
  }, Math.max(200, Number(process.env.SCHEDULE_SWEEP_MS) || 30 * 1000));
  if (schedSweep.unref) schedSweep.unref();
}
// كل دقيقة: أي تذكير رد وقته جه بيوصل لصاحب الرسالة، مرة واحدة.
{
  const remindSweep = setInterval(function () {
    let rows = [];
    try { rows = q.reminderDue.all(new Date().toISOString()); } catch (e) { rows = []; }
    rows.forEach(function (row) {
      try {
        io.to('u:' + row.user_id).emit('reply:reminder', { peerId: row.peer_id, messageId: row.message_id, at: row.due_at });
        q.reminderSent.run(row.id);
      } catch (e) {}
    });
  }, Math.max(200, Number(process.env.REPLY_SWEEP_MS) || 60 * 1000));
  if (remindSweep.unref) remindSweep.unref();
}

// كل دقيقتين: أي أمر عدّى عليه دقيقتين ولسه في الانتظار بنسأل عنه ونضيفه لو
// البوابة بتقول إنه اتدفع.
if (SHA7NAWY_SECRET) {
  const sweep = setInterval(async function () {
    if (!buyOpen()) return;
    let rows = [];
    try { rows = q.orderPending.all(new Date(Date.now() - 2 * 60 * 1000).toISOString(), 10); } catch (e) { rows = []; }
    for (const row of rows) {
      try { await reconcileOrder(row); } catch (e) {}
    }
  }, 2 * 60 * 1000);
  if (sweep.unref) sweep.unref();
}

/* ---------------- المحادثات ---------------- */
function conversationView(row) {
  const members = q.conversationMembers.all(row.id);
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    ownerId: row.owner_id,
    avatar: row.avatar || null,
    username: row.username || null,
    inviteToken: row.invite_token || null,
    // A channel counts views once per account; a group has no such number.
    views: row.type === 'channel' ? (q.countChannelViews.get(row.id) || { n: 0 }).n : null,
    // Resolved here, not from the PUBLIC_BASE const: that one is declared further
    // down the file, and a startup call would hit it before it exists.
    inviteUrl: row.invite_token
      ? ((process.env.PUBLIC_BASE_URL || 'https://arab-chat.song.dev.my.id').replace(/\/$/, '') + '/g/' + row.invite_token)
      : null,
    description: row.description || null,
    createdAt: row.created_at || null,
    postCount: q.conversationPostCount.get(row.id).n,
    locked: !!row.locked,
    // شارة القناة الرسمية: منحة إدارية، وبتظهر لكل اللي بيشوف القناة.
    official: row.type === 'channel' && !!q.channelOfficial.get(row.id),
    members: members.map(withDecor),
    role: row.role
  };
}

app.get('/api/conversations', requireUser, (req, res) => {
  const mine = q.myConversations.all(req.user.id).map(conversationView);
  // القناة العامة تتعرض بعدد الأعضاء بس — مش بقايمة أسماء. القايمة دي كانت بتكشف
  // حسابات ما فعّلتش الظهور لأي حد بيبص على استكشف.
  const discover = q.discoverConversations.all(req.user.id).map(function (row) {
    return {
      id: row.id,
      type: row.type,
      name: row.name,
      ownerId: row.owner_id,
      members: [],
      memberCount: q.memberCount.get(row.id).n
    };
  });
  const onlineIds = new Set(Object.keys(io.sockets.adapter.rooms)
    .filter(function (name) { return name.indexOf('u:') === 0; })
    .map(function (name) { return Number(name.slice(2)); }));
  const withPresence = function (rows) {
    return rows.map(function (u) {
      const hidden = eitherBlocked(req.user.id, u.id);
      return Object.assign({}, u, { online: !hidden && onlineIds.has(u.id), last_seen: hidden ? null : u.last_seen });
    });
  };
  res.json({
    // Only people this account actually has a DM or a shared group with.
    users: withPresence(q.listKnownUsers.all(req.user.id, req.user.id, req.user.id, req.user.id)),
    groups: mine.filter(function (c) { return c.type === 'group'; }),
    channels: mine.filter(function (c) { return c.type === 'channel'; }),
    discover: discover
  });
});

app.post('/api/groups', requireUser, (req, res) => {
  const name = cleanText(req.body && req.body.name, 40);
  if (name.length < 2) return res.status(400).json({ error: 'اكتب اسم للمجموعة (حرفين على الأقل)' });
  const memberIds = Array.isArray(req.body && req.body.memberIds) ? req.body.memberIds : [];
  let username = cleanText((req.body || {}).username, 24).toLowerCase().replace(/[^a-z0-9_]/g, '');
  if (username && (username.length < 3 || q.conversationByUsername.get(username))) {
    username = '';
  }
  const info = q.insertConversation.run('group', name, req.user.id, new Date().toISOString());
  const id = Number(info.lastInsertRowid);
  if (username) q.setConversationUsername.run(username, id);
  q.setConversationInvite.run(crypto.randomBytes(6).toString('hex'), id);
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
  q.setConversationInvite.run(crypto.randomBytes(6).toString('hex'), id);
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
/* ---------------- الحظر ----------------
   A block is enforced here, on the server, in every place a blocked person could
   reach the blocker: messages, calls, presence and lists. */
function blockedPair(a, b) {
  return !!q.blockRow.get(Number(a), Number(b));
}
function eitherBlocked(a, b) {
  return blockedPair(a, b) || blockedPair(b, a);
}

// userId -> { state, until }. until = 0 means it lasts until cleared.
const presence = new Map();
setInterval(function () {
  const now = Date.now();
  for (const [userId, p] of presence.entries()) {
    if (p.until && p.until < now) presence.delete(userId);
  }
}, 5000).unref();

// Whether this account may reach that one at all: a block first, then the
// owner's own answer to "who can message me". Returns the refusal or null.
function reachError(userId, otherId) {
  if (eitherBlocked(userId, otherId)) return 'مش ممكن تبعت لهذا المستخدم — فيه حظر بينكم';
  const row = q.msgPref.get(otherId);
  const mode = (row && row.value) || 'everyone';
  if (mode === 'nobody') return 'مش ممكن تبعت لهذا المستخدم — بيقبلش رسايل دلوقتي';
  if (mode === 'contacts' && !q.hasTalked.get(userId, otherId, otherId, userId)) {
    return 'مش ممكن تبعت لهذا المستخدم — بيقبل رسايل من معارفه بس';
  }
  return null;
}

// Calls follow the same setting: a stranger cannot ring a phone that only takes
// calls from people it already talks to.
function callReachError(userId, otherId) {
  if (eitherBlocked(userId, otherId)) return 'مش ممكن تكلم هذا المستخدم — فيه حظر بينكم';
  const row = q.msgPref.get(otherId);
  const mode = (row && row.value) || 'everyone';
  if (mode === 'nobody') return 'مش ممكن تكلم هذا المستخدم — المكالمات مقفولة عنده';
  if (mode === 'contacts' && !q.hasTalked.get(userId, otherId, otherId, userId)) {
    return 'مش ممكن تكلم هذا المستخدم — بيقبل مكالمات من معارفه بس';
  }
  return null;
}

function canPost(userId, scope, id) {
  if (scope === 'public') return { ok: true };
  if (scope === 'dm') {
    const other = q.userById.get(Number(id));
    if (!other) return { error: 'المستخدم مش موجود' };
    if (other.id === userId) return { error: 'مش ممكن تبعت لنفسك' };
    const refused = reachError(userId, other.id);
    if (refused) return { error: refused };
    return { ok: true, dmUserId: other.id };
  }
  if (scope === 'group' || scope === 'channel') {
    const conv = q.conversationById.get(Number(id));
    if (!conv) return { error: 'المحادثة مش موجودة' };
    if (conv.type !== scope) return { error: 'نوع المحادثة غلط' };
    const member = q.memberRow.get(conv.id, userId);
    if (!member) return { error: 'انت مش عضو هنا' };
    if (scope === 'group' && conv.locked && member.role !== 'owner' && member.role !== 'admin') {
      return { error: 'المجموعة مقفولة — المشرفين بس اللي بيبعتوا' };
    }
    if (scope === 'channel' && member.role !== 'owner' && member.role !== 'admin') {
      return { error: 'القناة دي للقراءة بس — صاحبها والمشرفين بس اللي بينشروا' };
    }
    return { ok: true, conversationId: conv.id };
  }
  return { error: 'نوع الرسالة غلط' };
}

function saveMessage(userId, scope, target, body, image, replyTo, audio, thumb, whisper, quick) {
  const now = new Date().toISOString();
  const pic = image || null;
  const th = thumb || null;
  let info;
  if (audio) {
    info = replyTo
      ? q.insertMessageAudioReply.run(scope, target.conversationId || null, target.dmUserId || null, userId, body, pic, th, audio, now, replyTo)
      : q.insertMessageAudio.run(scope, target.conversationId || null, target.dmUserId || null, userId, body, pic, th, audio, now);
  } else if (replyTo) {
    info = q.insertMessageReply.run(scope, target.conversationId || null, target.dmUserId || null, userId, body, pic, th, now, replyTo);
  } else {
    info = q.insertMessage.run(scope, target.conversationId || null, target.dmUserId || null, userId, body, pic, th, now);
  }
  const newId = Number(info.lastInsertRowid);
  if (whisper || quick) {
    try {
      db.prepare('UPDATE messages SET whisper = ?, quick = ? WHERE id = ?').run(whisper ? 1 : 0, quick ? 1 : 0, newId);
    } catch (e) {}
  }
  try {
    q.bumpMessages.run(userId);
    addUserEvent(userId, 'first_message', '1');
    addXp(userId, XP_MESSAGE);
  } catch (e) {}
  return serializeMessage(q.messageById.get(newId));
}

function saveAudioDataUrl(dataUrl) {
  const match = /^data:audio\/(m4a|mp4|aac|mpeg|ogg|wav|webm);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!match) return null;
  const ext = match[1] === 'mpeg' ? 'mp3' : (match[1] === 'mp4' ? 'm4a' : match[1]);
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > 8 * 1024 * 1024) return null;
  const name = crypto.randomBytes(16).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buffer);
  return '/uploads/' + name;
}

/* ---------------- رفع مستند ---------------- */
// A document is uploaded first, then the message carries its public link as
// plain text ("📎 name (size) — url") so every client shows something readable.
const FILE_TYPES = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/zip': 'zip',
  'application/rtf': 'rtf',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'video/mp4': 'mp4',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif'
};

// أي نوع ملف بيتقبل: الامتداد بيتاخد من الاسم نفسه (بحروف آمنة بس) ولو مش
// معروف بيتخزن كـ bin، والمحتوى بيتقدم بعدين كتحميل مش كصفحة.
function safeExt(name, mime) {
  const known = FILE_TYPES[String(mime || '').toLowerCase().split(';')[0].trim()];
  if (known) return known;
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || '').trim());
  return m ? m[1].toLowerCase() : 'bin';
}

function storeUpload(buffer, name, mime, res) {
  if (!buffer || !buffer.length) return res.status(400).json({ error: 'الملف فاضي' });
  if (buffer.length > MAX_UPLOAD_BYTES) {
    return res.status(413).json({ error: 'الملف كبير — الحد ' + Math.round(MAX_UPLOAD_BYTES / (1024 * 1024)) + ' ميجا' });
  }
  const ext = safeExt(name, mime);
  const stored = crypto.randomBytes(16).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, stored), buffer);
  const original = cleanText(name, 120) || ('file.' + ext);
  return res.json({ url: '/uploads/' + stored, name: original, size: buffer.length, mime: String(mime || '').split(';')[0].trim() || 'application/octet-stream' });
}

app.post('/api/upload', requireUser, (req, res) => {
  const ctype = String(req.headers['content-type'] || '');
  // المسار الخام: البايتات زي ما هي في البودي، والاسم والنوع في الهيدرز.
  // بيوفر الـ base64 (بيضخم الملف 33%) فبيقدر يرفع ملفات أكبر.
  if (!/json/i.test(ctype)) {
    // الحجم معروف من الهيدر: نرفض قبل ما نقرا ميجابايتات مالوش لازمة.
    const declared = Number(req.headers['content-length'] || 0);
    if (declared && declared > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: 'الملف كبير — الحد ' + Math.round(MAX_UPLOAD_BYTES / (1024 * 1024)) + ' ميجا' });
    }
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', function (c) {
      size += c.length;
      if (size > MAX_UPLOAD_BYTES) { aborted = true; req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () {
      if (aborted) return;
      const name = decodeURIComponent(String(req.headers['x-file-name'] || 'file'));
      const mime = String(req.headers['x-file-mime'] || 'application/octet-stream');
      storeUpload(Buffer.concat(chunks), name, mime, res);
    });
    return;
  }
  const body = req.body || {};
  const mime = String(body.mime || '').toLowerCase().split(';')[0].trim();
  const match = /^data:[^,]*;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data || ''));
  if (!match) return res.status(400).json({ error: 'الملف مش مقروء' });
  return storeUpload(Buffer.from(match[1], 'base64'), body.name, mime, res);
});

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
  // Only the people this account actually talks to, so the overview cannot be
  // used to enumerate the user base either.
  q.listKnownUsers.all(req.user.id, req.user.id, req.user.id, req.user.id).forEach(function (user) {
    const row = q.dmLatest.get(req.user.id, user.id, user.id, req.user.id, 1);
    if (row) last['dm:' + user.id] = serializeMessage(row);
  });
  res.json({ last: last });
});

// علامات الوصول لرسايلي أنا في محادثة — التطبيق بيزامنها عند فتح المحادثة.
app.get('/api/messages/receipts', requireUser, (req, res) => {
  const scope = String(req.query.scope || 'dm');
  const id = Number(req.query.id || 0) || 0;
  let rows = [];
  try {
    if (scope === 'dm') {
      rows = db.prepare("SELECT id, delivered_at, read_at FROM messages WHERE scope = 'dm' AND sender_id = ? AND dm_user_id = ? AND deleted = 0 AND (delivered_at IS NOT NULL OR read_at IS NOT NULL) ORDER BY id DESC LIMIT 300").all(req.user.id, id);
    } else {
      rows = db.prepare("SELECT id, delivered_at, read_at FROM messages WHERE scope = ? AND conversation_id = ? AND sender_id = ? AND deleted = 0 AND (delivered_at IS NOT NULL OR read_at IS NOT NULL) ORDER BY id DESC LIMIT 300").all(scope, id, req.user.id);
    }
  } catch (e) { rows = []; }
  res.json({ receipts: rows.map(function (r) { return { id: r.id, deliveredAt: r.delivered_at || null, readAt: r.read_at || null }; }) });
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
    // Reaching the device is delivery, even if the chat is never opened.
    try {
      const now = new Date().toISOString();
      const changed = q.markDeliveredDm.run(now, req.user.id, other.id);
      if (changed && changed.changes > 0) {
        io.to('u:' + other.id).emit('message:delivered', { key: 'dm:' + req.user.id, scope: 'dm', id: req.user.id, by: req.user.id, at: now });
      }
    } catch (e) {}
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

// صورة مرفوعة قبل كده: المسار بس، مش نسخة تانية من البايتات في الرسالة.
function storedUploadPath(v) {
  const t = String(v || '');
  if (!/^\/uploads\/[A-Za-z0-9._-]{1,80}$/.test(t)) return null;
  try { if (!fs.existsSync(path.join(UPLOAD_DIR, path.basename(t)))) return null; } catch (e) { return null; }
  return t;
}

app.post('/api/messages', requireUser, (req, res) => {
  const scope = String((req.body && req.body.scope) || 'public');
  let image = null;
  if (req.body && req.body.image) {
    image = storedUploadPath(req.body.image) || saveImageDataUrl(req.body.image);
    if (!image) return res.status(400).json({ error: 'الصورة غير مدعومة أو كبيرة (الحد 4 ميجا)' });
  }
  // Thumbnail: a small copy the other side sees until they choose to download.
  const thumb = storedUploadPath(req.body && req.body.thumb);
  let audio = null;
  if (req.body && req.body.audio) {
    audio = saveAudioDataUrl(req.body.audio);
    if (!audio) return res.status(400).json({ error: 'التسجيل الصوتي غير مدعوم أو كبير (الحد 8 ميجا)' });
  }
  const error = validateBody(req.body && req.body.body, !!image || !!audio);
  if (error) return res.status(400).json({ error });
  const check = canPost(req.user.id, scope, req.body && req.body.id);
  if (check.error) return res.status(403).json({ error: check.error });
  let replyTo = null;
  const replyId = Number((req.body && req.body.reply_to_id) || 0) || 0;
  if (replyId > 0) {
    const parent = q.messageById.get(replyId);
    if (parent && !parent.deleted && parent.scope === scope) {
      const sameTarget = scope === 'public'
        ? true
        : (scope === 'dm' ? true : parent.conversation_id === (check.conversationId || 0));
      if (sameTarget) replyTo = replyId;
    }
  }
  const whisper = !!(req.body && req.body.whisper) && !audio && !image;
  const quick = !!(req.body && req.body.quick) && !!audio;
  const message = saveMessage(req.user.id, scope, check, String((req.body && req.body.body) || '').trim(), image, replyTo, audio, thumb, whisper, quick);
  roomsFor(message).forEach(function (room) { io.to(room).emit('message:new', message); });
  deliverIfConnected(message);
  // العلامة اتسجلت بعد ما الرسالة اتجهزت، فالرد بياخد نسخة جديدة عشان
  // المرسل يشوف علامتين من أول لحظة بدل ما يستنى تحديث.
  const fresh = q.messageById.get(message.id);
  const outMessage = fresh ? serializeMessage(fresh) : message;
  // في الخاص: الطرف اللي بعت بيستنى رد، واللي رد بيقفل التذكير اللي عليه.
  if (scope === 'dm' && check.dmUserId) {
    // اللي بعت بيستنى رد، واللي رد بيقفل التذكير اللي عليه هو.
    noteReply(req.user.id, check.dmUserId, message.id);
  }
  res.json({ message: outMessage });
});

/* ---------------- علامات الوصول: «وصلت للجهاز» مش «الطرف التاني متصل» ---------------- */

// بتتنادى لما جهاز المستلم يبقى موصول فعلًا (سوكِت جديد) أو لما رسالة تتبعت وهو موصول.
// الـ presence لوحده مبيلمسش العلامة دي أبدًا.
function deliverDmTo(userId) {
  const now = new Date().toISOString();
  let peers = [];
  try {
    peers = db.prepare("SELECT DISTINCT sender_id AS s FROM messages WHERE scope = 'dm' AND dm_user_id = ? AND delivered_at IS NULL AND deleted = 0").all(userId);
  } catch (e) { return; }
  peers.forEach(function (row) {
    try {
      const changed = q.markDeliveredDm.run(now, userId, row.s);
      if (changed && changed.changes > 0) {
        io.to('u:' + row.s).emit('message:delivered', { key: 'dm:' + userId, scope: 'dm', id: userId, by: userId, at: now });
      }
    } catch (e) {}
  });
}

function deliverConvsTo(userId) {
  const now = new Date().toISOString();
  let convs = [];
  try { convs = q.myConversations.all(userId); } catch (e) { return; }
  convs.forEach(function (conv) {
    try {
      const changed = q.markDeliveredConv.run(now, conv.type, conv.id, userId);
      if (changed && changed.changes > 0) {
        io.to('c:' + conv.id).emit('message:delivered', { key: conv.type + ':' + conv.id, scope: conv.type, id: conv.id, by: userId, at: now });
      }
    } catch (e) {}
  });
}

// رسالة لسه اتكتبت: لو المستلم موصول دلوقتي، تتحسب واصلة فورًا.
function deliverIfConnected(message) {
  if (!message) return;
  try {
    if (message.scope === 'dm') {
      const room = io.sockets.adapter.rooms.get('u:' + message.dmUserId);
      if (room && room.size > 0) deliverDmTo(message.dmUserId);
      return;
    }
    if (message.scope === 'group' || message.scope === 'channel') {
      const room = io.sockets.adapter.rooms.get('c:' + message.conversationId);
      if (!room || room.size === 0) return;
      const now = new Date().toISOString();
      const seen = new Set();
      room.forEach(function (sid) {
        const sock = io.sockets.sockets.get(sid);
        const uid = sock && sock.user && sock.user.id;
        if (!uid || uid === message.from.id || seen.has(uid)) return;
        seen.add(uid);
        const changed = q.markDeliveredConv.run(now, message.scope, message.conversationId, uid);
        if (changed && changed.changes > 0) {
          io.to('u:' + message.from.id).emit('message:delivered', {
            key: message.scope + ':' + message.conversationId,
            scope: message.scope, id: message.conversationId, by: uid, at: now,
          });
        }
      });
    }
  } catch (e) {}
}

/* ---------------- تفاصيل الشخصية: ستريك، وحشتك، كلمة اليوم، همسة ---------------- */

// عدّاد الأيام المتتالية بيني وبين الطرف التاني في الخاص.
app.get('/api/chat/streak', requireUser, (req, res) => {
  const peer = Number(req.query.id || 0) || 0;
  if (!peer) return res.json({ days: 0 });
  const rows = db.prepare(
    "SELECT DISTINCT substr(created_at, 1, 10) AS d FROM messages " +
    "WHERE scope = 'dm' AND deleted = 0 AND " +
    "((sender_id = ? AND dm_user_id = ?) OR (sender_id = ? AND dm_user_id = ?)) " +
    "AND created_at >= ? ORDER BY d DESC LIMIT 400"
  ).all(req.user.id, peer, peer, req.user.id, new Date(Date.now() - 120 * 86400000).toISOString());
  const have = new Set(rows.map(function (r) { return r.d; }));
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  let cursor = have.has(today) ? today : (have.has(yesterday) ? yesterday : null);
  let days = 0;
  while (cursor && have.has(cursor) && days < 400) {
    days++;
    const d = new Date(cursor + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - 1);
    cursor = d.toISOString().slice(0, 10);
  }
  res.json({ days: days });
});

// «وحشتك؟»: لو الطرف التاني ساكت ٧ أيام أو أكتر.
app.get('/api/chat/nudge', requireUser, (req, res) => {
  const peer = Number(req.query.id || 0) || 0;
  if (!peer) return res.json({ nudge: null });
  const row = db.prepare(
    "SELECT MAX(created_at) AS last FROM messages WHERE scope = 'dm' AND sender_id = ? AND dm_user_id = ? AND deleted = 0"
  ).get(peer, req.user.id);
  if (!row || !row.last) return res.json({ nudge: null });
  const days = Math.floor((Date.now() - Date.parse(row.last)) / 86400000);
  if (!Number.isFinite(days) || days < 7) return res.json({ nudge: null });
  res.json({ nudge: { days: days, peerLastAt: row.last } });
});

// كلمة اليوم: كلمة عربية ومعناها، بتتغير كل يوم.
const DAILY_WORDS = [
  { w: 'سَمَر', m: 'حديث الليل مع اللي بتحبهم' },
  { w: 'طُمَأنينة', m: 'إن القلب يبقى ساكن' },
  { w: 'وِنس', m: 'الونس هو اللي يخلي الوحدة تخف' },
  { w: 'صَفاء', m: 'نقاء القلب من غير حساب' },
  { w: 'عِشرة', m: 'سنين بتخلي الغريب قريب' },
  { w: 'شَوق', m: 'إن القلب يسبق الكلام' },
  { w: 'رِضا', m: 'ترضى وتكمّل من غير وجع' },
  { w: 'أُنسة', m: 'خفة القلب لما حد يبقى موجود' },
  { w: 'سَكينة', m: 'هدوء جوه الضلمة' },
  { w: 'كَرَم', m: 'تعطي من غير ما تفتكر' },
  { w: 'هَنا', m: 'سعادة صغيرة تكفي اليوم' },
  { w: 'صِدق', m: 'تقول اللي جواك من غير قناع' },
  { w: 'أمان', m: 'إنك مطمن على اللي بتحبه' },
  { w: 'لَمّة', m: 'قعدة الناس اللي بتحبها' },
];

app.get('/api/word', requireUser, (req, res) => {
  const day = Math.floor(Date.now() / 86400000);
  const it = DAILY_WORDS[day % DAILY_WORDS.length];
  res.json({ word: it.w, meaning: it.m, day: day });
});

// همسة: المستقبِل بس اللي بيقفلها، وبعدها النص بيتشال من السيرفر.
app.post('/api/messages/:id/whisper-open', requireUser, (req, res) => {
  const id = Number(req.params.id) || 0;
  const row = q.messageById.get(id);
  if (!row || !row.whisper) return res.status(404).json({ error: 'الهمسة مش موجودة' });
  if (row.sender_id === req.user.id) return res.json({ ok: true });
  if (row.whisper_seen_at) return res.json({ ok: true });
  db.prepare("UPDATE messages SET whisper_seen_at = ?, body = '' WHERE id = ?").run(new Date().toISOString(), id);
  try {
    io.to('u:' + row.sender_id).emit('message:whisper', { id: id });
    io.to('u:' + req.user.id).emit('message:whisper', { id: id });
  } catch (e) {}
  res.json({ ok: true });
});

/* ---------------- جدولة الرسائل ---------------- */
const SCHEDULE_MIN_MS = 60 * 1000;
const SCHEDULE_MAX_MS = 30 * 24 * 60 * 60 * 1000;

function scheduledView(row) {
  if (!row) return null;
  return {
    id: row.id,
    scope: row.scope,
    targetId: row.scope === 'dm' ? row.dm_user_id : row.conv_id,
    body: row.body,
    sendAt: row.send_at,
    status: row.status,
    messageId: row.message_id || null,
    createdAt: row.created_at,
  };
}

// رسالة مجدولة: بتتخزن هنا وبتتبعت من السيرفر في وقتها، فالتليفون مش لازم
// يكون فاتح. الحد الأدنى دقيقة، والأقصى ٣٠ يوم.
app.post('/api/messages/schedule', requireUser, (req, res) => {
  const scope = String((req.body && req.body.scope) || 'dm');
  const targetId = Number((req.body && req.body.id) || 0) || 0;
  const body = String((req.body && req.body.body) || '').trim();
  const err = validateBody(body, false);
  if (err) return res.status(400).json({ error: err });
  const check = canPost(req.user.id, scope, targetId);
  if (check.error) return res.status(403).json({ error: check.error });
  const at = Date.parse(String((req.body && req.body.sendAt) || ''));
  if (!Number.isFinite(at)) return res.status(400).json({ error: 'اختار وقت صحيح' });
  const delta = at - Date.now();
  if (delta < SCHEDULE_MIN_MS) return res.status(400).json({ error: 'الوقت لازم يكون بعد دقيقة على الأقل' });
  if (delta > SCHEDULE_MAX_MS) return res.status(400).json({ error: 'أقصى مدة للجدولة ٣٠ يوم' });
  const info = q.schedAdd.run(req.user.id, scope, scope === 'dm' ? null : (check.conversationId || null),
    scope === 'dm' ? targetId : null, body, new Date(at).toISOString(), new Date().toISOString());
  res.json({ scheduled: scheduledView(q.schedById.get(Number(info.lastInsertRowid))) });
});

// اللي لسه مستني عندي — بيعرض في المحادثة كرسالة معلقة.
app.get('/api/messages/schedule', requireUser, (req, res) => {
  res.json({ scheduled: q.schedMine.all(req.user.id).map(scheduledView) });
});

app.delete('/api/messages/schedule/:id', requireUser, (req, res) => {
  const row = q.schedById.get(Number(req.params.id) || 0);
  if (!row || row.user_id !== req.user.id) return res.status(404).json({ error: 'الرسالة مش موجودة' });
  if (row.status !== 'pending') return res.status(400).json({ error: 'الرسالة اتبعتت خلاص' });
  q.schedDone.run('canceled', null, row.id);
  res.json({ ok: true });
});

function sendScheduled(row) {
  const target = row.scope === 'dm'
    ? { dmUserId: row.dm_user_id }
    : { conversationId: row.conv_id };
  const message = saveMessage(row.user_id, row.scope, target, row.body, null, null, null);
  roomsFor(message).forEach(function (room) { io.to(room).emit('message:new', message); });
  q.schedDone.run('sent', message.id, row.id);
  return message;
}

/* ---------------- تذكير بالرد ---------------- */
// الإعداد الافتراضي: تذكير واحد بعد ٢٤ ساعة من غير رد، وبيسكت أول ما يجي رد.
// التطبيق بيقدر يطفيه لكل محادثة أو من الإعدادات، فالسيرفر بيبعت الحدث بس.
const REPLY_REMINDER_MS = Math.max(1000,
  (Number(process.env.REPLY_REMINDER_MINUTES) || 24 * 60) * 60 * 1000);

function noteReply(userId, peerId, messageId) {
  try {
    // اللي بيرد بيقفل التذكير اللي عليه هو.
    q.reminderClear.run(peerId, userId);
    q.reminderAdd.run(userId, peerId, messageId, new Date(Date.now() + REPLY_REMINDER_MS).toISOString(), new Date().toISOString());
  } catch (e) {}
}

/* ---------------- الملاحظات الخاصة ---------------- */
// ملاحظات صاحب الحساب على محادثة: بتتقرا وبتتكتب من جلسته هو بس، وعمرها ما
// بتتحط في رسالة ولا في أي payload بيوصل الطرف التاني.
function noteScopeOk(scope) {
  return scope === 'dm' || scope === 'group' || scope === 'channel';
}

app.get('/api/notes', requireUser, (req, res) => {
  const scope = String((req.query && req.query.scope) || 'dm');
  const targetId = Number((req.query && req.query.id) || 0) || 0;
  if (!noteScopeOk(scope)) return res.status(400).json({ error: 'نوع المحادثة غلط' });
  const row = q.noteGet.get(req.user.id, scope, targetId);
  res.json({ body: row ? row.body : '', updatedAt: row ? row.updated_at : null });
});

app.put('/api/notes', requireUser, (req, res) => {
  const scope = String((req.body && req.body.scope) || 'dm');
  const targetId = Number((req.body && req.body.id) || 0) || 0;
  if (!noteScopeOk(scope)) return res.status(400).json({ error: 'نوع المحادثة غلط' });
  const body = String((req.body && req.body.body) || '').trim();
  if (body.length > 2000) return res.status(400).json({ error: 'الملاحظة طويلة — ٢٠٠٠ حرف بالكتير' });
  if (!body) {
    q.noteDel.run(req.user.id, scope, targetId);
    return res.json({ body: '', updatedAt: null });
  }
  const now = new Date().toISOString();
  q.noteSet.run(req.user.id, scope, targetId, body, now);
  res.json({ body: body, updatedAt: now });
});

// One number per chat, so a badge is the real unread count and not a guess.
app.get('/api/unread', requireUser, (req, res) => {
  const out = {};
  try {
    q.unreadDm.all(req.user.id).forEach(function (r) { out['dm:' + r.peer] = r.n; });
    q.unreadConv.all(req.user.id).forEach(function (r) { out['conv:' + r.peer] = r.n; });
  } catch (e) {}
  res.json({ unread: out });
});

/* ---------------- الملف الشخصي ---------------- */
// Private contact names, read only through the owner's own session. Nothing
// here ever appears in a user object or in anything the other side receives.
app.get('/api/nicknames', requireUser, (req, res) => {
  const rows = q.myNicknames.all(req.user.id).map(function (r) {
    return { targetId: r.target_id, name: r.name };
  });
  res.json({ nicknames: rows });
});

app.put('/api/nicknames/:targetId', requireUser, (req, res) => {
  const targetId = Number(req.params.targetId) || 0;
  const target = q.userById.get(targetId);
  if (!target) return res.status(404).json({ error: 'المستخدم مش موجود' });
  if (targetId === req.user.id) return res.status(400).json({ error: 'ده اسمك انت' });
  const name = cleanText(req.body && req.body.name, 24);
  if (name.length < 1) return res.status(400).json({ error: 'اكتب اسم' });
  q.setNickname.run(req.user.id, targetId, name, new Date().toISOString());
  res.json({ targetId: targetId, name: name });
});

app.delete('/api/nicknames/:targetId', requireUser, (req, res) => {
  const targetId = Number(req.params.targetId) || 0;
  q.clearNickname.run(req.user.id, targetId);
  res.json({ ok: true, targetId: targetId });
});

// الموسم الفعلي: التثبيت الإداري بيكسب التاريخ، و'off' بيقفل الاتنين.
function effectiveSeason(now) {
  const override = configGet('seasonal_override');
  if (override === 'off') return null;
  const forced = override ? seasonById(override) : null;
  if (forced) return { id: forced.id, endsAt: null, forced: true };
  const s = seasonFor(now);
  if (!s) return null;
  return { id: s.id, endsAt: seasonEnd(now, s), forced: false };
}

// توثيق القنوات (بند 29): الإدارة بتمنح شارة «قناة رسمية» أو بتشيلها. مفيش
// مسار شراء، وصاحب القناة نفسه مش بيقدر يمنحها لنفسه.
app.post('/api/admin/channels/:id/official', optionalUser, (req, res) => {
  const token = process.env.APK_TOKEN || '';
  const byToken = !!token && String(req.headers['x-apk-token'] || '') === token;
  if (!byToken && !(req.user && isOwnerAccount(req.user))) return res.status(403).json({ error: 'forbidden' });
  const id = Number(req.params.id) || 0;
  const conv = q.conversationById.get(id);
  if (!conv || conv.type !== 'channel') return res.status(404).json({ error: 'القناة مش موجودة' });
  const on = !(req.body && req.body.on === false);
  if (!on) {
    q.channelOfficialClear.run(id);
    return res.json({ ok: true, id: id, official: false });
  }
  const note = cleanText((req.body && req.body.note) || '', 80) || null;
  q.channelOfficialSet.run(id, new Date().toISOString(), note);
  res.json({ ok: true, id: id, official: true });
});

// إطارات المناسبات: اللي شغّال دلوقتي، وآخر يوم فيه، واللي الحساب خده خلاص.
app.get('/api/frames/occasion', requireUser, (req, res) => {
  const now = new Date();
  const active = effectiveSeason(now);
  const mine = {};
  q.myFrameClaims.all(req.user.id).forEach(function (r) { mine[r.frame] = r.claimed_at; });
  res.json({
    frames: OCCASION_FRAMES.map(function (f) {
      const on = !!active && active.id === f.season;
      return {
        id: f.id,
        name: f.name,
        colors: f.colors,
        season: f.season,
        active: on,
        endsAt: on ? (active.endsAt || null) : null,
        claimed: !!mine[f.id],
        claimedAt: mine[f.id] || null,
      };
    }),
  });
});

// الإطار بيتاخد مجانًا وهو شغّال بس. بعد كده بيفضل مع صاحبه ومش بيتشال.
app.post('/api/frames/occasion/:id', requireUser, (req, res) => {
  const id = String(req.params.id || '');
  const frame = occasionFrameById(id);
  if (!frame) return res.status(404).json({ error: 'الإطار مش موجود' });
  if (q.hasFrameClaim.get(req.user.id, id)) return res.json({ ok: true, frame: id, already: true });
  const active = effectiveSeason(new Date());
  if (!active || active.id !== frame.season) {
    return res.status(400).json({ error: 'الإطار ده بياخد في موسمه بس' });
  }
  q.claimFrame.run(req.user.id, id, new Date().toISOString());
  res.json({ ok: true, frame: id, already: false });
});

app.get('/api/decorations', requireUser, (req, res) => {
  res.json({
    frames: DECOR_FRAMES,
    colors: DECOR_COLORS,
    badges: DECOR_BADGES,
    locked: DECOR_LOCKED,
    mine: decorationFor(req.user.id)
  });
});

app.patch('/api/me/decoration', requireUser, (req, res) => {
  const body = req.body || {};
  const current = decorationFor(req.user.id);
  const next = {
    title: body.title === undefined ? current.title : cleanText(body.title, 20),
    frame: body.frame === undefined ? current.frame : String(body.frame),
    nameColor: body.nameColor === undefined ? current.nameColor : String(body.nameColor),
    badge: body.badge === undefined ? current.badge : String(body.badge)
  };
  if (ALL_FRAMES.indexOf(next.frame) === -1) return res.status(400).json({ error: 'الإطار غير معروف' });
  // إطار مناسبة لازم يكون متاخد الأول: الشكل مش بيتفتح بالكتابة.
  if (OCCASION_IDS.indexOf(next.frame) !== -1 && !q.hasFrameClaim.get(req.user.id, next.frame)) {
    return res.status(403).json({ error: 'الإطار ده بيتاخد في موسمه' });
  }
  if (DECOR_COLORS.indexOf(next.nameColor) === -1) return res.status(400).json({ error: 'اللون غير معروف' });
  if (DECOR_BADGES.indexOf(next.badge) === -1) return res.status(400).json({ error: 'الشارة غير معروفة' });
  if (DECOR_LOCKED.indexOf(next.frame) !== -1 || DECOR_LOCKED.indexOf(next.nameColor) !== -1) {
    return res.status(403).json({ error: 'ده محتاج نجوم — لسه مش متاح' });
  }
  // A verification badge is a claim about the account, not a colour: nobody can
  // hand it to themselves.
  if (next.badge === 'verified' && !req.user.verified) {
    return res.status(403).json({ error: 'شارة التوثيق مش بتتظبط من هنا' });
  }
  q.setDecoration.run(req.user.id, next.title, next.frame, next.nameColor, next.badge, new Date().toISOString());
  res.json({ decoration: decorationFor(req.user.id) });
});

app.patch('/api/me', requireUser, (req, res) => {
  const body = req.body || {};
  // The free display name is separate from the handle: it can be anything, the
  // handle keeps the id rules.
  // فرق التوقيت: بيتبعت من الجهاز، وبيستخدم لعرض ساعة الطرف التاني.
  if (body.tz_offset != null) {
    const off = Math.round(Number(body.tz_offset));
    if (Number.isFinite(off) && off >= -840 && off <= 840) {
      try { db.prepare('UPDATE users SET tz_offset = ? WHERE id = ?').run(off, req.user.id); } catch (e) {}
    }
  }
  if (body.display_name != null) {
    const dn = cleanText(body.display_name, 40);
    if (dn.length < 1) return res.status(400).json({ error: 'اكتب اسم' });
    q.setDisplayName.run(dn, req.user.id);
  }
  if (body.username != null) {
    const username = cleanText(body.username, 24);
    if (username.length < 2) return res.status(400).json({ error: 'الاسم قصير جداً' });
    const lower = username.toLowerCase();
    const reserved = idError(username, req.user.id);
    if (reserved) return res.status(409).json({ error: reserved });
    const existing = q.userByName.get(lower);
    if (existing && existing.id !== req.user.id) return res.status(409).json({ error: 'الاسم ده محجوز، جرب اسم تاني' });
    const previous = String(req.user.username_lower || req.user.username || '').toLowerCase();
    try {
      q.setUserName.run(username, lower, req.user.id);
    } catch (e) {
      return res.status(409).json({ error: 'الاسم ده محجوز، جرب اسم تاني' });
    }
    // The name he just let go stays his for a while, so nobody can grab it and
    // pretend to be him the same day.
    if (previous && previous !== lower) {
      const until = new Date(Date.now() + ID_HOLD_DAYS * 24 * 60 * 60 * 1000).toISOString();
      try {
        q.setIdHold.run(previous, req.user.id, until);
        q.dropIdHold.run(lower);
      } catch (e) {}
    }
  }
  if (body.msgFrom != null) {
    const mode = String(body.msgFrom);
    if (['everyone', 'contacts', 'nobody'].indexOf(mode) === -1) {
      return res.status(400).json({ error: 'اختيار غلط' });
    }
    q.setMsgFrom.run(mode, req.user.id);
  }
  if (body.avatar === null) {
    q.setUserAvatar.run(null, req.user.id);
  } else if (body.avatar) {
    const saved = saveImageDataUrl(body.avatar);
    if (!saved) return res.status(400).json({ error: 'الصورة غير مدعومة أو كبيرة (الحد 4 ميجا)' });
    q.setUserAvatar.run(saved, req.user.id);
  }
  res.json({ user: q.userById.get(req.user.id) });
});

/* ---------------- إدارة المجموعات ---------------- */
// الخصوصية: مين يحق له يشوف الملف الكامل (ومعاه الإحصائيات)؟
// نفسه، أو بينهم محادثة/جروب مشترك، أو صداقة/متابعة في أي اتجاه، أو صاحب الحساب
// فعّل الظهور في الدليل بنفسه. أي حد تاني: 404 — مش 403 — عشان الأرقام ما تبقاش
// مفتاح لتجربة ملفات الناس.
function canSeeFullProfile(viewerId, otherId) {
  if (viewerId === otherId) return true;
  if (q.connectedPair.get(viewerId, otherId, viewerId, otherId, viewerId, otherId)) return true;
  const [a, b] = viewerId < otherId ? [viewerId, otherId] : [otherId, viewerId];
  if (q.friendOne.get(a, b)) return true;
  if (q.isFollowing.get(viewerId, otherId) || q.isFollowing.get(otherId, viewerId)) return true;
  const target = q.userDirectoryOptin.get(otherId);
  return !!(target && target.directory_optin === 1);
}

function membership(convId, userId) {
  const conv = q.conversationById.get(convId);
  if (!conv) return { error: 'المجموعة أو القناة مش موجودة', status: 404 };
  const member = q.memberRow.get(conv.id, userId);
  if (!member) return { error: 'انت مش عضو هنا', status: 403 };
  return {
    conv: conv,
    member: member,
    isOwner: member.role === 'owner',
    canManage: member.role === 'owner' || member.role === 'admin'
  };
}

function convResponse(convId, userId) {
  const row = q.conversationById.get(convId);
  const mine = q.memberRow.get(convId, userId);
  row.role = mine ? mine.role : null;
  return conversationView(row);
}

app.patch('/api/conversations/:id', requireUser, (req, res) => {
  const m = membership(Number(req.params.id), req.user.id);
  if (m.error) return res.status(m.status).json({ error: m.error });
  if (!m.canManage) return res.status(403).json({ error: 'التعديل للمالك أو المشرف بس' });
  const body = req.body || {};
  if (body.name != null) {
    const name = cleanText(body.name, 40);
    if (name.length < 2) return res.status(400).json({ error: 'الاسم قصير جداً' });
    q.setConversationName.run(name, m.conv.id);
  }
  if (body.isPublic != null) {
    if (m.conv.type !== 'channel') return res.status(400).json({ error: 'الظهور في استكشف للقنوات بس' });
    // كان بيقرا m.role (مش موجود) فكان بيرجّع 403 لأي حد، حتى صاحب القناة.
    if (!m.isOwner) return res.status(403).json({ error: 'صاحب القناة بس' });
    db.prepare('UPDATE conversations SET is_public = ? WHERE id = ?').run(body.isPublic ? 1 : 0, m.conv.id);
  }
  if (body.description != null) {
    const desc = cleanText(body.description, 200);
    q.setConversationDescription.run(desc || null, m.conv.id);
  }
  if (body.avatar === null) {
    q.setConversationAvatar.run(null, m.conv.id);
  } else if (body.avatar) {
    const saved = saveImageDataUrl(body.avatar);
    if (!saved) return res.status(400).json({ error: 'الصورة غير مدعومة أو كبيرة (الحد 4 ميجا)' });
    q.setConversationAvatar.run(saved, m.conv.id);
  }
  const view = convResponse(m.conv.id, req.user.id);
  io.to('c:' + m.conv.id).emit('conversation:update', view);
  res.json({ conversation: view });
});

app.post('/api/conversations/:id/members', requireUser, (req, res) => {
  const m = membership(Number(req.params.id), req.user.id);
  if (m.error) return res.status(m.status).json({ error: m.error });
  if (!m.canManage) return res.status(403).json({ error: 'إضافة الأعضاء للمالك أو المشرف بس' });
  const target = q.userById.get(Number((req.body || {}).userId));
  if (!target) return res.status(404).json({ error: 'المستخدم مش موجود' });
  if (q.memberRow.get(m.conv.id, target.id)) return res.status(409).json({ error: 'العضو ده موجود بالفعل' });
  q.addMember.run(m.conv.id, target.id, m.conv.type === 'channel' ? 'reader' : 'member', new Date().toISOString());
  const view = convResponse(m.conv.id, req.user.id);
  io.to('c:' + m.conv.id).emit('conversation:update', view);
  io.to('u:' + target.id).emit('conversation:added', view);
  res.json({ conversation: view });
});

app.delete('/api/conversations/:id/members/:userId', requireUser, (req, res) => {
  const convId = Number(req.params.id);
  const targetId = Number(req.params.userId);
  const m = membership(convId, req.user.id);
  if (m.error) return res.status(m.status).json({ error: m.error });
  const leaving = targetId === req.user.id;
  if (!leaving && !m.canManage) return res.status(403).json({ error: 'الطرد للمالك أو المشرف بس' });
  const target = q.memberRow.get(convId, targetId);
  if (!target) return res.status(404).json({ error: 'العضو مش موجود' });
  if (target.role === 'owner') {
    if (!leaving) return res.status(403).json({ error: 'مش ممكن تطرد المالك' });
    const others = q.conversationMembers.all(convId).filter(function (u) { return u.id !== req.user.id; });
    if (others.length === 0) return res.status(400).json({ error: 'انت آخر عضو، مش ممكن تسيب المجموعة' });
    q.setMemberRole.run('owner', convId, others[0].id);
    db.prepare('UPDATE conversations SET owner_id = ? WHERE id = ?').run(others[0].id, convId);
  }
  q.removeMember.run(convId, targetId);
  const view = convResponse(convId, req.user.id);
  io.to('c:' + convId).emit('conversation:update', view);
  io.to('u:' + targetId).emit('conversation:removed', { id: convId });
  res.json({ ok: true, conversation: leaving ? null : view });
});

app.patch('/api/conversations/:id/members/:userId', requireUser, (req, res) => {
  const m = membership(Number(req.params.id), req.user.id);
  if (m.error) return res.status(m.status).json({ error: m.error });
  if (!m.isOwner) return res.status(403).json({ error: 'تغيير الأدوار للمالك بس' });
  const role = String((req.body || {}).role || '');
  if (['member', 'admin', 'reader'].indexOf(role) === -1) return res.status(400).json({ error: 'الدور غير معروف' });
  const targetId = Number(req.params.userId);
  const target = q.memberRow.get(m.conv.id, targetId);
  if (!target) return res.status(404).json({ error: 'العضو مش موجود' });
  if (target.role === 'owner') return res.status(400).json({ error: 'مش ممكن تغير دور المالك' });
  q.setMemberRole.run(role, m.conv.id, targetId);
  const view = convResponse(m.conv.id, req.user.id);
  io.to('c:' + m.conv.id).emit('conversation:update', view);
  res.json({ conversation: view });
});

/* ---------------- حذف رسالة ---------------- */
app.delete('/api/messages/:id', requireUser, (req, res) => {
  const row = q.messageById.get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'الرسالة مش موجودة' });
  let allowed = row.sender_id === req.user.id;
  if (!allowed && (row.scope === 'group' || row.scope === 'channel') && row.conversation_id) {
    const m = membership(row.conversation_id, req.user.id);
    allowed = !m.error && m.canManage;
  }
  if (!allowed) return res.status(403).json({ error: 'مش مسموح تحذف الرسالة دي' });
  q.softDeleteMessage.run(row.id);
  const payload = { id: row.id, scope: row.scope, conversationId: row.conversation_id, dmUserId: row.dm_user_id, fromId: row.sender_id };
  if (row.scope === 'public') io.to('public').emit('message:delete', payload);
  else if (row.scope === 'dm') {
    io.to('u:' + row.sender_id).emit('message:delete', payload);
    if (row.dm_user_id) io.to('u:' + row.dm_user_id).emit('message:delete', payload);
  } else io.to('c:' + row.conversation_id).emit('message:delete', payload);
  res.json({ ok: true, id: row.id });
});

/* ---------------- هوية المجموعة والانضمام ---------------- */
function normalizeUsername(raw) {
  return String(raw == null ? '' : raw).trim().toLowerCase().replace(/^@/, '').replace(/[^a-z0-9_]/g, '');
}

app.post('/api/conversations/:id/username', requireUser, (req, res) => {
  const m = membership(Number(req.params.id), req.user.id);
  if (m.error) return res.status(m.status).json({ error: m.error });
  if (!m.isOwner) return res.status(403).json({ error: 'اسم المجموعة للمالك بس' });
  const username = normalizeUsername((req.body || {}).username);
  if (username.length < 3) return res.status(400).json({ error: 'الاسم لازم 3 حروف إنجليزي/أرقام على الأقل' });
  const taken = q.conversationByUsername.get(username);
  if (taken && taken.id !== m.conv.id) return res.status(409).json({ error: 'الاسم ده محجوز لمجموعة تانية' });
  q.setConversationUsername.run(username, m.conv.id);
  res.json({ conversation: convResponse(m.conv.id, req.user.id) });
});

app.post('/api/conversations/:id/lock', requireUser, (req, res) => {
  const m = membership(Number(req.params.id), req.user.id);
  if (m.error) return res.status(m.status).json({ error: m.error });
  if (!m.canManage) return res.status(403).json({ error: 'القفل للمالك أو المشرف بس' });
  const locked = !!(req.body || {}).locked;
  q.setConversationLocked.run(locked ? 1 : 0, m.conv.id);
  const view = convResponse(m.conv.id, req.user.id);
  io.to('c:' + m.conv.id).emit('conversation:update', view);
  res.json({ conversation: view });
});

app.post('/api/conversations/:id/transfer', requireUser, (req, res) => {
  const m = membership(Number(req.params.id), req.user.id);
  if (m.error) return res.status(m.status).json({ error: m.error });
  if (!m.isOwner) return res.status(403).json({ error: 'نقل الملكية للمالك بس' });
  const targetId = Number((req.body || {}).userId);
  const target = q.memberRow.get(m.conv.id, targetId);
  if (!target) return res.status(404).json({ error: 'العضو مش موجود' });
  q.setMemberRole.run('owner', m.conv.id, targetId);
  q.setMemberRole.run('admin', m.conv.id, req.user.id);
  q.setConversationOwner.run(targetId, m.conv.id);
  const view = convResponse(m.conv.id, req.user.id);
  io.to('c:' + m.conv.id).emit('conversation:update', view);
  res.json({ conversation: view });
});

app.delete('/api/conversations/:id', requireUser, (req, res) => {
  const m = membership(Number(req.params.id), req.user.id);
  if (m.error) return res.status(m.status).json({ error: m.error });
  if (!m.isOwner) return res.status(403).json({ error: 'حذف المجموعة للمالك بس' });
  io.to('c:' + m.conv.id).emit('conversation:removed', { id: m.conv.id });
  q.deleteConversationMessages.run(m.conv.id);
  q.deleteConversationMembers.run(m.conv.id);
  q.deleteConversation.run(m.conv.id);
  res.json({ ok: true, id: m.conv.id });
});

app.get('/api/groups/find', requireUser, (req, res) => {
  const raw = String(req.query.q || '');
  const username = normalizeUsername(raw);
  let conv = username ? q.conversationByUsername.get(username) : null;
  if (!conv) {
    const token = raw.split('/').filter(Boolean).pop() || '';
    if (token) conv = q.conversationByInvite.get(token);
  }
  if (!conv) return res.status(404).json({ error: 'مفيش مجموعة بالاسم أو اللينك ده' });
  const members = q.conversationMembers.all(conv.id);
  res.json({
    conversation: {
      id: conv.id,
      type: conv.type,
      name: conv.name,
      username: conv.username || null,
      avatar: conv.avatar || null,
      memberCount: members.length,
      joined: !!q.memberRow.get(conv.id, req.user.id)
    }
  });
});

app.post('/api/join', requireUser, (req, res) => {
  const raw = String((req.body || {}).q || '');
  const username = normalizeUsername(raw);
  let conv = username ? q.conversationByUsername.get(username) : null;
  if (!conv) {
    const token = raw.split('/').filter(Boolean).pop() || '';
    if (token) conv = q.conversationByInvite.get(token);
  }
  if (!conv) return res.status(404).json({ error: 'مفيش مجموعة بالاسم أو اللينك ده' });
  if (!q.memberRow.get(conv.id, req.user.id)) {
    q.addMember.run(conv.id, req.user.id, conv.type === 'channel' ? 'reader' : 'member', new Date().toISOString());
  }
  res.json({ conversation: convResponse(conv.id, req.user.id) });
});

/* ---------------- القراءة والتقييمات ---------------- */
app.post('/api/read', requireUser, (req, res) => {
  const key = String((req.body || {}).key || '').slice(0, 64);
  const lastId = Number((req.body || {}).lastId || 0) || 0;
  if (!key) return res.status(400).json({ error: 'مفتاح المحادثة مطلوب' });
  const nowIso = new Date().toISOString();
  q.upsertRead.run(key, req.user.id, lastId, nowIso);
  // The per-message marks the sender's ticks are drawn from.
  try {
    if (key.indexOf('dm:') === 0) {
      const peer = Number(key.slice(3)) || 0;
      if (peer) q.markReadDm.run(nowIso, nowIso, req.user.id, peer, lastId > 0 ? lastId : Number.MAX_SAFE_INTEGER);
    } else if (key.indexOf('group:') === 0 || key.indexOf('channel:') === 0) {
      const convId = Number(key.split(':')[1]) || 0;
      const scope = key.split(':')[0];
      if (convId) q.markReadConv.run(nowIso, nowIso, scope, convId, req.user.id, lastId > 0 ? lastId : Number.MAX_SAFE_INTEGER);
    }
  } catch (e) {}
  // Tell the other side of this chat that it has been read, so the sender's
  // ticks turn without waiting for a refresh.
  const payload = { key: key, by: req.user.id, lastId: lastId, at: nowIso };
  try {
    if (key === 'public') {
      io.to('public').emit('message:read', payload);
    } else if (key.indexOf('dm:') === 0) {
      io.to('u:' + key.slice(3)).emit('message:read', payload);
    } else if (key.indexOf('group:') === 0 || key.indexOf('channel:') === 0) {
      io.to('c:' + key.split(':')[1]).emit('message:read', payload);
    }
  } catch (e) {}
  res.json({ ok: true });
});

app.get('/api/reads', requireUser, (req, res) => {
  const out = {};
  q.readsFor.all().forEach(function (row) {
    if (!out[row.chat_key]) out[row.chat_key] = {};
    out[row.chat_key][row.user_id] = row.last_id;
  });
  res.json({ reads: out });
});

app.post('/api/messages/:id/react', requireUser, (req, res) => {
  const row = q.messageById.get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'الرسالة مش موجودة' });
  const emoji = String((req.body || {}).emoji || '').slice(0, 8);
  if (!emoji) {
    q.clearReaction.run(row.id, req.user.id);
  } else {
    q.setReaction.run(row.id, req.user.id, emoji, new Date().toISOString());
  }
  const payload = { id: row.id, reactions: q.messageReactions.all(row.id).map(function (r) {
    return { emoji: r.emoji, userId: r.user_id, username: r.username };
  }) };
  if (row.scope === 'public') io.to('public').emit('message:reaction', payload);
  else if (row.scope === 'dm') {
    io.to('u:' + row.sender_id).emit('message:reaction', payload);
    if (row.dm_user_id) io.to('u:' + row.dm_user_id).emit('message:reaction', payload);
  } else io.to('c:' + row.conversation_id).emit('message:reaction', payload);
  res.json(payload);
});

/* ---------------- بوت الصوت (songbot) — للمالك بس ---------------- */
// البوت بيشتغل كعملية منفصلة تحت المشرف (supervise.js). من هنا بنكتب
// إعداداته مرة واحدة (أرقام التليفون مش بتتحط في الريبو) وبنقرا كود الربط.
function songbotTokenOk(req) {
  const token = process.env.APK_TOKEN || '';
  return !!token && String(req.headers['x-apk-token'] || '') === token;
}

function songbotDir() {
  return path.join(DATA_DIR, 'songbot');
}

app.post('/api/songbot/config', express.json({ limit: '4kb' }), function (req, res) {
  if (!songbotTokenOk(req)) return res.status(403).json({ error: 'forbidden' });
  const body = req.body || {};
  const pair = String(body.pairPhone || '').replace(/\D/g, '');
  const owner = String(body.ownerNumber || '').replace(/\D/g, '');
  if (pair.length < 8 || owner.length < 8) return res.status(400).json({ error: 'أرقام ناقصة', code: 'BAD_NUMBERS' });
  try {
    const dir = songbotDir();
    fs.mkdirSync(path.join(dir, 'session'), { recursive: true });
    const file = path.join(dir, 'env.json');
    fs.writeFileSync(file, JSON.stringify({ PAIR_PHONE: pair, OWNER_NUMBER: owner }, null, 1), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'start.flag'), new Date().toISOString());
    return res.json({ ok: true, started: 'pending', dir });
  } catch (e) {
    return res.status(500).json({ error: 'مش قادر أكتب إعدادات البوت', code: 'WRITE_FAILED' });
  }
});

app.get('/api/songbot/status', function (req, res) {
  if (!songbotTokenOk(req)) return res.status(403).json({ error: 'forbidden' });
  const dir = songbotDir();
  let pairing = null;
  let configured = false;
  let log = '';
  try { pairing = fs.readFileSync(path.join(dir, 'session', 'pairing.txt'), 'utf8').trim(); } catch (_) {}
  try { configured = fs.existsSync(path.join(dir, 'env.json')) || fs.existsSync(path.join(dir, 'start.flag')); } catch (_) {}
  try {
    const text = fs.readFileSync(path.join(dir, 'bot.log'), 'utf8');
    log = text.slice(-2500);
  } catch (_) {}
  res.json({ configured: configured, pairing: pairing, log: log });
});

// كوكيز التحميل: بتتحط من بره (مش في الريبو). ملف Netscape نص عادي.
app.post('/api/songbot/cookies', express.text({ type: '*/*', limit: '2mb' }), function (req, res) {
  if (!songbotTokenOk(req)) return res.status(403).json({ error: 'forbidden' });
  const body = typeof req.body === 'string' ? req.body : '';
  if (!body || body.length < 20) return res.status(400).json({ error: 'الملف فاضي', code: 'EMPTY' });
  if (!/Netscape|# HTTP Cookie File|\t/.test(body)) return res.status(400).json({ error: 'ده مش ملف كوكيز Netscape', code: 'BAD_FORMAT' });
  try {
    const dir = songbotDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'cookies.txt');
    fs.writeFileSync(file, body, { mode: 0o600 });
    return res.json({ ok: true, bytes: body.length, path: file });
  } catch (e) {
    return res.status(500).json({ error: 'مش قادر أكتب الملف', code: 'WRITE_FAILED' });
  }
});

app.get('/api/songbot/cookies', function (req, res) {
  if (!songbotTokenOk(req)) return res.status(403).json({ error: 'forbidden' });
  const file = path.join(songbotDir(), 'cookies.txt');
  try {
    const st = fs.statSync(file);
    return res.json({ present: st.size > 0, bytes: st.size, path: file });
  } catch (_) {
    return res.json({ present: false, bytes: 0, path: file });
  }
});

app.get('/api/songbot/pairing', function (req, res) {
  if (!songbotTokenOk(req)) return res.status(403).json({ error: 'forbidden' });
  try {
    const pairing = fs.readFileSync(path.join(songbotDir(), 'session', 'pairing.txt'), 'utf8').trim();
    return res.json({ pairing: pairing });
  } catch (_) {
    return res.status(404).json({ error: 'لسه مفيش كود', code: 'NO_CODE' });
  }
});

/* ---------------- تحديث ملف التطبيق ---------------- */
app.post('/api/app-apk', (req, res) => {
  const token = process.env.APK_TOKEN;
  const variant = String((req.query && req.query.variant) || '') === 'test' ? 'test' : 'main';
  const targetName = variant === 'test' ? 'arabchat-test.apk' : 'app.apk';
  if (!token) return res.status(404).json({ error: 'not found' });
  if (String(req.headers['x-apk-token'] || '') !== token) return res.status(403).json({ error: 'forbidden' });
  const chunks = [];
  let size = 0;
  let aborted = false;
  req.on('data', function (c) {
    size += c.length;
    if (size > 60 * 1024 * 1024) { aborted = true; req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', function () {
    if (aborted) return;
    const buf = Buffer.concat(chunks);
    if (buf.length < 1024) return res.status(400).json({ error: 'empty' });
    const tmp = path.join(DATA_DIR, targetName + '.tmp');
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, path.join(DATA_DIR, targetName));
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    res.json({ ok: true, bytes: buf.length, sha256: sha });
  });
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
  // Deleting an old status can trip a foreign key on its views, which used to
  // take the whole feed down with a 500. Clean the views first, and never let
  // the cleanup fail the request.
  try {
    q.deleteOldStatuses.run(cutoff);
  } catch (e) {
    try { db.prepare('DELETE FROM status_views WHERE status_id NOT IN (SELECT id FROM statuses)').run(); } catch (e2) {}
  }
  // Statuses come only from people this account already knows. Wrapped so a
  // failure here can never take the whole feed down with a 500.
  const known = new Set([req.user.id]);
  try {
    q.listKnownUsers.all(req.user.id, req.user.id, req.user.id, req.user.id)
      .forEach(function (u) { known.add(u.id); });
  } catch (e) {}
  let rows = [];
  try {
    rows = q.activeStatuses.all(cutoff).filter(function (r) { return known.has(r.user_id); });
  } catch (e) {
    rows = [];
  }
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

/* ---------------- المكالمات الصوتية ---------------- */
// Ring state lives in memory. A ringing call that nobody answers, rejects or
// hangs up must not block the caller forever, so it expires.
const calls = new Map();
const callLog = [];
const CALL_RING_MS = 45000;
const CALL_MAX_MS = 4 * 60 * 60 * 1000;

function rememberCall(entry) {
  callLog.push(entry);
  if (callLog.length > 60) callLog.shift();
}

function otherSide(call, uid) {
  return call.from === uid ? call.to : call.from;
}

// تسجيل نهاية مكالمة في سجل المكالمات. بيتنادى من كل مسار بينهي مكالمة
// (تعليق، رفض، مهلة، قطع اتصال). المدة من لحظة القبول، ولو ما اتقبلتش تبقى صفر.
function recordCallEnd(call, result) {
  if (!call || call.logged) return;
  call.logged = true;
  const endedAt = new Date();
  const seconds = call.acceptedAt ? Math.max(0, Math.round((endedAt.getTime() - call.acceptedAt) / 1000)) : 0;
  try {
    q.logCall.run(
      call.id, call.from, call.to,
      new Date(call.startedAt).toISOString(),
      call.acceptedAt ? new Date(call.acceptedAt).toISOString() : null,
      endedAt.toISOString(), seconds, result || (call.acceptedAt ? 'ended' : 'missed')
    );
  } catch (e) {}
}

function sweepCalls() {
  const now = Date.now();
  for (const c of Array.from(calls.values())) {
    if (c.state === 'ended') { calls.delete(c.id); continue; }
    const age = now - c.startedAt;
    if (c.state === 'ringing' && age > CALL_RING_MS) {
      calls.delete(c.id);
      c.state = 'ended';
      io.to('u:' + c.from).emit('call:ended', { callId: c.id, reason: 'no-answer' });
      io.to('u:' + c.to).emit('call:ended', { callId: c.id, reason: 'missed' });
      recordCallEnd(c, 'no-answer');
      rememberCall({ at: new Date().toISOString(), from: c.from, to: c.to, callId: c.id, result: 'no-answer' });
    } else if (c.state === 'active' && age > CALL_MAX_MS) {
      calls.delete(c.id);
      c.state = 'ended';
      io.to('u:' + c.from).emit('call:ended', { callId: c.id, reason: 'timeout' });
      io.to('u:' + c.to).emit('call:ended', { callId: c.id, reason: 'timeout' });
    }
  }
}
setInterval(sweepCalls, 15000);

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
  const presenceRoom = 'u:' + socket.user.id;
  if (!io.sockets.adapter.rooms.get(presenceRoom) || io.sockets.adapter.rooms.get(presenceRoom).size <= 1) {
    io.emit('presence:update', { userId: socket.user.id, online: true });
  }
  socket.on('disconnect', function () {
    // A closed socket is not typing, recording, or in a call any more.
    presence.delete(socket.user.id);
    const room = io.sockets.adapter.rooms.get(presenceRoom);
    if (!room || room.size === 0) {
      try { q.setUserSeen.run(new Date().toISOString(), socket.user.id); } catch (e) {}
      io.emit('presence:update', { userId: socket.user.id, online: false, last_seen: new Date().toISOString() });
    }
  });
  q.myConversations.all(socket.user.id).forEach(function (conv) { socket.join('c:' + conv.id); });

  // جهازه بقى موصول: كل اللي مستني وصول بيتعلم دلوقتي، والمرسل بياخد العلامتين
  // من غير ما المستلم يفتح المحادثة.
  try { deliverDmTo(socket.user.id); deliverConvsTo(socket.user.id); } catch (e) {}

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
    deliverIfConnected(message);
    const freshRow = q.messageById.get(message.id);
    ack({ message: freshRow ? serializeMessage(freshRow) : message });
  });

  // One presence field instead of four ad-hoc features. A client sets a state
  // with an expiry; the server keeps it, forwards it only to people who have a
  // chat with this user, and drops it by itself so a killed app cannot leave
  // someone "typing" forever.
  const PRESENCE_TTL = { typing: 6000, recording: 45000, in_call: 0, idle: 0 };

  function setPresence(userId, scope, id, state) {
    const ttl = PRESENCE_TTL[state] == null ? 6000 : PRESENCE_TTL[state];
    if (state === 'idle') {
      presence.delete(userId);
    } else {
      presence.set(userId, { state: state, until: ttl ? Date.now() + ttl : 0 });
    }
    const from = { id: userId };
    const payload = { scope: scope, state: state, from: from };
    if (scope === 'public') {
      io.to('public').emit('presence', payload);
      return;
    }
    if (scope === 'dm') {
      const other = q.userById.get(id);
      if (!other || other.id === userId) return;
      payload.dmUserId = other.id;
      io.to('u:' + other.id).emit('presence', payload);
      io.to('u:' + userId).emit('presence', payload);
      return;
    }
    if (scope === 'group' || scope === 'channel') {
      if (!q.memberRow.get(id, userId)) return;
      payload.conversationId = id;
      io.to('c:' + id).emit('presence', payload);
    }
  }

  socket.on('presence', function (payload) {
    const scope = String((payload && payload.scope) || 'public');
    const id = Number(payload && payload.id) || 0;
    const state = String((payload && payload.state) || 'idle');
    if (['typing', 'recording', 'in_call', 'idle'].indexOf(state) === -1) return;
    setPresence(socket.user.id, scope, id, state);
  });

  // kept for older clients: a bare typing ping is just the typing state
  socket.on('typing', function (payload) {
    const scope = String((payload && payload.scope) || 'public');
    const id = Number(payload && payload.id) || 0;
    setPresence(socket.user.id, scope, id, 'typing');
  });

  socket.on('conversation:join', function (payload, ack) {
    const conv = q.conversationById.get(Number(payload && payload.id));
    if (!conv) return typeof ack === 'function' && ack({ error: 'مش موجود' });
    if (!q.memberRow.get(conv.id, socket.user.id)) return typeof ack === 'function' && ack({ error: 'انت مش عضو هنا' });
    socket.join('c:' + conv.id);
    if (typeof ack === 'function') ack({ ok: true });
  });

  // إنهاء مكالمة وتسجيلها: المدة من لحظة القبول لحد دلوقتي. أي مسار بينهي
  // مكالمة (hangup / reject / مهلة / قطع اتصال) لازم يعدي من هنا.
  function closeCall(call, result) {
    if (!call || call.closed) return;
    call.closed = true;
    call.state = 'ended';
    calls.delete(call.id);
    recordCallEnd(call, result);
  }

  socket.on('call:invite', function (payload, ack) {
    try {
      q.bumpCalls.run(socket.user.id);
      addUserEvent(socket.user.id, 'first_call', '1');
      addXp(socket.user.id, XP_CALL);
    } catch (e) {}
    try {
      const targetId = Number((payload || {}).to) || 0;
      const refused = targetId ? callReachError(socket.data.userId || 0, targetId) : null;
      if (refused) {
        if (typeof ack === 'function') ack({ error: refused, code: 'refused' });
        return;
      }
    } catch (e) {}
    if (typeof ack !== 'function') ack = function () {};
    const to = Number(payload && payload.to) || 0;
    const target = q.userById.get(to);
    if (!target) {
      rememberCall({ at: new Date().toISOString(), from: socket.user.id, to: to, result: 'unknown-user' });
      return ack({ error: 'المستخدم مش موجود', code: 'unknown-user' });
    }
    if (to === socket.user.id) {
      rememberCall({ at: new Date().toISOString(), from: socket.user.id, to: to, result: 'self' });
      return ack({ error: 'مش ممكن تكلم نفسك', code: 'self' });
    }
    const now = Date.now();
    for (const c of Array.from(calls.values())) {
      if (c.state !== 'ended' && (c.from === socket.user.id || c.to === socket.user.id)) {
        if (c.state === 'ringing' && now - c.startedAt > CALL_RING_MS) {
          calls.delete(c.id);
          c.state = 'ended';
          continue;
        }
        rememberCall({ at: new Date().toISOString(), from: socket.user.id, to: to, result: 'busy' });
        return ack({ error: 'فيه مكالمة شغالة بالفعل', code: 'busy' });
      }
    }
    const callId = 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
    const call = {
      id: callId,
      from: socket.user.id,
      fromName: socket.user.username,
      to: to,
      toName: target.username,
      state: 'ringing',
      startedAt: now,
    };
    calls.set(callId, call);
    const room = io.sockets.adapter.rooms.get('u:' + to);
    const targetSockets = room ? room.size : 0;
    io.to('u:' + to).emit('call:incoming', { callId: callId, from: call.from, fromName: call.fromName });
    rememberCall({ at: new Date().toISOString(), from: call.from, to: to, callId: callId, targetSockets: targetSockets, result: 'ringing' });
    console.log('[call:invite] from=' + call.from + ' to=' + to + ' targetSockets=' + targetSockets + ' callId=' + callId);
    ack({ callId: callId, targetSockets: targetSockets });
  });

  socket.on('call:accept', function (payload) {
    const call = calls.get(String(payload && payload.callId));
    if (!call || call.state === 'ended') return;
    if (call.to !== socket.user.id) return;
    call.state = 'active';
    call.acceptedAt = Date.now();
    io.to('u:' + call.from).emit('call:accepted', { callId: call.id });
    rememberCall({ at: new Date().toISOString(), from: call.from, to: call.to, callId: call.id, result: 'accepted' });
  });

  socket.on('call:reject', function (payload) {
    const call = calls.get(String(payload && payload.callId));
    if (!call || call.state === 'ended') return;
    if (call.to !== socket.user.id && call.from !== socket.user.id) return;
    io.to('u:' + otherSide(call, socket.user.id)).emit('call:rejected', { callId: call.id });
    closeCall(call, 'rejected');
  });

  socket.on('call:hangup', function (payload) {
    const call = calls.get(String(payload && payload.callId));
    if (!call) return;
    io.to('u:' + otherSide(call, socket.user.id)).emit('call:ended', { callId: call.id });
    closeCall(call, call.acceptedAt ? 'ended' : 'cancelled');
  });

  socket.on('call:signal', function (payload) {
    const call = calls.get(String(payload && payload.callId));
    if (!call || call.state === 'ended') return;
    if (call.from !== socket.user.id && call.to !== socket.user.id) return;
    io.to('u:' + otherSide(call, socket.user.id)).emit('call:signal', {
      callId: call.id,
      data: payload && payload.data,
    });
  });

  socket.on('disconnect', function () {
    for (const call of Array.from(calls.values())) {
      if (call.from !== socket.user.id && call.to !== socket.user.id) continue;
      calls.delete(call.id);
      call.state = 'ended';
      io.to('u:' + otherSide(call, socket.user.id)).emit('call:ended', { callId: call.id });
      recordCallEnd(call, call.acceptedAt ? 'disconnected' : 'cancelled');
    }
  });
});

/* ---------------- إشارات المكالمات عبر HTTP ---------------- */
// The app's socket has never managed to connect on some networks, so the ring and
// the WebRTC signalling also travel over plain HTTP: the caller posts an invite,
// both sides poll for events, and the same call map is used underneath.
const callEvents = new Map(); // userId -> [{n, event, data}]
let callEventSeq = 0;

function pushCallEvent(userId, event, data) {
  const list = callEvents.get(userId) || [];
  callEventSeq += 1;
  list.push({ n: callEventSeq, event: event, data: data });
  if (list.length > 40) list.shift();
  callEvents.set(userId, list);
  io.to('u:' + userId).emit(event, data);
}

app.post('/api/call/invite', requireUser, (req, res) => {
  const to = Number(req.body && req.body.to) || 0;
  const target = q.userById.get(to);
  if (!target) return res.status(404).json({ error: 'المستخدم مش موجود', code: 'unknown-user' });
  if (to === req.user.id) return res.status(400).json({ error: 'مش ممكن تكلم نفسك', code: 'self' });
  const callRefused = callReachError(req.user.id, to);
  if (callRefused) {
    return res.status(403).json({ error: callRefused, code: 'refused' });
  }
  const now = Date.now();
  for (const c of Array.from(calls.values())) {
    if (c.state !== 'ended' && (c.from === req.user.id || c.to === req.user.id)) {
      if (c.state === 'ringing' && now - c.startedAt > CALL_RING_MS) {
        calls.delete(c.id);
        c.state = 'ended';
        continue;
      }
      return res.status(409).json({ error: 'فيه مكالمة شغالة بالفعل', code: 'busy' });
    }
  }
  const callId = 'c-' + now.toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  const call = { id: callId, from: req.user.id, fromName: req.user.username, to: to, toName: target.username, state: 'ringing', startedAt: now };
  calls.set(callId, call);
  const room = io.sockets.adapter.rooms.get('u:' + to);
  const targetSockets = room ? room.size : 0;
  pushCallEvent(to, 'call:incoming', { callId: callId, from: call.from, fromName: call.fromName });
  rememberCall({ at: new Date().toISOString(), from: call.from, to: to, callId: callId, targetSockets: targetSockets, result: 'ringing-http' });
  res.json({ callId: callId, targetSockets: targetSockets, toName: target.username });
});

app.get('/api/call/events', requireUser, (req, res) => {
  const since = Number(req.query && req.query.since) || 0;
  const list = (callEvents.get(req.user.id) || []).filter(function (e) { return e.n > since; });
  res.json({ events: list, now: callEventSeq });
});

function callAction(kind, req, res) {
  const call = calls.get(String(req.body && req.body.callId));
  if (!call) return res.status(404).json({ error: 'المكالمة مش موجودة', code: 'gone' });
  if (call.from !== req.user.id && call.to !== req.user.id) return res.status(403).json({ error: 'مش من حقك', code: 'forbidden' });
  const other = call.from === req.user.id ? call.to : call.from;
  if (kind === 'accept') {
    if (call.to !== req.user.id) return res.status(403).json({ error: 'مش من حقك', code: 'forbidden' });
    call.state = 'active';
    call.acceptedAt = Date.now();
    pushCallEvent(other, 'call:accepted', { callId: call.id });
  } else if (kind === 'reject') {
    calls.delete(call.id);
    call.state = 'ended';
    pushCallEvent(other, 'call:rejected', { callId: call.id });
    recordCallEnd(call, 'rejected');
  } else if (kind === 'hangup') {
    calls.delete(call.id);
    call.state = 'ended';
    pushCallEvent(other, 'call:ended', { callId: call.id, reason: 'hangup' });
    recordCallEnd(call, call.acceptedAt ? 'ended' : 'cancelled');
  } else if (kind === 'signal') {
    if (call.state === 'ended') return res.status(409).json({ error: 'المكالمة خلصت', code: 'ended' });
    pushCallEvent(other, 'call:signal', { callId: call.id, data: req.body && req.body.data });
  }
  res.json({ ok: true });
}

app.post('/api/call/accept', requireUser, function (req, res) { callAction('accept', req, res); });
app.post('/api/call/reject', requireUser, function (req, res) { callAction('reject', req, res); });
app.post('/api/call/hangup', requireUser, function (req, res) { callAction('hangup', req, res); });
app.post('/api/call/signal', requireUser, function (req, res) { callAction('signal', req, res); });

/* ---------------- تسجيل الدخول بجوجل ---------------- */
// The client id is public; the secret stays in the service environment and never
// ships with the app. Without both, the routes answer 503 instead of half-working.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const PUBLIC_BASE = (process.env.PUBLIC_BASE_URL || 'https://arab-chat.song-dev.my.id').replace(/\/$/, '');
const GOOGLE_REDIRECT = process.env.GOOGLE_REDIRECT_URI || (PUBLIC_BASE + '/auth/google/callback');

app.get('/auth/google', (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    return res.status(503).type('text/plain; charset=utf-8').send('تسجيل الدخول بجوجل لسه مش متفعّل على السيرفر');
  }
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_REDIRECT,
    response_type: 'code',
    scope: 'openid email profile',
    prompt: 'select_account'
  });
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + params.toString());
});

app.get('/auth/google/callback', async (req, res) => {
  const fail = (msg) => res.status(400).type('text/plain; charset=utf-8').send(msg);
  try {
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.status(503).type('text/plain; charset=utf-8').send('تسجيل الدخول بجوجل لسه مش متفعّل على السيرفر');
    const code = String((req.query && req.query.code) || '');
    if (!code) return fail('الكود مش موجود');
    const body = new URLSearchParams({
      code: code,
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      redirect_uri: GOOGLE_REDIRECT,
      grant_type: 'authorization_code'
    });
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    const tok = await r.json().catch(function () { return {}; });
    if (!r.ok || !tok.id_token) return fail('جوجل رفض التحقق');
    const claims = JSON.parse(Buffer.from(String(tok.id_token).split('.')[1], 'base64').toString('utf8'));
    const email = String(claims.email || '').toLowerCase();
    if (!email) return fail('مفيش إيميل في حساب جوجل');
    if (claims.email_verified === false) return fail('الإيميل مش متأكد عند جوجل');

    let user = q.userByEmail.get(email);
    if (!user) {
      // A stable, readable username from the email local part, made unique.
      const base = (email.split('@')[0] || 'user').replace(/[^\p{L}\p{N}_.-]/gu, '').slice(0, 20) || 'user';
      let name = base;
      let n = 1;
      while (q.userByName.get(name.toLowerCase())) { n += 1; name = base + n; }
      const info = q.insertUser.run(name, name.toLowerCase(), hashPassword(crypto.randomBytes(24).toString('hex')), new Date().toISOString(), name);
      const id = Number(info.lastInsertRowid);
      q.setUserEmail.run(email, id);
      user = q.userById.get(id);
      if (claims.name) {
        try { db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(String(claims.name).slice(0, 40), id); } catch (e) {}
      }
    } else if (!user) {
      return fail('تعذر إنشاء الحساب');
    }
    const sid = makeSession(user.id);
    res.setHeader('Set-Cookie', cookieForSession(sid, isSecure(req)));
    // The app cannot read the browser's cookie, so the same session token also
    // travels back on the app's own link: the phone catches it and signs in.
    res.redirect(PUBLIC_BASE + '/auth/done?sid=' + encodeURIComponent(sid));
  } catch (e) {
    return fail('حصلت مشكلة في تسجيل الدخول بجوجل');
  }
});

/* ---------------- تسجيل الدخول بجوجل من داخل التطبيق ----------------
   The app's own account sheet (Credential Manager) hands back a Google ID token.
   Verify it against Google's published keys with the audience of this build's
   Android client, then hand back the same session the app already uses. */
const GOOGLE_ANDROID_CLIENT_IDS = String(
  process.env.GOOGLE_ANDROID_CLIENT_IDS ||
  '96187038474-1v5tg2kbraqoi7ntarhr0srev4n5gkee.apps.googleusercontent.com,' +
  '96187038474-vb36nm0e7iup54o2tq0dalm0tseona33.apps.googleusercontent.com,' +
  '96187038474-sctqpu7d4mmchqhu888gpagvmrtafpqe.apps.googleusercontent.com'
).split(',').map(function (v) { return v.trim(); }).filter(Boolean);

let googleKeysCache = { at: 0, keys: [] };

async function googleKeys() {
  if (googleKeysCache.keys.length && Date.now() - googleKeysCache.at < 3600 * 1000) return googleKeysCache.keys;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  const j = await r.json().catch(function () { return {}; });
  googleKeysCache = { at: Date.now(), keys: Array.isArray(j.keys) ? j.keys : [] };
  return googleKeysCache.keys;
}

function b64urlToBuffer(part) {
  return Buffer.from(String(part).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

async function verifyGoogleIdToken(idToken) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('bad token');
  const header = JSON.parse(b64urlToBuffer(parts[0]).toString('utf8'));
  if (header.alg !== 'RS256') throw new Error('bad alg');
  const keys = await googleKeys();
  const jwk = keys.find(function (k) { return k.kid === header.kid; });
  if (!jwk) throw new Error('unknown key');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const signed = Buffer.from(parts[0] + '.' + parts[1]);
  if (!crypto.verify('RSA-SHA256', signed, key, b64urlToBuffer(parts[2]))) throw new Error('bad signature');
  const claims = JSON.parse(b64urlToBuffer(parts[1]).toString('utf8'));
  if (claims.iss !== 'accounts.google.com' && claims.iss !== 'https://accounts.google.com') throw new Error('bad issuer');
  if (GOOGLE_ANDROID_CLIENT_IDS.indexOf(String(claims.aud)) === -1) throw new Error('bad audience');
  if (Number(claims.exp) * 1000 < Date.now()) throw new Error('expired');
  if (claims.email_verified === false) throw new Error('email not verified');
  return claims;
}

app.post('/api/auth/google-token', async function (req, res) {
  try {
    const idToken = String((req.body || {}).idToken || '');
    if (!idToken) return res.status(400).json({ error: 'التوكن مش موجود' });
    const claims = await verifyGoogleIdToken(idToken);
    const email = String(claims.email || '').toLowerCase();
    if (!email) return res.status(400).json({ error: 'مفيش إيميل في حساب جوجل' });
    let user = q.userByEmail.get(email);
    if (!user) {
      const base = (email.split('@')[0] || 'user').replace(/[^\p{L}\p{N}_.-]/gu, '').slice(0, 20) || 'user';
      let name = base;
      let n = 1;
      while (q.userByName.get(name.toLowerCase())) { n += 1; name = base + n; }
      const info = q.insertUser.run(name, name.toLowerCase(), hashPassword(crypto.randomBytes(24).toString('hex')), new Date().toISOString(), name);
      const id = Number(info.lastInsertRowid);
      q.setUserEmail.run(email, id);
      user = q.userById.get(id);
      if (claims.name && user) {
        try { db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(String(claims.name).slice(0, 40), id); } catch (e) {}
      }
    }
    if (!user) return res.status(500).json({ error: 'تعذر إنشاء الحساب' });
    const sid = makeSession(user.id);
    res.setHeader('Set-Cookie', cookieForSession(sid, isSecure(req)));
    return res.json({
      sid: sid,
      user: { id: user.id, username: user.username, avatar: user.avatar || null, verified: !!user.verified }
    });
  } catch (e) {
    return res.status(401).json({ error: 'جوجل رفض التحقق' });
  }
});

app.get('/auth/done', (req, res) => {
  res.type('text/html; charset=utf-8').send(
    '<!doctype html><html dir="rtl" lang="ar"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<body style="margin:0;background:#08070B;color:#F5F2F8;font-family:system-ui,sans-serif;display:flex;' +
    'align-items:center;justify-content:center;height:100vh;text-align:center">' +
    '<div><div style="font-size:20px;font-weight:700;margin-bottom:8px">تم تسجيل الدخول</div>' +
    '<div style="color:#96909F;font-size:14px">ارجع لتطبيق عرب شات، هيقولك تمام.</div></div></body></html>');
});

/* ---------------- تحميل تطبيق الأندرويد ---------------- */
const APP_APK = path.join(DATA_DIR, 'app.apk');
app.get('/app.apk', function (req, res) {
  if (!fs.existsSync(APP_APK)) return res.status(404).json({ error: 'ملف التطبيق مش موجود' });
  const size = fs.statSync(APP_APK).size;
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', 'attachment; filename="arabchat-2.4.0.apk"'); // build 2.4.0 native UI
  res.setHeader('Content-Length', String(size));
  res.setHeader('Cache-Control', 'no-store');
  fs.createReadStream(APP_APK).pipe(res);
});

app.get('/healthz', function (req, res) { res.json({ ok: true }); });

/* ---------------- صفحة الدعوة على الويب ---------------- */
function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function invitePage(opts) {
  const { title, body } = opts;
  return '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + esc(title) + '</title><style>' +
    '*{box-sizing:border-box}body{margin:0;background:#fff;color:#111;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Tahoma,Arial,sans-serif}' +
    '.wrap{max-width:460px;margin:0 auto;padding:28px 20px 40px}' +
    '.logo{font-weight:800;font-size:15px;letter-spacing:.2px;color:#111;margin-bottom:26px}' +
    '.card{border:1px solid #e6e6e6;border-radius:20px;padding:22px;text-align:center}' +
    '.avatar{width:88px;height:88px;border-radius:50%;background:#f0f0f0;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;font-size:34px;font-weight:700;color:#111;overflow:hidden}' +
    '.avatar img{width:100%;height:100%;object-fit:cover}' +
    'h1{font-size:21px;margin:0 0 6px}.meta{color:#6e6e6e;font-size:13px;margin:0 0 4px}' +
    '.handle{color:#111;font-size:13px;direction:ltr;display:inline-block;margin-bottom:14px}' +
    'button,.btn{display:block;width:100%;border:0;border-radius:14px;padding:14px;font-size:15px;font-weight:700;font-family:inherit;cursor:pointer;text-decoration:none;text-align:center}' +
    '.primary{background:#111;color:#fff;margin-top:8px}.ghost{background:#f2f2f2;color:#111;margin-top:10px}' +
    'input{width:100%;border:1px solid #e0e0e0;border-radius:12px;padding:13px;font-size:15px;font-family:inherit;margin-top:10px;background:#fafafa}' +
    'input:focus{outline:2px solid #111;background:#fff}' +
    '.sep{display:flex;align-items:center;gap:10px;color:#9e9e9e;font-size:12px;margin:18px 0}' +
    '.sep:before,.sep:after{content:"";flex:1;height:1px;background:#ececec}' +
    '.note{color:#6e6e6e;font-size:12px;line-height:1.8;margin-top:16px}' +
    '.err{background:#111;color:#fff;border-radius:12px;padding:11px;font-size:13px;margin-top:14px}' +
    '.foot{text-align:center;color:#9e9e9e;font-size:11.5px;margin-top:22px}' +
    '</style></head><body><div class="wrap"><div class="logo">درشة عربية</div>' + body +
    '<div class="foot">arab-chat.song-dev.my.id</div></div></body></html>';
}

function findGroupByToken(token) {
  return q.conversationByInvite.get(String(token || ''));
}

app.get('/g/:token', function (req, res) {
  const conv = findGroupByToken(req.params.token);
  const user = currentUser(req);
  const joined = user && conv ? !!q.memberRow.get(conv.id, user.id) : false;
  const joinedFlag = req.query.joined === '1';
  const errorText = String(req.query.e || '');

  if (!conv) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(invitePage({
      title: 'الجروب مش موجود',
      body: '<div class="card"><div class="avatar">؟</div><h1>الجروب مش موجود</h1>' +
        '<p class="meta">اللينك ده قديم أو اتلغى.</p>' +
        '<a class="btn primary" href="/app.apk">نزّل التطبيق</a></div>'
    }));
  }

  const members = q.conversationMembers.all(conv.id);
  const initial = (conv.name || '?').trim().charAt(0);
  const avatar = conv.avatar
    ? '<div class="avatar"><img src="' + esc(conv.avatar) + '" alt=""></div>'
    : '<div class="avatar">' + esc(initial) + '</div>';

  let action = '';
  if (joined || joinedFlag) {
    action = '<p class="meta" style="margin-top:14px">انت عضو في الجروب ده بالفعل.</p>' +
      '<a class="btn primary" href="/app.apk">افتح التطبيق أو نزّله</a>';
  } else if (user) {
    action = '<form method="POST" action="/g/' + esc(req.params.token) + '/join">' +
      '<button class="primary" type="submit">انضم للجروب</button></form>' +
      '<a class="btn ghost" href="/app.apk">نزّل التطبيق</a>';
  } else {
    action = '<div class="sep">انضم من المتصفح</div>' +
      '<form method="POST" action="/g/' + esc(req.params.token) + '/join">' +
      '<input name="username" placeholder="اسم المستخدم" autocomplete="username" required>' +
      '<input name="password" type="password" placeholder="كلمة السر" autocomplete="current-password" required>' +
      '<button class="primary" type="submit" name="mode" value="login">دخول وانضمام</button>' +
      '<button class="ghost" type="submit" name="mode" value="register">حساب جديد وانضمام</button>' +
      '</form>' +
      '<a class="btn ghost" href="/app.apk">نزّل التطبيق</a>' +
      '<p class="note">لو معندكش حساب، اكتب اسم مستخدم وكلمة سر جديدين واضغط «حساب جديد».</p>';
  }

  if (errorText) action = '<div class="err">' + esc(errorText) + '</div>' + action;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(invitePage({
    title: conv.name + ' - دعوة',
    body: '<div class="card">' + avatar + '<h1>' + esc(conv.name) + '</h1>' +
      '<p class="meta">' + members.length + ' عضو</p>' +
      (conv.username ? '<div class="handle">@' + esc(conv.username) + '</div>' : '') +
      action + '</div>' +
      '<p class="note" style="text-align:center">لينك الدعوة بيدخل أي حد للجروب. صاحب الجروب يقدر يغيّره من إعدادات الجروب.</p>'
  }));
});

app.post('/g/:token/join', function (req, res) {
  const token = req.params.token;
  const conv = findGroupByToken(token);
  if (!conv) return res.redirect(303, '/g/' + encodeURIComponent(token));

  let user = currentUser(req);
  if (!user) {
    const username = cleanText((req.body || {}).username, 24);
    const password = (req.body || {}).password;
    const mode = String((req.body || {}).mode || 'login');
    if (!username || typeof password !== 'string' || !password) {
      return res.redirect(303, '/g/' + encodeURIComponent(token) + '?e=' + encodeURIComponent('اكتب اسم المستخدم وكلمة السر'));
    }
    if (mode === 'register') {
      const bad = validateCredentials(username, password);
      if (bad) return res.redirect(303, '/g/' + encodeURIComponent(token) + '?e=' + encodeURIComponent(bad));
      const lower = username.toLowerCase();
      if (q.userByName.get(lower)) {
        return res.redirect(303, '/g/' + encodeURIComponent(token) + '?e=' + encodeURIComponent('الاسم ده محجوز، جرب اسم تاني'));
      }
      const info = q.insertUser.run(username, lower, hashPassword(password), new Date().toISOString());
      user = q.userById.get(Number(info.lastInsertRowid));
      res.setHeader('Set-Cookie', cookieForSession(makeSession(user.id), isSecure(req)));
    } else {
      const row = q.userByName.get(username.toLowerCase());
      if (!row || !verifyPassword(password, row.password_hash)) {
        return res.redirect(303, '/g/' + encodeURIComponent(token) + '?e=' + encodeURIComponent('اسم المستخدم أو كلمة السر غلط'));
      }
      user = q.userById.get(row.id);
      res.setHeader('Set-Cookie', cookieForSession(makeSession(user.id), isSecure(req)));
    }
  }

  if (user && !q.memberRow.get(conv.id, user.id)) {
    q.addMember.run(conv.id, user.id, conv.type === 'channel' ? 'reader' : 'member', new Date().toISOString());
  }
  res.redirect(303, '/g/' + encodeURIComponent(token) + '?joined=1');
});

// صفحة الحساب العامة: نفس الرابط اللي التطبيق بيعرضه، وبتشتغل من غير تسجيل
// دخول. بتعرض اللي صاحبه بيقبله للزوار بس: الاسم، المعرّف، رقم عرب شات،
// الحالة، ورسالة الترحيب.
function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
const MOOD_TEXT = { happy: 'سعيد', busy: 'مشغول', open: 'متاح للتعارف', dnd: 'لا أرغب في الإزعاج' };
app.get('/u/:handle', (req, res) => {
  const row = q.userByHandle.get(String(req.params.handle || '').toLowerCase());
  if (!row) {
    return res.status(404).send('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>الحساب مش موجود</title><body style="background:#0d0714;color:#fff;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center"><h1 style="font-size:20px">الحساب مش موجود</h1><p style="opacity:.6">الرابط ده مش بيوصل لحساب على عرب شات.</p></div></body></html>');
  }
  const name = (row.display_name && String(row.display_name).trim()) || row.username;
  const mood = row.mood && MOOD_TEXT[row.mood] ? MOOD_TEXT[row.mood] : '';
  const welcome = row.welcome ? String(row.welcome) : '';
  const joined = row.created_at ? String(row.created_at).slice(0, 10) : '';
  const avatar = row.avatar ? (String(row.avatar).startsWith('http') ? String(row.avatar) : '/uploads/' + String(row.avatar)) : '';
  const html = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + escapeHtml(name) + ' · عرب شات</title>' +
    '<style>body{margin:0;background:radial-gradient(120% 80% at 50% 0%,#2a1140,#0d0714 60%);color:#fff;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}'
    + '.card{width:100%;max-width:420px;background:rgba(255,255,255,.04);border:1px solid rgba(168,85,247,.35);border-radius:24px;padding:26px 22px;text-align:center;box-shadow:0 20px 60px rgba(124,58,237,.25)}'
    + '.pic{width:96px;height:96px;border-radius:50%;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;font-size:34px;font-weight:700;background:linear-gradient(135deg,#7c3aed,#a855f7);overflow:hidden}'
    + '.pic img{width:100%;height:100%;object-fit:cover}h1{font-size:22px;margin:0 0 4px}.h{opacity:.6;font-size:13px;direction:ltr}'
    + '.row{display:flex;justify-content:space-between;font-size:13px;padding:9px 0;border-top:1px solid rgba(255,255,255,.08);margin-top:10px}'
    + '.row span:first-child{opacity:.6}.welcome{margin-top:14px;font-size:14px;line-height:1.8;opacity:.9}'
    + '.mood{display:inline-block;margin-top:10px;font-size:12px;padding:4px 12px;border-radius:20px;background:rgba(168,85,247,.18);color:#d8b4fe}'
    + '.foot{margin-top:18px;font-size:11px;opacity:.45}</style></head><body><div class="card">' +
    '<div class="pic">' + (avatar ? '<img src="' + escapeHtml(avatar) + '" alt="">' : escapeHtml(name.slice(0, 1))) + '</div>' +
    '<h1>' + escapeHtml(name) + '</h1>' +
    '<div class="h">@' + escapeHtml(row.username) + '</div>' +
    (mood ? '<div class="mood">' + escapeHtml(mood) + '</div>' : '') +
    (welcome ? '<div class="welcome">' + escapeHtml(welcome) + '</div>' : '') +
    (row.arabchat_id ? '<div class="row"><span>رقم عرب شات</span><span style="direction:ltr">' + escapeHtml(row.arabchat_id) + '</span></div>' : '') +
    (joined ? '<div class="row"><span>على عرب شات من</span><span style="direction:ltr">' + escapeHtml(joined) + '</span></div>' : '') +
    '<div class="foot">عرب شات · تواصل · اتكلم · شارك</div></div></body></html>';
  res.type('html').send(html);
});

app.use(function (req, res) {
  res.status(404).json({ error: 'مش موجود' });
});

// تعبئة المالك: ملف config/bootstrap.json في الريبو بيتطبق مرة واحدة عند أول
// تشغيل. الغرض إن صاحب التطبيق يقدر يظبط رصيد نجومه وإصدار التطبيق من غير
// توكن ولا لوحة إدارة، وكل حاجة بتتسجل في اللوج وبتتحفظ في app_config عشان
// ما تتكررش مع كل restart.
function ownerSeed() {
  let file = null;
  try {
    // config/bootstrap.json إن وُجد، وإلا النسخة اللي في جذر الريبو.
    const inConfig = path.join(__dirname, 'config', 'bootstrap.json');
    const atRoot = path.join(__dirname, 'bootstrap.json');
    file = fs.existsSync(inConfig) ? inConfig : (fs.existsSync(atRoot) ? atRoot : null);
    if (!file) return;
  } catch (e) { return; }
  let seed = null;
  try { seed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    console.log('[seed] bootstrap.json مش مقروء — اتجاهل');
    try { configSet('seed_report', JSON.stringify({ at: new Date().toISOString(), error: 'bad json' })); } catch (_) {}
    return;
  }
  const report = { at: new Date().toISOString(), file: path.basename(file) };
  const finish = function () {
    try { configSet('seed_report', JSON.stringify(report)); } catch (_) {}
  };
  if (!seed || typeof seed !== 'object') return;

  // 1) إصدار التطبيق: بيتحط بس لو مش متظبط، فمش بيغلب أي قيمة اتظبطت بعدين.
  try {
    // بيتحط لو مش متظبط، أو لو الملف بيعلن إصدار أحدث من اللي متسجل — كده
    // نشر نسخة جديدة بيحرّك إشعار التحديث من غير توكن.
    let storedCode = 0;
    try { storedCode = Number((JSON.parse(configGet('app_version') || 'null') || {}).versionCode) || 0; } catch (e) { storedCode = 0; }
    const wantCode = Number(seed.appVersion && seed.appVersion.versionCode) || 0;
    if (seed.appVersion && wantCode > storedCode) {
      const v = seed.appVersion;
      if (v && Number(v.versionCode)) {
        configSet('app_version', JSON.stringify({
          versionCode: Math.round(Number(v.versionCode)),
          versionName: String(v.versionName || ''),
          url: String(v.url || ''),
          notes: String(v.notes || ''),
        }));
        report.appVersion = 'set';
        console.log('[seed] app_version اتحط: ' + JSON.stringify(appVersionInfo()));
      } else {
        report.appVersion = 'already';
      }
    } else {
      report.appVersion = 'none';
    }
  } catch (e) { report.appVersion = 'error: ' + e.message; console.log('[seed] app_version فشل: ' + e.message); }

  // 2) نجوم المالك: علامة لكل حساب على حدة، فحساب جديد يتضاف بعدين بيتعبى برضه
  // من غير ما يتخطى لأن التعبئة «اتنفذت قبل كده».
  try {
    const st = seed.stars;
    if (!st || !Number(st.amount)) { report.stars = 'none'; finish(); return; }
    const amount = Math.trunc(Number(st.amount));
    // المطابقة بتتجاهل المسافات والشرطات والنقط وحالة الحروف، فـ «عرب شات» و
    // «Arab Chat» و«arabchat» كلهم نفس الحاجة.
    const norm = function (x) { return String(x || '').toLowerCase().replace(/[\s._-]+/g, '').trim(); };
    const names = (Array.isArray(st.match) ? st.match : []).map(norm).filter(Boolean);
    const cap = Math.max(1, Math.min(5, Number(st.maxAccounts) || 2));
    const rows = db.prepare('SELECT id, username, display_name FROM users').all();
    const exact = [];
    const loose = [];
    rows.forEach(function (r) {
      const u = norm(r.username);
      const d = norm(r.display_name);
      if (!u && !d) return;
      // علامة الحساب: لو اتصب فيه قبل كده ما نكررش.
      if (configGet('owner_seed_acct_' + r.id)) return;
      if (names.indexOf(d) !== -1 || names.indexOf(u) !== -1) { exact.push(r); return; }
      // مطابقة أوسع: اسم فيه «عرب شات» أو «arabchat» كجزء منه.
      const looseHit = names.some(function (n) { return n.length >= 6 && (d.indexOf(n) !== -1 || u.indexOf(n) !== -1); });
      if (looseHit) loose.push(r);
    });
    const picked = exact.concat(loose).slice(0, cap);
    if (!picked.length) {
      report.stars = 'no match';
      console.log('[seed] مفيش حساب مطابق لـ ' + JSON.stringify(names) + ' — النجوم ما اتحطتش');
      finish();
      return;
    }
    const done = [];
    picked.forEach(function (r) {
      const before = starBalance(r.id);
      const target = Math.max(before, amount);
      const delta = target - before;
      if (delta > 0) grantStars(r.id, delta, 'owner_seed', null, 'bootstrap top up');
      configSet('owner_seed_acct_' + r.id, JSON.stringify({ at: new Date().toISOString(), amount: amount, balance: starBalance(r.id) }));
      done.push({ id: r.id, username: r.username, name: r.display_name, before: before, after: starBalance(r.id) });
      console.log('[seed] نجوم: ' + r.username + ' (' + r.id + ') ' + before + ' → ' + starBalance(r.id));
    });
    report.stars = 'set ' + done.length;
    report.accounts = done.map(function (d) { return { id: d.id, username: d.username, name: d.name, after: d.after }; });
  } catch (e) { report.stars = 'error: ' + e.message; console.log('[seed] نجوم فشلت: ' + e.message); }
  finish();
}

server.listen(PORT, '0.0.0.0', function () {
  console.log('arabchat شغال على المنفذ ' + PORT);
  try { ownerSeed(); } catch (e) { console.log('[seed] فشل: ' + e.message); }
});

// deploy trigger
