/*
 * اختبار شامل: node test/e2e.js write  ثم إعادة تشغيل السيرفر ثم node test/e2e.js verify
 * محتاج socket.io-client (npm i --no-save socket.io-client)
 */
const { io } = require('socket.io-client');
const BASE = process.env.BASE || 'http://127.0.0.1:3100';
const PHASE = process.argv[2] || 'write';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let passed = 0;
function ok(name) { passed++; console.log('PASS ' + name); }
function fail(msg) { console.error('FAIL ' + msg); process.exit(1); }

function sid(res) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return raw.filter(Boolean).map(c => c.split(';')[0]).join('; ');
}

async function call(path, { method = 'GET', body, cookie } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, cookie: sid(res) };
}

async function signup(username, password) {
  const r = await call('/api/register', { method: 'POST', body: { username, password } });
  if (r.status !== 200) throw new Error('signup ' + username + ' -> ' + r.status + ' ' + JSON.stringify(r.data));
  return r;
}

async function login(username, password) {
  const r = await call('/api/login', { method: 'POST', body: { username, password } });
  if (r.status !== 200) throw new Error('login ' + username + ' -> ' + r.status);
  return r;
}

function connect(cookie) {
  return new Promise((resolve, reject) => {
    const socket = io(BASE, { extraHeaders: { Cookie: cookie }, transports: ['websocket'], reconnection: false });
    const t = setTimeout(() => reject(new Error('connect timeout')), 8000);
    socket.on('connect', () => { clearTimeout(t); resolve(socket); });
    socket.on('connect_error', (e) => { clearTimeout(t); reject(e); });
  });
}

function once(socket, event, ms = 6000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout waiting ' + event)), ms);
    socket.once(event, (d) => { clearTimeout(t); resolve(d); });
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ack timeout ' + event)), 6000);
    socket.emit(event, payload, (r) => { clearTimeout(t); resolve(r); });
  });
}

