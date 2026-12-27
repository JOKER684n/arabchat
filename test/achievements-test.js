/*
 * بند 25 — مركز الإنجازات. بيشتغل على سيرفر شغّال بداتا فاضية:
 *   DATA_DIR=/tmp/ach PORT=3116 node server.js &
 *   BASE=http://127.0.0.1:3116 node test/achievements.js
 * اللي بيتأكد منه: الإنجازات من عدادات حقيقية، حساب جديد مفيهوش ولا إنجاز،
 * والأرقام بتزيد لما يعمل الحاجة فعلاً.
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3116';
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
  const a = await acct('ach_a');
  const b = await acct('ach_b');

  // 1) حساب جديد: مفيش إنجاز مفتوح، وكل حاجة صفر
  let r = await call('/api/achievements', { cookie: a.cookie });
  if (r.status !== 200) fail('achievements -> ' + r.status);
  if (r.data.earnedCount !== 0) fail('حساب جديد عنده إنجازات: ' + r.data.earnedCount);
  if (r.data.totalCount < 6) fail('عدد الإنجازات قليل: ' + r.data.totalCount);
  const msgs = r.data.achievements.find(x => x.id === 'messages');
  if (!msgs || msgs.value !== 0 || msgs.earned !== 0) fail('عداد الرسايل مش صفر: ' + JSON.stringify(msgs));
  ok('حساب جديد: مفيش إنجازات وأرقامه صفر');

  // 2) رسالة واحدة: «بداية الكلام» بتتفتح
  await call('/api/messages', { method: 'POST', body: { scope: 'dm', id: b.id, body: 'أهلا' }, cookie: a.cookie });
  r = await call('/api/achievements', { cookie: a.cookie });
  const msgs2 = r.data.achievements.find(x => x.id === 'messages');
  if (msgs2.value !== 1) fail('عداد الرسايل: ' + msgs2.value);
  if (msgs2.earned !== 1) fail('الدرجة الأولى ما اتفتحتش');
  if (msgs2.nextTarget !== 10) fail('الهدف اللي بعده غلط: ' + msgs2.nextTarget);
  if (r.data.earnedCount < 1) fail('earnedCount مش متحدّث');
  ok('رسالة واحدة بتفتح الدرجة الأولى، والهدف اللي بعده 10');

  // 3) صديق: إنجاز الصحاب بيتفتح لما الصداقة تبقى مقبولة
  await call('/api/friends/' + b.id, { method: 'POST', body: {}, cookie: a.cookie });
  await call('/api/friends/' + a.id, { method: 'POST', body: {}, cookie: b.cookie });
  r = await call('/api/achievements', { cookie: a.cookie });
  const friends = r.data.achievements.find(x => x.id === 'friends');
  if (friends.value < 1 || friends.earned < 1) fail('إنجاز الصحاب مش مفتوح: ' + JSON.stringify(friends));
  ok('الصداقة بترفع إنجاز الصحاب');

  // 4) قناة + تقييم + حفظ: كل واحد بيرفع عدّاده
  const ch = await call('/api/channels', { method: 'POST', body: { name: 'قناة إنجازات' }, cookie: a.cookie });
  const chId = ch.data.conversation.id;
  await call('/api/conversations/' + chId, { method: 'PATCH', body: { isPublic: true }, cookie: a.cookie });
  const post = await call('/api/messages', { method: 'POST', body: { scope: 'channel', id: chId, body: 'منشور' }, cookie: a.cookie });
  const msgId = post.data.message && post.data.message.id ? post.data.message.id : post.data.id;
  await call('/api/channels/' + chId + '/rating', { method: 'POST', body: { stars: 5 }, cookie: a.cookie });
  await call('/api/posts/' + msgId + '/save', { method: 'POST', body: {}, cookie: a.cookie });
  r = await call('/api/achievements', { cookie: a.cookie });
  const chs = r.data.achievements.find(x => x.id === 'channels');
  const rat = r.data.achievements.find(x => x.id === 'ratings');
  const sav = r.data.achievements.find(x => x.id === 'saved');
  if (chs.value < 1 || rat.value < 1 || sav.value < 1) fail('عدّادات القنوات/التقييم/الحفظ: ' + JSON.stringify([chs.value, rat.value, sav.value]));
  if (!(chs.earned >= 1 && rat.earned >= 1 && sav.earned >= 1)) fail('درجات ما اتفتحتش');
  ok('قناة وتقييم وحفظ كلهم بيرفعوا عدّاداتهم');

  // 5) الشارات بتيجي مع نفس الرد
  if (!r.data.decoration || typeof r.data.decoration.title !== 'string') fail('الشارات مش في الرد');
  if (!r.data.stats || typeof r.data.stats.level !== 'number') fail('المستوى مش في الرد');
  ok('الرد فيه المستوى والشارات');

  console.log('ALL ' + passed + ' ACHIEVEMENT CHECKS PASSED');
})().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
