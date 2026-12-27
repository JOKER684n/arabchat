/*
 * بند 22 — القنوات المقترحة. بيشتغل على سيرفر شغّال بداتا فاضية:
 *   DATA_DIR=/tmp/sugg PORT=3112 node server.js &
 *   BASE=http://127.0.0.1:3112 node test/suggest.js
 * اللي بيتأكد منه: مفيش اقتراحات من غير تفاعل حقيقي، الاقتراح بيجي من كلمات قنوات
 * بيتفاعل معاها، القناة المشترك فيها ما بتترشحش، والأرقام كلها حقيقية.
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3112';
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
async function publicChannel(owner, name, desc) {
  const ch = await call('/api/channels', { method: 'POST', body: { name }, cookie: owner.cookie });
  const id = ch.data.conversation.id;
  await call('/api/conversations/' + id, { method: 'PATCH', body: { isPublic: true, description: desc }, cookie: owner.cookie });
  return id;
}

(async () => {
  const reader = await acct('sugg_reader');
  const maker = await acct('sugg_maker');

  // 1) من غير تفاعل: مفيش اقتراحات (ومش بنخترع)
  let r = await call('/api/channels/suggested', { cookie: reader.cookie });
  if (r.status !== 200) fail('suggested -> ' + r.status);
  if (r.data.basedOn !== 0 || r.data.suggestions.length !== 0) fail('اقترح من غير تفاعل: ' + JSON.stringify(r.data));
  ok('من غير تفاعل مفيش اقتراحات');

  // 2) هو مشترك في قناة شعر → قناة شعر تانية بتترشح، وقناة طب لأ
  const poetry1 = await publicChannel(maker, 'قناة الشعر العربي', 'قصايد و شعر عربي');
  const poetry2 = await publicChannel(maker, 'شعر حديث', 'شعر حر وقصايد');
  const medical = await publicChannel(maker, 'قناة الطب', 'نصايح صحية وأدوية');
  await call('/api/conversations/' + poetry1 + '/join', { method: 'POST', body: {}, cookie: reader.cookie });

  r = await call('/api/channels/suggested', { cookie: reader.cookie });
  const ids = r.data.suggestions.map(s => s.id);
  if (!ids.includes(poetry2)) fail('قناة الشعر التانية مش مقترحة: ' + JSON.stringify(ids));
  if (ids.includes(medical)) fail('قناة الطب اتقترحت من غير اهتمام');
  if (ids.includes(poetry1)) fail('قناة هو مشترك فيها اتقترحت');
  const pick = r.data.suggestions.find(s => s.id === poetry2);
  if (!pick.reason.length || pick.reason.indexOf('شعر') === -1) fail('السبب مش واضح: ' + JSON.stringify(pick.reason));
  ok('الاقتراح من كلمات قناة بيتفاعل معاها، ومش القناة اللي هو فيها');

  // 3) الأرقام حقيقية: الأعضاء والمنشورات من الداتا
  await call('/api/messages', { method: 'POST', body: { scope: 'channel', id: poetry2, body: 'قصيدة' }, cookie: maker.cookie });
  await call('/api/conversations/' + poetry2 + '/join', { method: 'POST', body: {}, cookie: maker.cookie });
  r = await call('/api/channels/suggested', { cookie: reader.cookie });
  const fresh = r.data.suggestions.find(s => s.id === poetry2);
  if (!fresh) fail('القناة اختفت بعد النشر');
  if (fresh.member_count !== 1 || fresh.post_count !== 1) fail('أرقام غلط: ' + JSON.stringify(fresh));
  ok('الأرقام حقيقية (عضو واحد ومنشور واحد)');

  // 4) التقييم بيدخل في الرقم المعروض
  await call('/api/conversations/' + poetry2 + '/join', { method: 'POST', body: {}, cookie: reader.cookie });
  r = await call('/api/channels/suggested', { cookie: reader.cookie });
  if (r.data.suggestions.some(s => s.id === poetry2)) fail('قناة انضم لها لسه مقترحة');
  ok('أول ما ينضم، القناة بتخرج من الاقتراحات');

  console.log('ALL ' + passed + ' SUGGEST CHECKS PASSED');
})().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
