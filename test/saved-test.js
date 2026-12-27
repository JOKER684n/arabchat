/*
 * بند 23 — المنشورات المحفوظة. بيشتغل على سيرفر شغّال بداتا فاضية:
 *   DATA_DIR=/tmp/saved PORT=3113 node server.js &
 *   BASE=http://127.0.0.1:3113 node test/saved.js
 * اللي بيتأكد منه: الحفظ لمنشورات القنوات اللي يشوفها بس، مفيش تكرار،
 * القايمة شخصية (كل واحد بيشوف المحفوظ بتاعه)، والمسح شغال.
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3113';
let passed = 0;
function ok(n) { passed++; console.log('PASS ' + n); }
function fail(m) { console.error('FAIL ' + m); process.exit(1); }
function sid(res) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return raw.filter(Boolean).map(c => c.split(';')[0]).join('; ');
}
async function call(p, { method = 'GET', body, cookie } = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json().catch(() => ({})), cookie: sid(res) };
}
async function acct(n) {
  const r = await call('/api/register', { method: 'POST', body: { username: n, password: 'pass1234' } });
  if (r.status !== 200) throw new Error('register ' + n + ' -> ' + r.status);
  return { name: n, cookie: r.cookie, id: r.data.user && r.data.user.id };
}

(async () => {
  const owner = await acct('save_owner');
  const reader = await acct('save_reader');
  const other = await acct('save_other');

  const ch = await call('/api/channels', { method: 'POST', body: { name: 'قناة المنشورات' }, cookie: owner.cookie });
  const chId = ch.data.conversation.id;

  // منشور في قناة مش عامة، والرندر مش مشترك فيها
  const post = await call('/api/messages', { method: 'POST', body: { scope: 'channel', id: chId, body: 'منشور خاص بالقناة' }, cookie: owner.cookie });
  const msgId = post.data.message && post.data.message.id ? post.data.message.id : post.data.id;
  let r = await call('/api/posts/' + msgId + '/save', { method: 'POST', body: {}, cookie: reader.cookie });
  if (r.status !== 404) fail('غريب حفظ منشور قناة مش عامة: ' + r.status);
  ok('مينفعش تحفظ منشور قناة مش شايفها');

  // بعد ما القناة تبقى عامة: الحفظ شغال
  await call('/api/conversations/' + chId, { method: 'PATCH', body: { isPublic: true }, cookie: owner.cookie });
  r = await call('/api/posts/' + msgId + '/save', { method: 'POST', body: {}, cookie: reader.cookie });
  if (r.status !== 200 || r.data.saved !== true) fail('الحفظ فشل: ' + JSON.stringify(r.data));
  ok('حفظ منشور قناة عامة شغال');

  // مفيش تكرار
  await call('/api/posts/' + msgId + '/save', { method: 'POST', body: {}, cookie: reader.cookie });
  r = await call('/api/saved', { cookie: reader.cookie });
  if (r.data.saved.length !== 1) fail('اتكرر: ' + r.data.saved.length);
  const item = r.data.saved[0];
  if (item.messageId !== msgId || item.channelName !== 'قناة المنشورات') fail('بيانات المحفوظ غلط: ' + JSON.stringify(item));
  if (!item.body || !item.senderName) fail('المنشور أو الناشر ناقص');
  ok('صوت واحد لكل منشور، والبيانات كاملة');

  // القايمة شخصية
  r = await call('/api/saved', { cookie: other.cookie });
  if (r.data.saved.length !== 0) fail('حساب تاني شاف محفوظات غيره');
  ok('المحفوظات شخصية');

  // المسح
  r = await call('/api/posts/' + msgId + '/save', { method: 'DELETE', cookie: reader.cookie });
  if (r.data.saved !== false) fail('المسح ما رجّعش saved=false');
  r = await call('/api/saved', { cookie: reader.cookie });
  if (r.data.saved.length !== 0) fail('المنشور لسه في القايمة بعد المسح');
  ok('المسح شغال');

  console.log('ALL ' + passed + ' SAVED CHECKS PASSED');
})().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
