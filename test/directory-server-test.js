/*
 * بند 19 — دليل ArabChat. بيشتغل على سيرفر شغّال (BASE) بداتا فاضية:
 *   DATA_DIR=/tmp/dirtest PORT=3101 node server.js &
 *   BASE=http://127.0.0.1:3101 node test/directory.js
 * اللي بيتأكد منه: الظهور اختياري (مقفول افتراضيًا)، مفيش بحث جزئي بيرجّع مستخدمين،
 * القنوات العامة بس، والمحظور ما بيظهرش.
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3101';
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

async function account(name) {
  const r = await call('/api/register', { method: 'POST', body: { username: name, password: 'pass1234' } });
  if (r.status !== 200) throw new Error('register ' + name + ' -> ' + r.status + ' ' + JSON.stringify(r.data));
  return { name, cookie: r.cookie, id: r.data.user && r.data.user.id };
}

(async () => {
  const a = await account('dir_a');
  const b = await account('dir_b');
  const c = await account('dir_c');
  ok('ثلاث حسابات جاهزة');

  // 1) افتراضيًا مفيش حد في الدليل
  let r = await call('/api/directory?type=people', { cookie: a.cookie });
  if (r.status !== 200) fail('people list -> ' + r.status);
  if (r.data.optin !== false) fail('optin مش مقفول افتراضيًا');
  if (r.data.people.some(p => p.id === b.id)) fail('حساب ظهر في الدليل من غير ما يفعّل');
  ok('مفيش ظهور تلقائي — الدليل فاضي افتراضيًا');

  // 2) b بيفعّل الظهور
  r = await call('/api/directory/optin', { method: 'POST', body: { enabled: true }, cookie: b.cookie });
  if (r.status !== 200 || r.data.optin !== true) fail('optin على -> ' + JSON.stringify(r.data));
  r = await call('/api/me', { cookie: b.cookie });
  if (r.data.directoryOptin !== true) fail('/api/me مش بيقول إن الظهور مفتوح');
  ok('تفعيل الظهور بيبان في /api/me');

  // 3) b بيظهر لـa، وc لسه مخفي
  r = await call('/api/directory?type=people', { cookie: a.cookie });
  if (!r.data.people.some(p => p.id === b.id)) fail('اللي فعّل الظهور مش ظاهر');
  if (r.data.people.some(p => p.id === c.id)) fail('اللي مقفول ظهر');
  const person = r.data.people.find(p => p.id === b.id);
  if (person.last_seen !== null || person.online !== false) fail('الدليل بيسرّب حضور');
  ok('الظهور الاختياري شغال، ومن غير تسريب حضور');

  // 4) مفيش بحث جزئي بيرجّع مستخدمين
  r = await call('/api/directory?type=people&q=dir', { cookie: a.cookie });
  if (r.data.people.length !== 0) fail('بحث جزئي رجّع ' + r.data.people.length + ' مستخدم');
  ok('البحث الجزئي بالأسماء ما بيرجّعش مستخدمين');
  r = await call('/api/directory?type=people&q=dir_b', { cookie: a.cookie });
  if (!r.data.people.some(p => p.id === b.id)) fail('المطابقة بالظبط مش شغالة');
  ok('المطابقة بالظبط بترجّع صاحب الحساب');

  // 5) القنوات: العامة بس
  const ch = await call('/api/channels', { method: 'POST', body: { name: 'قناة عامة' }, cookie: c.cookie });
  if (ch.status !== 200) fail('create channel -> ' + ch.status);
  const chId = ch.data.conversation.id;
  r = await call('/api/directory?type=channels', { cookie: a.cookie });
  if (r.data.channels.some(x => x.id === chId)) fail('قناة مش عامة ظهرت في الدليل');
  const pub = await call('/api/conversations/' + chId, { method: 'PATCH', body: { isPublic: true }, cookie: c.cookie });
  if (pub.status !== 200) fail('public patch -> ' + pub.status + ' ' + JSON.stringify(pub.data));
  r = await call('/api/directory?type=channels', { cookie: a.cookie });
  const row = r.data.channels.find(x => x.id === chId);
  if (!row) fail('القناة العامة مش ظاهرة');
  if (row.joined !== false) fail('joined غلط');
  ok('القنوات العامة بس هي اللي في الدليل');

  // 6) الحظر بيخفي من الدليل
  const blk = await call('/api/users/' + b.id + '/block', { method: 'POST', body: {}, cookie: a.cookie });
  if (blk.status !== 200) fail('block -> ' + blk.status);
  r = await call('/api/directory?type=people', { cookie: a.cookie });
  if (r.data.people.some(p => p.id === b.id)) fail('المحظور لسه ظاهر');
  ok('المحظور ما بيظهرش في الدليل');

  // 7) القفل بيرجّعه مخفي فورًا
  await call('/api/users/' + b.id + '/block', { method: 'DELETE', cookie: a.cookie });
  const off = await call('/api/directory/optin', { method: 'POST', body: { enabled: false }, cookie: b.cookie });
  if (off.data.optin !== false) fail('optin off -> ' + JSON.stringify(off.data));
  r = await call('/api/directory?type=people', { cookie: a.cookie });
  if (r.data.people.some(p => p.id === b.id)) fail('بعد القفل لسه ظاهر');
  ok('قفل الظهور بيرجّعه مخفي فورًا');

  console.log('ALL ' + passed + ' DIRECTORY CHECKS PASSED');
})().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
