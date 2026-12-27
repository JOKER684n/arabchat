/*
 * بند 21 — تقييمات القنوات العامة. بيشتغل على سيرفر شغّال بداتا فاضية:
 *   DATA_DIR=/tmp/ratetest PORT=3111 node server.js &
 *   BASE=http://127.0.0.1:3111 node test/ratings.js
 * القواعد: المشتركين الحقيقيين بس، صوت واحد لكل حساب (بيتحدّث مش بيتكرر)،
 * والقناة لازم تكون عامة، والمتوسط من الأصوات الحقيقية.
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3111';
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
  const owner = await acct('rate_owner');
  const fan1 = await acct('rate_fan1');
  const fan2 = await acct('rate_fan2');
  const stranger = await acct('rate_stranger');

  const ch = await call('/api/channels', { method: 'POST', body: { name: 'قناة التقييم' }, cookie: owner.cookie });
  const id = ch.data.conversation.id;

  // 1) قناة مش عامة: 404
  let r = await call('/api/channels/' + id + '/rating', { method: 'POST', body: { stars: 5 }, cookie: owner.cookie });
  if (r.status !== 404) fail('قناة مش عامة قبلت تقييم: ' + r.status);
  ok('القناة غير العامة ما بتتقيمش (404)');

  await call('/api/conversations/' + id, { method: 'PATCH', body: { isPublic: true }, cookie: owner.cookie });

  // 2) مش مشترك: 403 ورسالة واضحة
  r = await call('/api/channels/' + id + '/rating', { method: 'POST', body: { stars: 5 }, cookie: stranger.cookie });
  if (r.status !== 403) fail('غير مشترك قيّم: ' + r.status);
  if (!/انضم/.test(r.data.error || '')) fail('رسالة الرفض مش واضحة: ' + r.data.error);
  ok('اللي مش مشترك ما بيقيمش (403 برسالة واضحة)');

  // 3) المشترك بيقيم، والمتوسط بيتحسب من الأصوات الحقيقية
  await call('/api/conversations/' + id + '/join', { method: 'POST', body: {}, cookie: fan1.cookie });
  await call('/api/conversations/' + id + '/join', { method: 'POST', body: {}, cookie: fan2.cookie });
  r = await call('/api/channels/' + id + '/rating', { method: 'POST', body: { stars: 4 }, cookie: fan1.cookie });
  if (r.status !== 200 || r.data.rating.count !== 1 || r.data.rating.average !== 4) fail('تقييم أول: ' + JSON.stringify(r.data));
  r = await call('/api/channels/' + id + '/rating', { method: 'POST', body: { stars: 5 }, cookie: fan2.cookie });
  if (r.data.rating.count !== 2 || r.data.rating.average !== 4.5) fail('المتوسط غلط: ' + JSON.stringify(r.data.rating));
  ok('المتوسط من الأصوات الحقيقية (4 و5 → 4.5 من 2)');

  // 4) صوت واحد لكل حساب: التاني بيحدّث مش بيتكرر
  r = await call('/api/channels/' + id + '/rating', { method: 'POST', body: { stars: 2 }, cookie: fan1.cookie });
  if (r.data.rating.count !== 2) fail('الصوت اتكرر: ' + r.data.rating.count);
  if (r.data.rating.mine !== 2) fail('صوتي ما اتحدّثش');
  if (r.data.rating.average !== 3.5) fail('المتوسط بعد التحديث: ' + r.data.rating.average);
  ok('صوت واحد لكل حساب، والتحديث بيغيّر المتوسط');

  // 5) قيم برّه المدى: 400
  r = await call('/api/channels/' + id + '/rating', { method: 'POST', body: { stars: 9 }, cookie: fan1.cookie });
  if (r.status !== 400) fail('9 نجوم اتقبلوا: ' + r.status);
  r = await call('/api/channels/' + id + '/rating', { method: 'POST', body: { stars: 0 }, cookie: fan1.cookie });
  if (r.status !== 400) fail('0 نجوم اتقبلوا: ' + r.status);
  ok('التقييم محدود من 1 لـ5');

  // 6) صفحة القناة بتعرض التقييم، والمسح بيرجّع الصوت
  r = await call('/api/page/channel/' + id, { cookie: stranger.cookie });
  if (!r.data.rating || r.data.rating.count !== 2) fail('صفحة القناة مش فيها التقييم');
  r = await call('/api/channels/' + id + '/rating', { method: 'DELETE', cookie: fan1.cookie });
  if (r.data.rating.count !== 1) fail('المسح ما شالش الصوت');
  ok('الصفحة بتعرض التقييم، وصاحب الصوت يقدر يمسحه');

  console.log('ALL ' + passed + ' RATING CHECKS PASSED');
})().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
