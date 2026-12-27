/*
 * بند 24 — المواضيع الرائجة. بيشتغل على سيرفر شغّال بداتا فاضية:
 *   DATA_DIR=/tmp/trend PORT=3114 node server.js &
 *   BASE=http://127.0.0.1:3114 node test/trending.js
 * اللي بيتأكد منه: مفيش ترند من غير تفاعل، الترند من كلام حقيقي في قنوات عامة،
 * والترتيب بعدد الناس مش بعدد الرسايل (حساب واحد ما يزوّقش الترند).
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3114';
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
async function publicChannel(owner, name) {
  const ch = await call('/api/channels', { method: 'POST', body: { name }, cookie: owner.cookie });
  const id = ch.data.conversation.id;
  await call('/api/conversations/' + id, { method: 'PATCH', body: { isPublic: true }, cookie: owner.cookie });
  return id;
}

(async () => {
  const a = await acct('trend_a');
  const b = await acct('trend_b');
  const c = await acct('trend_c');

  // 1) من غير منشورات: مفيش ترند
  let r = await call('/api/trending', { cookie: a.cookie });
  if (r.status !== 200) fail('trending -> ' + r.status);
  if (r.data.topics.length !== 0) fail('ترند من غير منشورات: ' + JSON.stringify(r.data.topics));
  ok('من غير منشورات مفيش ترند');

  const ch = await publicChannel(a, 'قناة عامة للاختبار');
  // 2) كلمة كتبها حساب واحد كذا مرة: مش ترند
  for (let i = 0; i < 5; i++) {
    await call('/api/messages', { method: 'POST', body: { scope: 'channel', id: ch, body: 'كلمةواحدة كلمةواحدة كلمةواحدة' }, cookie: a.cookie });
  }
  r = await call('/api/trending', { cookie: a.cookie });
  if (r.data.topics.some(t => t.topic === 'كلمةواحدة')) fail('حساب واحد عمل ترند لوحده');
  ok('حساب واحد ما بيعملش ترند لوحده');

  // 3) نفس الكلمة من صاحبين قناتين مختلفين: ترند حقيقي (في القناة صاحبها بس هو اللي بينشر)
  const ch2 = await publicChannel(b, 'قناة تانية للاختبار');
  const ch3 = await publicChannel(c, 'قناة تالتة للاختبار');
  await call('/api/messages', { method: 'POST', body: { scope: 'channel', id: ch2, body: 'المونديال حلو' }, cookie: b.cookie });
  await call('/api/messages', { method: 'POST', body: { scope: 'channel', id: ch3, body: 'مباراة المونديال النهاردة' }, cookie: c.cookie });
  await call('/api/messages', { method: 'POST', body: { scope: 'channel', id: ch2, body: 'الشعر العربي جميل' }, cookie: b.cookie });
  await call('/api/messages', { method: 'POST', body: { scope: 'channel', id: ch3, body: 'الشعر العربي قديم' }, cookie: c.cookie });

  r = await call('/api/trending', { cookie: a.cookie });
  const mondial = r.data.topics.find(t => t.topic === 'المونديال');
  if (!mondial) fail('الترند مش ظاهر: ' + JSON.stringify(r.data.topics));
  if (mondial.authors !== 2 || mondial.posts < 2) fail('أرقام الترند غلط: ' + JSON.stringify(mondial));
  if (mondial.channels !== 2) fail('عدد القنوات غلط: ' + mondial.channels);
  if (!r.data.topics.every(t => t.authors >= 2)) fail('في موضوع بصوت واحد في القايمة');
  ok('الترند من كلام حقيقي، والترتيب بعدد الناس');

  // 4) منشور في قناة مش عامة ما بيدخلش الترند
  const hidden = await call('/api/channels', { method: 'POST', body: { name: 'قناة مخفية' }, cookie: a.cookie });
  const hiddenId = hidden.data.conversation.id;
  await call('/api/messages', { method: 'POST', body: { scope: 'channel', id: hiddenId, body: 'كلمة سرية جدا' }, cookie: a.cookie });
  await call('/api/conversations/' + hiddenId + '/join', { method: 'POST', body: {}, cookie: b.cookie });
  await call('/api/messages', { method: 'POST', body: { scope: 'channel', id: hiddenId, body: 'كلمة سرية جدا برضه' }, cookie: b.cookie });
  r = await call('/api/trending', { cookie: a.cookie });
  if (r.data.topics.some(t => t.topic === 'سرية')) fail('قناة مش عامة دخلت الترند');
  ok('منشورات القنوات غير العامة ما بتدخلش الترند');

  console.log('ALL ' + passed + ' TRENDING CHECKS PASSED');
})().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
