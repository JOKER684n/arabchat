/* دردشة عربية — service worker
 * بيخلي التطبيق يفتح من غير نت: بيكاش واجهة التطبيق (HTML/CSS/JS)
 * ويسيب الرسايل والبيانات للتطبيق نفسه (IndexedDB).
 *
 * كل حاجة بتيجي من الشبكة الأول (عشان التحديثات توصل)، والكاش هو الاحتياطي.
 */

var VERSION = 'arabchat-v7';
var SHELL = [
  '/',
  '/index.html',
  '/style.css?v=6',
  '/app.js?v=6',
  '/socket.io/socket.io.js',
  '/sw.js'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(VERSION).then(function (cache) {
      // كل ملف لوحده، عشان لو واحد فشل الباقي يتحفظ برضه
      return Promise.all(SHELL.map(function (url) {
        return cache.add(new Request(url, { cache: 'reload' })).catch(function () {});
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        if (k !== VERSION && k.indexOf('arabchat-') === 0) return caches.delete(k);
        return null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function putInCache(request, response) {
  if (!response || !response.ok || response.type === 'opaque') return;
  var copy = response.clone();
  caches.open(VERSION).then(function (cache) { cache.put(request, copy); }).catch(function () {});
}

function shellFallback() {
  return caches.match('/index.html', { ignoreSearch: true }).then(function (hit) {
    return hit || caches.match('/', { ignoreSearch: true });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;

  var url;
  try { url = new URL(request.url); } catch (e) { return; }

  // الـ API دايماً من الشبكة — التطبيق عنده كاش لوحده (IndexedDB)
  if (url.origin === self.location.origin && url.pathname.indexOf('/api/') === 0) return;
  // تسجيل الدخول بجوجل: لازم يروح للسيرفر مباشرة. لو الـservice worker رد عليه،
  // هيقدّم صفحة التطبيق ومش هيحصل تحويل خالص.
  if (url.origin === self.location.origin && url.pathname.indexOf('/auth/') === 0) return;

  // فتح التطبيق نفسه (navigation): شبكة الأول، ولو مفيش نت نفتح النسخة المحفوظة
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).then(function (response) {
        if (response && response.ok) putInCache('/index.html', response);
        if (response && response.ok) return response;
        return shellFallback().then(function (hit) { return hit || response; });
      }).catch(function () {
        return shellFallback().then(function (hit) {
          return hit || new Response('<h1>مفيش نت</h1>', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        });
      })
    );
    return;
  }

  // ملفات التطبيق (نفس الأصل): شبكة الأول عشان أي تحديث يوصل، والكاش لو النت قطع
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(request).then(function (response) {
        if (response && response.ok) putInCache(request, response);
        if (response && response.ok) return response;
        return caches.match(request, { ignoreSearch: true }).then(function (cached) {
          return cached || response;
        });
      }).catch(function () {
        return caches.match(request, { ignoreSearch: true }).then(function (cached) {
          return cached || new Response('', { status: 504, statusText: 'offline' });
        });
      })
    );
    return;
  }

  // خط Cairo من جوجل: كاش عشان الشكل يفضل زي ما هو من غير نت
  if (url.host === 'fonts.googleapis.com' || url.host === 'fonts.gstatic.com') {
    event.respondWith(
      caches.match(request).then(function (cached) {
        if (cached) {
          event.waitUntil(fetch(request).then(function (response) { putInCache(request, response); }).catch(function () {}));
          return cached;
        }
        return fetch(request).then(function (response) {
          putInCache(request, response);
          return response;
        }).catch(function () { return new Response('', { status: 504, statusText: 'offline' }); });
      })
    );
  }
});
