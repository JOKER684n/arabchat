/*
 * بند 20 — الصفحات العامة. بيشتغل على سيرفر شغّال بداتا فاضية:
 *   DATA_DIR=/tmp/pagetest PORT=3103 node server.js &
 *   BASE=http://127.0.0.1:3103 node test/pages.js
 * اللي بيتأكد منه: الصفحة مش بتفتح غير للقنوات العامة والحسابات اللي فعّلت الظهور،
 * الأرقام من الداتا الحقيقية، والمنشورات بتيجي من القناة نفسها.
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3103';
let passed = 0;
function ok(n) { passed++; console.log('PASS ' + n); }
function fail(m) { console.error('FAIL ' + m); process.exit(1); }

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
  return { status: res.status, data: await res.json().catch(() => ({})), cookie: sid(res) };
}
async function account(name) {
  const r = await call('/api/register', { method: 'POST', body: { username: name, password: 'pass1234' } });
  if (r.status !== 200) throw new Error('register ' + name + ' -> ' + r.status);
  return { name, cookie: r.cookie, id: r.data.user && r.data.user.id };
}

(async () => {
  const creator = await account('page_creator');
  const reader = await account('page_reader');
  ok('حسابين جاهزين');

  const ch = await call('/api/channels', { method: 'POST', body: { name: 'صفحة الشعر' }, cookie: creator.cookie });
  const chId = ch.data.conversation.id;

  // 1) قناة مش عامة: 404 (مش 403، عشان ما نقولش إنها موجودة)
  let r = await call('/api/page/channel/' + chId, { cookie: reader.cookie });
  if (r.status !== 404) fail('قناة مش عامة رجّعت ' + r.status);
  ok('القناة غير العامة صفحتها 404');

  // 2) بعد ما تبقى عامة: الصفحة بتفتح بأرقام حقيقية
  await call('/api/conversations/' + chId, { method: 'PATCH', body: { isPublic: true }, cookie: creator.cookie });
  r = await call('/api/page/channel/' + chId, { cookie: reader.cookie });
  if (r.status !== 200) fail('صفحة القناة العامة -> ' + r.status);
  if (r.data.page.member_count !== 1) fail('عدد الأعضاء ' + r.data.page.member_count);
  if (r.data.page.post_count !== 0) fail('عدد المنشورات ' + r.data.page.post_count);
  if (r.data.page.joined !== false) fail('joined غلط');
  ok('الصفحة العامة بتفتح بأرقام حقيقية');

  // 3) صاحب القناة ما بيظهرش في الصفحة إلا لو فعّل الظهور
  if (r.data.page.owner !== null) fail('صاحب القناة ظهر من غير opt-in');
  ok('صاحب القناة مش ظاهر قبل ما يفعّل الظهور');
  await call('/api/directory/optin', { method: 'POST', body: { enabled: true }, cookie: creator.cookie });
  r = await call('/api/page/channel/' + chId, { cookie: reader.cookie });
  if (!r.data.page.owner || r.data.page.owner.id !== creator.id) fail('صاحب القناة مش ظاهر بعد opt-in');
  ok('صاحب القناة بيظهر بعد ما يفعّل الظهور');

  // 4) صفحة الحساب: 404 قبل الظهور، وبعدها بتيجي بقنواته العامة
  r = await call('/api/page/user/' + reader.id, { cookie: creator.cookie });
  if (r.status !== 404) fail('حساب مش ظاهر صفحته ' + r.status);
  ok('حساب مش ظاهر صفحته 404');
  r = await call('/api/page/user/' + creator.id, { cookie: reader.cookie });
  if (r.status !== 200) fail('صفحة المبدع -> ' + r.status);
  if (r.data.page.username !== 'page_creator') fail('المعرّف غلط');
  if (r.data.page.last_seen) fail('الصفحة ب تسرّب حضور');
  if (!r.data.channels.some(c => c.id === chId)) fail('قناة المبدع مش في صفحته');
  ok('صفحة المبدع فيها قنواته العامة بس');

  // 5) المنشورات بتيجي من القناة نفسها بالترتيب الصح
  const post = await call('/api/messages', { method: 'POST', body: { scope: 'channel', id: chId, body: 'أول منشور على الصفحة' }, cookie: creator.cookie });
  if (post.status !== 200) fail('نشر في القناة -> ' + post.status + ' ' + JSON.stringify(post.data));
  r = await call('/api/page/channel/' + chId, { cookie: reader.cookie });
  if (r.data.page.post_count !== 1) fail('post_count بعد النشر ' + r.data.page.post_count);
  if (!r.data.posts.length || r.data.posts[0].body !== 'أول منشور على الصفحة') fail('المنشور مش في الصفحة');
  if (!r.data.posts[0].sender || !r.data.posts[0].sender.name) fail('اسم الناشر مش موجود');
  ok('المنشورات بتظهر على الصفحة باسم ناشرها');

  // 6) قناة مجموعة عمرها ما تبقى صفحة
  const grp = await call('/api/groups', { method: 'POST', body: { name: 'مجموعة' }, cookie: creator.cookie });
  r = await call('/api/page/channel/' + grp.data.conversation.id, { cookie: reader.cookie });
  if (r.status !== 404) fail('مجموعة ظهرت كصفحة قناة');
  ok('المجموعة ما بتبقاش صفحة قناة');

  console.log('ALL ' + passed + ' PAGE CHECKS PASSED');
})().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