(async () => {
  if (PHASE === 'write') {
    const u1 = await signup('يوسف', 'pass1234'); ok('تسجيل حساب يوسف');
    const u2 = await signup('سارة', 'pass1234'); ok('تسجيل حساب سارة');
    const login1 = await login('يوسف', 'pass1234'); ok('دخول يوسف');
    const login2 = await login('سارة', 'pass1234'); ok('دخول سارة');
    const c1 = login1.cookie, c2 = login2.cookie;
    const id1 = u1.data.user.id, id2 = u2.data.user.id;

    const anon = await call('/api/messages?scope=public');
    if (anon.status !== 401) fail('anon should get 401');
    ok('الطلب من غير جلسة بيترفض (401)');

    const s1 = await connect(c1), s2 = await connect(c2); ok('Socket.IO متصل للمستخدمين');

    const p1 = once(s1, 'message:new'), p2 = once(s2, 'message:new');
    await emitAck(s1, 'message:send', { scope: 'public', body: 'أهلاً بالجميع في الغرفة العامة 👋' });
    const [m1, m2] = await Promise.all([p1, p2]);
    if (m1.id !== m2.id) fail('public broadcast mismatch');
    ok('رسالة عامة وصلت لحظياً للاتنين (#' + m1.id + ')');

    const dmP = once(s2, 'message:new');
    await emitAck(s1, 'message:send', { scope: 'dm', id: id2, body: 'إزيك يا سارة، دي رسالة خاصة' });
    const dm = await dmP;
    if (dm.scope !== 'dm' || dm.dmUserId !== id2) fail('dm payload wrong');
    ok('رسالة خاصة من يوسف لسارة وصلت لحظياً (#' + dm.id + ')');

    const group = await call('/api/groups', { method: 'POST', cookie: c1, body: { name: 'أصحاب الشغل', memberIds: [id2] } });
    if (group.status !== 200) fail('group create ' + JSON.stringify(group.data));
    const gid = group.data.conversation.id;
    if (group.data.conversation.members.length !== 2) fail('group members should be 2');
    ok('يوسف عمل مجموعة "أصحاب الشغل" وضاف سارة (id ' + gid + ')');

    const g2 = await connect(c2);
    const gRecv = once(g2, 'message:new');
    await emitAck(s1, 'message:send', { scope: 'group', id: gid, body: 'اجتماع بكرة الساعة 8' });
    const gm = await gRecv;
    if (gm.scope !== 'group' || gm.conversationId !== gid) fail('group message wrong');
    ok('رسالة المجموعة وصلت لسارة لحظياً (#' + gm.id + ')');

    const channel = await call('/api/channels', { method: 'POST', cookie: c1, body: { name: 'أخبار التطبيق' } });
    if (channel.status !== 200) fail('channel create');
    const cid = channel.data.conversation.id;
    const join = await call('/api/conversations/' + cid + '/join', { method: 'POST', cookie: c2 });
    if (join.status !== 200) fail('channel join');
    ok('يوسف عمل قناة "أخبار التطبيق" وسارة تابعت القناة');

    const blocked = await call('/api/messages', { method: 'POST', cookie: c2, body: { scope: 'channel', id: cid, body: 'محاولة نشر' } });
    if (blocked.status !== 403) fail('non-owner channel post should be 403, got ' + blocked.status);
    ok('سارة مقدرتش تنشر في القناة (قراءة فقط)');

    const s2b = await connect(c2);
    const cRecv = once(s2b, 'message:new');
    await emitAck(s1, 'message:send', { scope: 'channel', id: cid, body: 'نسخة جديدة نزلت النهاردة 🚀' });
    const cm = await cRecv;
    if (cm.scope !== 'channel' || cm.conversationId !== cid) fail('channel message wrong');
    ok('منشور القناة وصل لمتابعي القناة لحظياً (#' + cm.id + ')');

    const statusText = await call('/api/statuses', { method: 'POST', cookie: c1, body: { body: 'النهاردة يوم جميل ☀️' } });
    if (statusText.status !== 200) fail('status text ' + JSON.stringify(statusText.data));
    const statusImage = await call('/api/statuses', { method: 'POST', cookie: c1, body: { body: 'صورة من الشغل', image: PNG } });
    if (statusImage.status !== 200) fail('status image ' + JSON.stringify(statusImage.data));
    if (!statusImage.data.status.image) fail('image url missing');
    ok('يوسف نشر حالتين: نص وصورة (' + statusImage.data.status.image + ')');

    const list = await call('/api/statuses', { cookie: c2 });
    const mine = list.data.statuses.find(g => g.user.id === id1);
    if (!mine || mine.items.length !== 2) fail('sara should see 2 statuses');
    if (mine.allViewed) fail('should be unviewed for sara');
    ok('سارة شايفة حالتي يوسف في قائمة الحالات');

    await call('/api/statuses/' + mine.items[0].id + '/view', { method: 'POST', cookie: c2 });
    const after = await call('/api/statuses', { cookie: c2 });
    const mineAfter = after.data.statuses.find(g => g.user.id === id1);
    if (!mineAfter.items[0].viewed) fail('view not recorded');
    ok('تسجيل مشاهدة الحالة اشتغل');

    const notMember = await call('/api/messages?scope=channel&id=' + cid, { cookie: c2 });
    if (notMember.status !== 200) fail('channel read should work for follower');
    const outsider = await signup('خالد', 'pass1234');
    const outsiderGroup = await call('/api/messages?scope=group&id=' + gid, { cookie: outsider.cookie });
    if (outsiderGroup.status !== 403) fail('outsider group read should be 403');
    ok('مستخدم بره المجموعة مقدرش يقرأ رسايلها (403)');

    s1.close(); s2.close(); g2.close(); s2b.close();
    console.log('WRITE PHASE OK — ' + passed + ' checks');
    return;
  }

  const login1 = await login('يوسف', 'pass1234');
  const login2 = await login('سارة', 'pass1234');
  ok('الدخول شغال بعد إعادة التشغيل (الحسابات متخزنة)');

  const pub = await call('/api/messages?scope=public', { cookie: login1.cookie });
  if (!pub.data.messages.length) fail('public messages lost after restart');
  ok('رسايل الغرفة العامة موجودة بعد إعادة التشغيل (' + pub.data.messages.length + ')');

  const convs = await call('/api/conversations', { cookie: login1.cookie });
  const group = convs.data.groups[0];
  const channel = convs.data.channels[0];
  if (!group || !channel) fail('group/channel lost after restart');
  ok('المجموعة والقناة موجودين بعد إعادة التشغيل');

  const gm = await call('/api/messages?scope=group&id=' + group.id, { cookie: login2.cookie });
  if (!gm.data.messages.length) fail('group messages lost');
  ok('رسايل المجموعة موجودة (' + gm.data.messages.length + ')');

  const cm = await call('/api/messages?scope=channel&id=' + channel.id, { cookie: login2.cookie });
  if (!cm.data.messages.length) fail('channel messages lost');
  ok('منشورات القناة موجودة (' + cm.data.messages.length + ')');

  const sara = convs.data.users.find(u => u.username === 'سارة');
  if (!sara) fail('sara missing from user list');
  const dms = await call('/api/messages?scope=dm&id=' + sara.id, { cookie: login1.cookie });
  if (!dms.data.messages.length) fail('dm messages lost');
  ok('الرسايل الخاصة موجودة (' + dms.data.messages.length + ')');

  const st = await call('/api/statuses', { cookie: login2.cookie });
  if (!st.data.statuses.length) fail('statuses lost');
  ok('الحالات موجودة بعد إعادة التشغيل (' + st.data.statuses.length + ' مستخدم)');

  console.log('VERIFY PHASE OK — ' + passed + ' checks');
})().catch((e) => fail(e.message));
