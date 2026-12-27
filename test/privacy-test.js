/*
 * فحص الخصوصية (بند 19 + 20): الظهور في الدليل اختياري، ومفيش مسار بيرجّع حساب
 * من غير ما صاحبه يفعّله. بيشتغل على سيرفر شغّال بداتا فيها حسابات "قديمة"
 * (صفوف users من غير عمود directory_optin — السيرفر بيضيفه وبيملاه مقفول):
 *   DATA_DIR=/tmp/x PORT=3109 node server.js &
 *   BASE=http://127.0.0.1:3109 node test/privacy.js
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3109';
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
  const a = await acct('priv_a');
  const b = await acct('priv_b');

  // 1) الحساب الجديد مقفول افتراضيًا
  let r = await call('/api/me', { cookie: a.cookie });
  if (r.data.directoryOptin !== false) fail('حساب جديد مش مقفول');
  ok('الحساب الجديد مقفول افتراضيًا');

  // 2) الحسابات القديمة (صفوف قبل العمود) ما بتظهرش
  r = await call('/api/directory?type=people', { cookie: a.cookie });
  if (r.data.people.length !== 0) fail('دليل فيه حسابات من غير تفعيل');
  r = await call('/api/directory?type=people&q=old_user_a', { cookie: a.cookie });
  if (r.data.people.length !== 0) fail('بحث بالظبط رجّع حساب قديم من غير تفعيل');
  ok('الحسابات القديمة مش ظاهرة في الدليل (ولا بالبحث)');

  // 3) صفحة الحساب القديم مش متاحة
  r = await call('/api/page/user/1', { cookie: a.cookie });
  if (r.status !== 404) fail('صفحة حساب قديم رجّعت ' + r.status);
  ok('صفحة الحساب القديم 404');

  // 4) الملف الكامل محمي: غريب ما ينفعش يقراه بالرقم
  r = await call('/api/users/1/profile', { cookie: a.cookie });
  if (r.status !== 404) fail('ملف غريب اتفتح بالرقم: ' + r.status);
  r = await call('/api/users/' + b.id + '/profile', { cookie: a.cookie });
  if (r.status !== 404) fail('ملف حساب مش متصل اتفتح: ' + r.status);
  ok('الملف الكامل بيتقفل على اللي مش متصل ولا مفعّل');

  // 5) البحث بالظبط بيرجّع الحساب بس من غير حضور
  r = await call('/api/users?q=old_user_a', { cookie: a.cookie });
  const found = (r.data.users || [])[0];
  if (!found) fail('البحث بالظبط ما لقيش الحساب');
  if (found.last_seen !== null) fail('البحث بالظبط سرّب آخر ظهور');
  ok('البحث بالظبط بيرجّع الحساب من غير آخر ظهور');

  // 6) اللي بيفعّل الظهور: بيفتح ملفه، وبيظهر في الدليل، وصفحته بتفتح
  await call('/api/directory/optin', { method: 'POST', body: { enabled: true }, cookie: b.cookie });
  r = await call('/api/users/' + b.id + '/profile', { cookie: a.cookie });
  if (r.status !== 200) fail('ملف اللي فعّل الظهور ما فتحش: ' + r.status);
  r = await call('/api/directory?type=people', { cookie: a.cookie });
  if (!r.data.people.some(p => p.id === b.id)) fail('اللي فعّل الظهور مش في الدليل');
  r = await call('/api/page/user/' + b.id, { cookie: a.cookie });
  if (r.status !== 200) fail('صفحة اللي فعّل الظهور ما فتحتش: ' + r.status);
  ok('تفعيل الظهور بيفتح الملف والصفحة والدليل');

  // 7) صاحب محادثة حقيقية بيفتح ملفه حتى لو مش مفعّل
  await call('/api/messages', { method: 'POST', body: { scope: 'dm', id: b.id, body: 'أهلا' }, cookie: a.cookie });
  r = await call('/api/users/' + b.id + '/profile', { cookie: a.cookie });
  if (r.status !== 200) fail('ملف صاحب المحادثة ما فتحش');
  ok('صاحب المحادثة ملفه بيفتح');

  // 8) استكشف: قناة عامة بعدد أعضاء بس، مش بقايمة أسماء
  const ch = await call('/api/channels', { method: 'POST', body: { name: 'قناة عامة' }, cookie: a.cookie });
  await call('/api/conversations/' + ch.data.conversation.id, { method: 'PATCH', body: { isPublic: true }, cookie: a.cookie });
  r = await call('/api/conversations', { cookie: b.cookie });
  const entry = (r.data.discover || []).find(c => c.id === ch.data.conversation.id);
  if (!entry) fail('القناة العامة مش في استكشف');
  if (!Array.isArray(entry.members) || entry.members.length !== 0) fail('استكشف بيسرّب قايمة أعضاء');
  if (entry.memberCount !== 1) fail('عدد الأعضاء غلط: ' + entry.memberCount);
  ok('استكشف بيعرض عدد الأعضاء بس');

  console.log('ALL ' + passed + ' PRIVACY CHECKS PASSED');
})().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
