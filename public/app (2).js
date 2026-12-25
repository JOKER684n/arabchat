(function () {
  'use strict';

  /* ======================= الحالة ======================= */
  var S = {
    me: null,
    users: [],
    groups: [],
    channels: [],
    discover: [],
    statuses: [],
    view: 'chats',
    chat: null,
    messages: {},
    unread: {},
    last: {},
    search: '',
    authMode: 'login',
    socket: null,
    viewer: null,
    viewerTimer: null,
    pendingImage: null
  };

  function el(id) { return document.getElementById(id); }
  function key(scope, id) { return scope === 'public' ? 'public' : scope + ':' + id; }

  var authScreen = el('auth');
  var appScreen = el('app');
  var messagesBox = el('messages');
  var toastEl = el('toast');

  /* ======================= اللغة ======================= */
  var STRINGS = {
    ar: {
      app_name: 'دردشة عربية',
      tagline: 'كلام بسيط… وسريع',
      auth_login_sub: 'سجل دخولك وابدأ الكلام',
      auth_register_sub: 'اعمل حساب جديد في ثانية',
      username: 'اسم المستخدم',
      username_ph: 'مثال: يوسف',
      password: 'كلمة السر',
      password_ph: '6 أحرف على الأقل',
      sign_in: 'دخول',
      create_account: 'إنشاء الحساب',
      to_register: 'معنديش حساب — اعمل حساب جديد',
      to_login: 'عندي حساب بالفعل — سجل دخول',
      search_ph: 'دوّر على محادثة أو حد…',
      new_chat: 'محادثة جديدة',
      logout: 'خروج',
      back: 'رجوع',
      msg_ph: 'اكتب رسالة…',
      send: 'إرسال',
      attach: 'إرفاق صورة',
      typing: 'بيكتب…',
      typing_named: '{name} بيكتب…',
      statuses: 'الحالات',
      statuses_hint: 'تختفي بعد 24 ساعة',
      new_status: 'حالة جديدة',
      new: 'جديد',
      nav_chats: 'المحادثات',
      nav_statuses: 'الحالات',
      nav_new: 'جديد',
      group_new: 'مجموعة جديدة',
      group_name_ph: 'اسم المجموعة',
      group_create: 'إنشاء المجموعة',
      channel_new: 'قناة جديدة',
      channel_note: 'القناة للنشر بس: صاحبها اللي بيكتب والباقي بيقرأ.',
      channel_name_ph: 'اسم القناة',
      channel_create: 'إنشاء القناة',
      discover: 'اكتشف',
      close: 'إغلاق',
      prev: 'السابق',
      next: 'التالي',
      status_write_ph: 'اكتب حاجة…',
      cancel: 'إلغاء',
      post: 'نشر',
      sec_public: 'عام',
      sec_groups: 'المجموعات',
      sec_channels: 'القنوات',
      sec_dms: 'محادثات خاصة',
      public_room: 'العامة',
      public_room_all: 'الغرفة العامة — كل الناس',
      dm: 'محادثة خاصة',
      members_1: 'عضو واحد',
      members_n: '{n} أعضاء',
      channel_subs_1: 'قناة — مشترك واحد',
      channel_subs_n: 'قناة — {n} مشترك',
      you_prefix: 'انت: ',
      photo: 'صورة',
      no_search_results: 'مفيش نتايج للبحث ده',
      no_messages: 'مفيش رسايل لسه.\nابدأ انت بأول رسالة.',
      your_channel: 'قناتك — انت اللي بتنشر',
      channel_readonly: 'قناة — قراءة فقط',
      my_status: 'حالتي',
      tap_add_status: 'اضغط لإضافة حالة',
      statuses_edit_1: 'حالة واحدة — اضغط للتعديل',
      statuses_edit_n: '{n} حالة — اضغط للتعديل',
      statuses_count_1: 'حالة واحدة',
      statuses_count_n: '{n} حالة',
      recent_updates: 'حالات حديثة',
      no_statuses: 'مفيش حالات من حد تاني دلوقتي.\nالحالات بتختفي لوحدها بعد 24 ساعة.',
      no_other_users: 'مفيش مستخدمين تانيين لسه.',
      no_discover: 'مفيش مجموعات أو قنوات تانية دلوقتي.',
      follow: 'متابعة',
      join: 'انضمام',
      group_word: 'مجموعة',
      channel_word: 'قناة',
      done: 'تم',
      need_group_name: 'اكتب اسم للمجموعة',
      group_created: 'اتعملت المجموعة',
      need_channel_name: 'اكتب اسم للقناة',
      channel_created: 'اتعملت القناة',
      image_unreadable: 'الصورة مش مقروءة',
      need_text_or_photo: 'اكتب نص أو اختار صورة',
      status_posted: 'نشرت الحالة',
      pick_photo: 'اختار صورة',
      err_generic: 'حصل خطأ، جرب تاني',
      photo_alt: 'صورة',
      status_alt: 'حالة',
      offline_note: 'مفيش نت — الرسايل هتتبعت أول ما النت يرجع',
      pending_note: 'لسه هتتبعت',
      need_net_first: 'محتاج نت أول مرة عشان تسجل الدخول',
      back_online: 'رجع النت ✅'
    },
    en: {
      app_name: 'Arab Chat',
      tagline: 'Simple. Fast. Yours.',
      auth_login_sub: 'Sign in and start talking',
      auth_register_sub: 'Create your account in seconds',
      username: 'Username',
      username_ph: 'e.g. Yousef',
      password: 'Password',
      password_ph: 'At least 6 characters',
      sign_in: 'Sign in',
      create_account: 'Create account',
      to_register: 'No account? Create one',
      to_login: 'Already have an account? Sign in',
      search_ph: 'Search chats or people…',
      new_chat: 'New chat',
      logout: 'Log out',
      back: 'Back',
      msg_ph: 'Type a message…',
      send: 'Send',
      attach: 'Attach a photo',
      typing: 'typing…',
      typing_named: '{name} is typing…',
      statuses: 'Statuses',
      statuses_hint: 'Disappear after 24 hours',
      new_status: 'New status',
      new: 'New',
      nav_chats: 'Chats',
      nav_statuses: 'Statuses',
      nav_new: 'New',
      group_new: 'New group',
      group_name_ph: 'Group name',
      group_create: 'Create group',
      channel_new: 'New channel',
      channel_note: 'Channels are broadcast-only: the owner posts, everyone else reads.',
      channel_name_ph: 'Channel name',
      channel_create: 'Create channel',
      discover: 'Discover',
      close: 'Close',
      prev: 'Previous',
      next: 'Next',
      status_write_ph: 'Write something…',
      cancel: 'Cancel',
      post: 'Post',
      sec_public: 'Public',
      sec_groups: 'Groups',
      sec_channels: 'Channels',
      sec_dms: 'Direct messages',
      public_room: 'Public room',
      public_room_all: 'Public room — everyone',
      dm: 'Direct message',
      members_1: '1 member',
      members_n: '{n} members',
      channel_subs_1: 'Channel — 1 subscriber',
      channel_subs_n: 'Channel — {n} subscribers',
      you_prefix: 'You: ',
      photo: 'Photo',
      no_search_results: 'No results for that search',
      no_messages: 'No messages yet.\nStart the conversation.',
      your_channel: 'Your channel — you can post',
      channel_readonly: 'Channel — read only',
      my_status: 'My status',
      tap_add_status: 'Tap to add a status',
      statuses_edit_1: '1 status — tap to edit',
      statuses_edit_n: '{n} statuses — tap to edit',
      statuses_count_1: '1 status',
      statuses_count_n: '{n} statuses',
      recent_updates: 'Recent updates',
      no_statuses: 'No updates from anyone yet.\nStatuses disappear after 24 hours.',
      no_other_users: 'No other users yet.',
      no_discover: 'No other groups or channels yet.',
      follow: 'Follow',
      join: 'Join',
      group_word: 'group',
      channel_word: 'channel',
      done: 'Done',
      need_group_name: 'Write a group name',
      group_created: 'Group created',
      need_channel_name: 'Write a channel name',
      channel_created: 'Channel created',
      image_unreadable: 'Could not read that image',
      need_text_or_photo: 'Write something or pick a photo',
      status_posted: 'Status posted',
      pick_photo: 'Pick a photo',
      err_generic: 'Something went wrong, try again',
      photo_alt: 'Photo',
      status_alt: 'Status',
      offline_note: 'No connection — messages will send when you are back online',
      pending_note: 'Waiting to send',
      need_net_first: 'You need a connection the first time you sign in',
      back_online: 'Back online ✅'
    }
  };

  /* رسايل السيرفر بالعربي — ترجمة للإنجليزي */
  var SERVER_EN = {
    'اسم المستخدم أو كلمة السر غلط': 'Wrong username or password',
    'الاسم ده محجوز، جرب اسم تاني': 'That username is taken, try another',
    'اكتب اسم المستخدم وكلمة السر': 'Enter a username and password',
    'اسم المستخدم لازم يكون من 2 إلى 24 حرف': 'Username must be 2 to 24 characters',
    'اسم المستخدم يقبل حروف وأرقام و _ . - فقط': 'Username can use letters, numbers, _ . - only',
    'كلمة السر لازم تكون 6 أحرف على الأقل': 'Password must be at least 6 characters',
    'الرسالة فاضية': 'The message is empty',
    'الرسالة طويلة جداً (الحد 2000 حرف)': 'Message is too long (2000 characters max)',
    'لازم تسجل الدخول الأول': 'Please sign in first',
    'المستخدم مش موجود': 'User not found',
    'مش ممكن تبعت لنفسك': 'You cannot message yourself',
    'المحادثة مش موجودة': 'Conversation not found',
    'نوع المحادثة غلط': 'Wrong conversation type',
    'انت مش عضو هنا': 'You are not a member here',
    'القناة دي للقراءة بس، صاحبها اللي بينشر': 'This channel is read-only, only the owner posts',
    'نوع الرسالة غلط': 'Wrong message type',
    'اكتب اسم للمجموعة (حرفين على الأقل)': 'Write a group name (2 characters minimum)',
    'اكتب اسم للقناة (حرفين على الأقل)': 'Write a channel name (2 characters minimum)',
    'المجموعة أو القناة مش موجودة': 'Group or channel not found',
    'مش موجود': 'Not found',
    'الحالة مش موجودة': 'Status not found',
    'الصورة غير مدعومة أو كبيرة (الحد 4 ميجا)': 'Image not supported or too large (4 MB max)',
    'اكتب نص أو اختار صورة للحالة': 'Write something or pick a photo for your status'
  };

  var LANG = 'ar';
  var THEME = 'light';
  try {
    LANG = localStorage.getItem('lang') === 'en' ? 'en' : 'ar';
    var savedTheme = localStorage.getItem('theme');
    if (savedTheme === 'dark' || savedTheme === 'light') THEME = savedTheme;
    else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) THEME = 'dark';
  } catch (e) {}

  function t(name, vars) {
    var table = STRINGS[LANG] || STRINGS.ar;
    var text = table[name] != null ? table[name] : (STRINGS.ar[name] != null ? STRINGS.ar[name] : name);
    if (vars) {
      Object.keys(vars).forEach(function (k) { text = text.replace('{' + k + '}', vars[k]); });
    }
    return text;
  }

  function countKey(base, n) { return n === 1 ? base + '_1' : base + '_n'; }

  function serverText(message) {
    if (!message) return t('err_generic');
    if (LANG === 'ar') return message;
    return SERVER_EN[message] || message;
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', THEME);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEME === 'dark' ? '#0e1a1d' : '#0e7c6b');
    try { localStorage.setItem('theme', THEME); } catch (e) {}
  }

  function applyLang() {
    document.documentElement.lang = LANG;
    document.documentElement.dir = LANG === 'ar' ? 'rtl' : 'ltr';
    document.title = t('app_name');
    try { localStorage.setItem('lang', LANG); } catch (e) {}

    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (node) {
      node.textContent = t(node.getAttribute('data-i18n'));
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-ph]'), function (node) {
      node.placeholder = t(node.getAttribute('data-i18n-ph'));
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-title]'), function (node) {
      var value = t(node.getAttribute('data-i18n-title'));
      node.title = value;
      node.setAttribute('aria-label', value);
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-lang-toggle]'), function (node) {
      node.textContent = LANG === 'ar' ? 'EN' : 'ع';
      node.title = LANG === 'ar' ? 'Switch to English' : 'التبديل للعربية';
    });

    setAuthMode(S.authMode);
    el('typing-text').textContent = t('typing');

    if (S.me) {
      if (S.chat && S.chat.scope === 'public') S.chat.title = t('public_room');
      renderChatList();
      renderNew();
      if (S.view === 'chat' && S.chat) {
        el('chat-title').textContent = S.chat.title;
        renderMessages();
      }
      if (S.view === 'status') renderStatusList();
    }
    if (S.viewer) paintViewer();
  }

  Array.prototype.forEach.call(document.querySelectorAll('[data-lang-toggle]'), function (btn) {
    btn.addEventListener('click', function () {
      LANG = LANG === 'ar' ? 'en' : 'ar';
      applyLang();
    });
  });

  Array.prototype.forEach.call(document.querySelectorAll('[data-theme-toggle]'), function (btn) {
    btn.addEventListener('click', function () {
      THEME = THEME === 'dark' ? 'light' : 'dark';
      applyTheme();
    });
  });

  /* ======================= تخزين محلي (عشان يشتغل من غير نت) ======================= */
  var DB_NAME = 'arabchat-offline';
  var DB_VERSION = 1;
  var dbPromise = null;
  var offline = false;

  function idb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error('no indexeddb')); return; }
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('msgs')) db.createObjectStore('msgs');
        if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'localId' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('idb error')); };
    }).catch(function (err) { dbPromise = null; throw err; });
    return dbPromise;
  }

  function idbStore(name, mode) {
    return idb().then(function (db) {
      return db.transaction(name, mode || 'readonly').objectStore(name);
    });
  }

  function idbGet(name, key) {
    return idbStore(name).then(function (s) {
      return new Promise(function (resolve, reject) {
        var req = s.get(key);
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
    }).catch(function () { return undefined; });
  }

  function idbAll(name) {
    return idbStore(name).then(function (s) {
      return new Promise(function (resolve, reject) {
        var req = s.getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { reject(req.error); };
      });
    }).catch(function () { return []; });
  }

  function idbPut(name, key, value) {
    return idbStore(name, 'readwrite').then(function (s) {
      return new Promise(function (resolve, reject) {
        var req = key == null ? s.put(value) : s.put(value, key);
        req.onsuccess = function () { resolve(true); };
        req.onerror = function () { reject(req.error); };
      });
    }).catch(function () { return false; });
  }

  function idbDel(name, key) {
    return idbStore(name, 'readwrite').then(function (s) {
      return new Promise(function (resolve, reject) {
        var req = s.delete(key);
        req.onsuccess = function () { resolve(true); };
        req.onerror = function () { reject(req.error); };
      });
    }).catch(function () { return false; });
  }

  function idbClear(name) {
    return idbStore(name, 'readwrite').then(function (s) {
      return new Promise(function (resolve) {
        var req = s.clear();
        req.onsuccess = function () { resolve(true); };
        req.onerror = function () { resolve(false); };
      });
    }).catch(function () { return false; });
  }

  function pathForKey(k) {
    if (k === 'public') return '/api/messages?scope=public';
    var parts = String(k).split(':');
    return '/api/messages?scope=' + parts[0] + '&id=' + parts[1];
  }

  function chatKeyFromPath(path) {
    if (path.indexOf('/api/messages?') !== 0) return null;
    var scope = /[?&]scope=([a-z]+)/.exec(path);
    if (!scope) return null;
    if (scope[1] === 'public') return 'public';
    var id = /[?&]id=(\d+)/.exec(path);
    return scope[1] + ':' + (id ? id[1] : '');
  }

  function cacheRead(path) {
    var k = chatKeyFromPath(path);
    if (k) {
      return idbGet('msgs', k).then(function (row) {
        return row && row.list ? { messages: row.list } : undefined;
      });
    }
    if (path === '/api/statuses') return idbGet('kv', 'statuses').then(function (v) { return v ? { statuses: v } : undefined; });
    if (path === '/api/overview') return idbGet('kv', 'overview').then(function (v) { return v ? { last: v } : undefined; });
    if (path === '/api/conversations') return idbGet('kv', 'conversations');
    if (path === '/api/me') return idbGet('kv', 'me').then(function (v) { return v ? { user: v } : undefined; });
    return Promise.resolve(undefined);
  }

  function cacheWrite(path, data) {
    if (!data) return Promise.resolve(false);
    var k = chatKeyFromPath(path);
    if (k && data.messages) return idbPut('msgs', k, { list: data.messages, savedAt: Date.now() });
    if (path === '/api/statuses' && data.statuses) return idbPut('kv', 'statuses', data.statuses);
    if (path === '/api/overview' && data.last) return idbPut('kv', 'overview', data.last);
    if (path === '/api/conversations') return idbPut('kv', 'conversations', data);
    if (path === '/api/me' && data.user) return idbPut('kv', 'me', data.user);
    return Promise.resolve(false);
  }

  function saveChatCache(k, list) {
    if (!k || !list) return Promise.resolve(false);
    return idbPut('msgs', k, { list: list, savedAt: Date.now() });
  }

  function clearLocal() {
    return Promise.all(['kv', 'msgs', 'outbox'].map(idbClear)).catch(function () {});
  }

  /* ======================= حالة الاتصال ======================= */
  function setOffline(on) {
    offline = !!on;
    var bar = el('offline-bar');
    if (bar) bar.hidden = !offline;
    document.documentElement.classList.toggle('is-offline', offline);
  }

  function markOffline() { if (!offline) setOffline(true); }
  function markOnline() { if (offline) setOffline(false); }

  function ping() {
    return fetch('/healthz', { cache: 'no-store' })
      .then(function (res) { return !!res && res.ok; })
      .catch(function () { return false; });
  }

  /* ======================= أدوات ======================= */
  function api(path, options) {
    options = options || {};
    var method = options.method || 'GET';
    return fetch(path, {
      method: method,
      headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
      credentials: 'same-origin',
      body: options.body ? JSON.stringify(options.body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error(serverText((data && data.error) || t('err_generic')));
          err.status = res.status;
          throw err;
        }
        if (method === 'GET') {
          if (path.indexOf('/api/messages?') !== 0) cacheWrite(path, data);
          markOnline();
        }
        return data;
      });
    }, function (netErr) {
      // الشبكة وقعت: نرجع اللي متخزن، ولو مفيش نرمي الخطأ زي ما هو
      if (method !== 'GET') throw netErr;
      return cacheRead(path).then(function (cached) {
        if (cached === undefined) throw netErr;
        markOffline();
        return cached;
      });
    });
  }

  function toast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { toastEl.hidden = true; }, 2200);
  }

  function initial(name) { return name ? String(name).trim().charAt(0) : '؟'; }

  /* لون الصورة الرمزية بيتحسب من الاسم */
  function hueFor(name) {
    var text = String(name || '');
    var hash = 0;
    for (var i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) % 360;
    return hash;
  }

  function paintAvatar(node, name) {
    if (!node) return;
    node.style.setProperty('--av-h', String(hueFor(name)));
  }

  function timeLabel(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var now = new Date();
    var sameDay = d.toDateString() === now.toDateString();
    try {
      var locale = LANG === 'ar' ? 'ar-EG' : 'en-GB';
      if (sameDay) return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
      return d.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
    } catch (e) {
      return d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0');
    }
  }

  function el2(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    if (className && className.indexOf('avatar') === 0 && text != null) paintAvatar(node, text);
    return node;
  }

  /* ======================= الدخول ======================= */
  function setAuthMode(mode) {
    S.authMode = mode;
    var isLogin = mode === 'login';
    el('auth-sub').textContent = isLogin ? t('auth_login_sub') : t('auth_register_sub');
    el('auth-submit').textContent = isLogin ? t('sign_in') : t('create_account');
    el('auth-toggle').textContent = isLogin ? t('to_register') : t('to_login');
    el('password').autocomplete = isLogin ? 'current-password' : 'new-password';
    el('auth-error').hidden = true;
  }

  el('auth-toggle').addEventListener('click', function () {
    setAuthMode(S.authMode === 'login' ? 'register' : 'login');
    el('username').focus();
  });

  el('auth-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var errorBox = el('auth-error');
    var submit = el('auth-submit');
    errorBox.hidden = true;
    submit.disabled = true;
    api('/api/' + (S.authMode === 'login' ? 'login' : 'register'), {
      method: 'POST',
      body: { username: el('username').value.trim(), password: el('password').value }
    }).then(function (data) {
      S.me = data.user;
      idbPut('kv', 'me', data.user);
      el('password').value = '';
      return boot();
    }).catch(function (err) {
      errorBox.textContent = err.message;
      errorBox.hidden = false;
    }).then(function () { submit.disabled = false; });
  });

  el('logout').addEventListener('click', function () {
    api('/api/logout', { method: 'POST' }).catch(function () {}).then(function () {
      if (S.socket) { S.socket.disconnect(); S.socket = null; }
      S.me = null; S.chat = null; S.messages = {}; S.unread = {}; S.last = {};
      clearLocal();
      appScreen.hidden = true;
      authScreen.hidden = false;
      setOffline(false);
      setAuthMode('login');
    });
  });

  /* ======================= التنقل ======================= */
  function showView(name) {
    S.view = name;
    ['chats', 'chat', 'status', 'new'].forEach(function (view) {
      var node = el('view-' + view);
      if (!node) return;
      var active = view === name;
      node.hidden = !active;
      if (active) { node.style.animation = 'none'; void node.offsetWidth; node.style.animation = ''; }
    });
    var nav = document.querySelector('.bottom-nav');
    if (nav) nav.hidden = (name === 'chat');
    Array.prototype.forEach.call(document.querySelectorAll('.nav-btn'), function (btn) {
      btn.classList.toggle('active', btn.getAttribute('data-nav') === (name === 'chat' ? 'chats' : name));
    });
    if (name === 'status') loadStatuses();
    if (name === 'new') renderNew();
    if (name === 'chats') renderChatList();
  }

  Array.prototype.forEach.call(document.querySelectorAll('.nav-btn'), function (btn) {
    btn.addEventListener('click', function () { showView(btn.getAttribute('data-nav')); });
  });

  el('fab').addEventListener('click', function () { showView('new'); });

  /* ======================= قائمة المحادثات ======================= */
  function chatRows() {
    var rows = [];
    rows.push({
      k: 'public', scope: 'public', id: null,
      title: t('public_room'), avatar: 'ع',
      sub: S.last.public ? previewText(S.last.public) : t('public_room_all')
    });

    S.groups.forEach(function (g) {
      rows.push({
        k: 'group:' + g.id, scope: 'group', id: g.id,
        title: g.name, avatar: initial(g.name),
        sub: S.last['group:' + g.id] ? previewText(S.last['group:' + g.id]) : t(countKey('members', g.members.length), { n: g.members.length })
      });
    });

    S.channels.forEach(function (c) {
      rows.push({
        k: 'channel:' + c.id, scope: 'channel', id: c.id,
        title: c.name, avatar: initial(c.name),
        sub: S.last['channel:' + c.id] ? previewText(S.last['channel:' + c.id]) : t(countKey('channel_subs', c.members.length), { n: c.members.length })
      });
    });

    S.users.forEach(function (u) {
      rows.push({
        k: 'dm:' + u.id, scope: 'dm', id: u.id,
        title: u.username, avatar: initial(u.username),
        sub: S.last['dm:' + u.id] ? previewText(S.last['dm:' + u.id]) : t('dm')
      });
    });

    var search = S.search.trim().toLowerCase();
    if (search) rows = rows.filter(function (r) { return r.title.toLowerCase().indexOf(search) >= 0; });
    return rows;
  }

  function previewText(msg) {
    var mine = S.me && msg.from && msg.from.id === S.me.id;
    var body = msg.body || '';
    if (!body && msg.image) body = t('photo');
    if (body.length > 34) body = body.slice(0, 34) + '…';
    return (mine ? t('you_prefix') : '') + body;
  }

  function renderChatList() {
    var box = el('chat-list');
    box.textContent = '';
    var rows = chatRows();

    if (!rows.length) {
      box.appendChild(el2('div', 'empty-state', t('no_search_results')));
      return;
    }

    var lastSection = null;
    rows.forEach(function (row) {
      var section = row.scope === 'public' ? t('sec_public') : row.scope === 'group' ? t('sec_groups') : row.scope === 'channel' ? t('sec_channels') : t('sec_dms');
      if (section !== lastSection) {
        box.appendChild(el2('div', 'section-label', section));
        lastSection = section;
      }

      var btn = el2('button', 'chat-row');
      btn.type = 'button';
      btn.appendChild(el2('span', 'avatar', row.avatar));

      var body = el2('div', 'chat-row-body');
      var top = el2('div', 'chat-row-top');
      top.appendChild(el2('span', 'chat-row-name', row.title));

      var right = el2('span', 'chat-row-time');
      var lastMsg = S.last[row.k];
      if (lastMsg) right.textContent = timeLabel(lastMsg.created_at);
      top.appendChild(right);

      var unread = S.unread[row.k];
      if (unread) top.appendChild(el2('span', 'badge', String(unread)));

      body.appendChild(top);
      body.appendChild(el2('div', 'chat-row-sub', row.sub));
      btn.appendChild(body);

      btn.addEventListener('click', function () {
        openChat({ scope: row.scope, id: row.id, title: row.title, avatar: row.avatar });
      });

      box.appendChild(btn);
    });
  }

  el('search').addEventListener('input', function (event) {
    S.search = event.target.value;
    renderChatList();
  });

  /* ======================= المحادثة ======================= */
  function openChat(chat) {
    S.chat = chat;
    chat.k = key(chat.scope, chat.id);
    S.unread[chat.k] = 0;
    el('chat-title').textContent = chat.title;
    el('chat-avatar').textContent = chat.avatar || initial(chat.title);
    paintAvatar(el('chat-avatar'), el('chat-avatar').textContent);
    el('chat-sub').textContent = '';
    if (window.ArabCalls) window.ArabCalls.setPeer(chat.scope === 'dm' ? { id: chat.id, name: chat.title } : null);
    hideTyping();
    showView('chat');
    renderMessages();
    loadMessages(chat);
  }

  function loadMessages(chat) {
    var query = '/api/messages?scope=' + chat.scope + (chat.id ? '&id=' + chat.id : '');
    return api(query).then(function (data) {
      S.messages[chat.k] = data.messages;
      return mergePending(chat.k, S.messages[chat.k]);
    }).then(function () {
      var list = S.messages[chat.k] || [];
      if (list.length) S.last[chat.k] = list[list.length - 1];
      saveChatCache(chat.k, list);
      if (S.chat && S.chat.k === chat.k) renderMessages();
      if (S.view === 'chats') renderChatList();
    }).catch(function (err) { toast(err.message); });
  }

  /* الرسايل اللي لسه في طابور الإرسال لازم تفضل ظاهرة بعد أي تحديث */
  function mergePending(k, list) {
    return idbAll('outbox').then(function (rows) {
      rows.forEach(function (row) {
        if (row.key !== k) return;
        var exists = list.some(function (m) { return m.id === row.localId; });
        if (!exists) list.push(pendingMessage(row));
      });
      return list;
    });
  }

  function pendingMessage(row) {
    var p = row.payload || {};
    return {
      id: row.localId,
      scope: p.scope,
      body: p.body || '',
      image: p.image || null,
      created_at: new Date(row.createdAt || Date.now()).toISOString(),
      from: { id: S.me ? S.me.id : 0, username: S.me ? S.me.username : '' },
      dmUserId: p.scope === 'dm' ? p.id : undefined,
      conversationId: p.scope === 'group' || p.scope === 'channel' ? p.id : undefined,
      pending: true
    };
  }

  function bubbleNode(msg) {
    var mine = S.me && msg.from && msg.from.id === S.me.id;
    var node = el2('div', 'bubble' + (mine ? ' mine' : ''));
    if (!mine && (S.chat.scope === 'public' || S.chat.scope === 'group' || S.chat.scope === 'channel')) {
      node.appendChild(el2('span', 'author', msg.from.username));
    }
    if (msg.image) {
      var img = document.createElement('img');
      img.className = 'bubble-img';
      img.src = msg.image;
      img.alt = t('photo_alt');
      img.loading = 'lazy';
      node.appendChild(img);
    }
    if (msg.body) node.appendChild(el2('div', 'body', msg.body));
    var meta = el2('div', 'meta');
    meta.appendChild(el2('span', null, timeLabel(msg.created_at)));
    if (mine) {
      var tick = el2('span', 'tick', msg.pending ? '⏳' : '✓');
      if (msg.pending) {
        node.classList.add('pending');
        tick.title = t('pending_note');
      }
      meta.appendChild(tick);
    }
    node.appendChild(meta);
    return node;
  }

  /* أول وآخر فقاعة في كل مجموعة رسايل */
  function decorateBubbles() {
    var nodes = messagesBox.children;
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (!node.classList || !node.classList.contains('bubble')) continue;
      var prev = nodes[i - 1];
      var next = nodes[i + 1];
      var mine = node.classList.contains('mine');
      var samePrev = prev && prev.classList && prev.classList.contains('bubble') && prev.classList.contains('mine') === mine;
      var sameNext = next && next.classList && next.classList.contains('bubble') && next.classList.contains('mine') === mine;
      node.classList.toggle('first', !samePrev);
      node.classList.toggle('last', !sameNext);
    }
  }

  function renderMessages() {
    var chat = S.chat;
    if (!chat) return;
    messagesBox.textContent = '';
    var list = S.messages[chat.k] || [];

    var isChannel = chat.scope === 'channel';
    var channel = isChannel ? findChannel(chat.id) : null;
    var canPost = !isChannel || (channel && channel.role === 'owner');
    el('composer').hidden = !canPost;

    if (!list.length) {
      messagesBox.appendChild(el2('div', 'empty-state', t('no_messages')));
    } else {
      list.forEach(function (msg) { messagesBox.appendChild(bubbleNode(msg)); });
    }
    decorateBubbles();

    if (chat.scope === 'group') {
      var group = findGroup(chat.id);
      if (group) el('chat-sub').textContent = t(countKey('members', group.members.length), { n: group.members.length });
    } else if (isChannel) {
      el('chat-sub').textContent = channel && channel.role === 'owner' ? t('your_channel') : t('channel_readonly');
    } else if (chat.scope === 'public') {
      el('chat-sub').textContent = t('public_room_all');
    } else {
      el('chat-sub').textContent = t('dm');
    }

    messagesBox.scrollTop = messagesBox.scrollHeight;
  }

  function findGroup(id) {
    for (var i = 0; i < S.groups.length; i++) if (S.groups[i].id === id) return S.groups[i];
    return null;
  }

  function findChannel(id) {
    for (var i = 0; i < S.channels.length; i++) if (S.channels[i].id === id) return S.channels[i];
    return null;
  }

  el('chat-back').addEventListener('click', function () { showView('chats'); });

  el('composer').addEventListener('submit', function (event) {
    event.preventDefault();
    var input = el('message-input');
    var text = input.value.trim();
    if (!text || !S.chat) return;
    input.value = '';
    sendChatMessage({ scope: S.chat.scope, id: S.chat.id, body: text });
    input.focus();
  });

  /* ======================= إرسال + طابور الرسايل ======================= */
  function sendChatMessage(payload, targetChat) {
    var chat = targetChat || S.chat;
    if (!chat) return;
    var localId = 'local-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    var local = {
      id: localId,
      scope: payload.scope,
      body: payload.body || '',
      image: payload.image || null,
      created_at: new Date().toISOString(),
      from: { id: S.me.id, username: S.me.username },
      dmUserId: payload.scope === 'dm' ? payload.id : undefined,
      conversationId: payload.scope === 'group' || payload.scope === 'channel' ? payload.id : undefined,
      pending: true
    };
    if (!S.messages[chat.k]) S.messages[chat.k] = [];
    S.messages[chat.k].push(local);
    S.last[chat.k] = local;
    if (S.view === 'chat') {
      messagesBox.appendChild(bubbleNode(local));
      decorateBubbles();
      messagesBox.scrollTop = messagesBox.scrollHeight;
    }
    renderChatList();
    saveChatCache(chat.k, S.messages[chat.k]);

    transmit(payload).then(function (serverMsg) {
      markOnline();
      replaceLocal(localId, serverMsg);
    }, function (err) {
      if (err && err.status) { dropLocal(localId); toast(err.message); return; }
      // مفيش نت: الرسالة تفضل في الطابور وتتبعت لوحدها
      queueMessage(payload, chat.k, localId);
    });
  }

  /* بيبعت عبر السوكيت لو متصل، وإلا عن طريق الـ API */
  function transmit(payload) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        reject(new Error('timeout'));
      }, 9000);

      function finish(err, msg) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve(msg);
      }

      if (S.socket && S.socket.connected) {
        S.socket.emit('message:send', payload, function (res) {
          if (res && res.error) {
            var err = new Error(serverText(res.error));
            err.status = 400;
            finish(err);
            return;
          }
          finish(null, (res && res.message) || null);
        });
        return;
      }

      api('/api/messages', { method: 'POST', body: payload }).then(function (data) {
        finish(null, data.message);
      }, function (err) {
        finish(err);
      });
    });
  }

  function queueMessage(payload, k, localId) {
    return idbPut('outbox', null, {
      localId: localId,
      key: k,
      payload: payload,
      createdAt: Date.now(),
      attempts: 0
    });
  }

  function replaceLocal(localId, msg) {
    if (!msg) return;
    var k = messageKey(msg);
    var list = S.messages[k];
    if (!list) { handleIncoming(msg); return; }
    var idx = -1;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === localId) { idx = i; break; }
    }
    var exists = list.some(function (m) { return m.id === msg.id; });
    if (idx >= 0) {
      // لو السيرفر بعت الرسالة في السوكيت قبل الرد، نشيل المؤقتة بدل ما تتكرر
      if (exists) list.splice(idx, 1);
      else list[idx] = msg;
    } else if (!exists) {
      list.push(msg);
    }
    list.sort(function (a, b) { return new Date(a.created_at) - new Date(b.created_at); });
    S.last[k] = list[list.length - 1];
    saveChatCache(k, list);
    if (S.chat && S.chat.k === k && S.view === 'chat') renderMessages();
    renderChatList();
  }

  function dropLocal(localId) {
    Object.keys(S.messages).forEach(function (k) {
      var list = S.messages[k];
      for (var i = list.length - 1; i >= 0; i--) {
        if (list[i].id === localId) {
          list.splice(i, 1);
          if (!list.length) delete S.messages[k];
          else S.last[k] = list[list.length - 1];
        }
      }
      saveChatCache(k, S.messages[k] || []);
    });
    idbDel('outbox', localId);
    if (S.view === 'chat') renderMessages();
    renderChatList();
  }

  var flushing = false;
  function flushOutbox() {
    if (flushing) return Promise.resolve();
    flushing = true;
    return idbAll('outbox').then(function (rows) {
      rows.sort(function (a, b) { return a.createdAt - b.createdAt; });
      return rows.reduce(function (chain, row) {
        return chain.then(function () { return sendQueued(row); });
      }, Promise.resolve());
    }).catch(function () {}).then(function () { flushing = false; });
  }

  function sendQueued(row) {
    if (navigator.onLine === false) return Promise.resolve();
    return transmit(row.payload).then(function (msg) {
      return idbDel('outbox', row.localId).then(function () {
        markOnline();
        if (msg) replaceLocal(row.localId, msg);
        else dropLocal(row.localId);
      });
    }, function (err) {
      if (err && err.status) {
        return idbDel('outbox', row.localId).then(function () {
          dropLocal(row.localId);
          toast(err.message);
        });
      }
      row.attempts = (row.attempts || 0) + 1;
      return idbPut('outbox', null, row);
    });
  }

  function syncNow() {
    if (!S.me) return;
    flushOutbox();
    refreshConversations().catch(function () {});
    if (S.chat) loadMessages(S.chat);
  }

  window.addEventListener('online', function () {
    ping().then(function (ok) { if (ok) { markOnline(); syncNow(); } });
  });

  window.addEventListener('offline', function () { setOffline(true); });

  setInterval(function () {
    if (!S.me) return;
    if (offline || navigator.onLine === false) {
      ping().then(function (ok) { if (ok) { markOnline(); syncNow(); } });
      return;
    }
    idbAll('outbox').then(function (rows) { if (rows.length) flushOutbox(); });
  }, 20000);

  /* مؤشر الكتابة */
  var typingTimer = null;
  var typingSentAt = 0;

  function sendTyping() {
    if (!S.chat || !S.socket || !S.socket.connected) return;
    var now = Date.now();
    if (now - typingSentAt < 2500) return;
    typingSentAt = now;
    S.socket.emit('typing', { scope: S.chat.scope, id: S.chat.id });
  }

  function showTyping(name) {
    var box = el('typing');
    if (!box) return;
    el('typing-text').textContent = name ? t('typing_named', { name: name }) : t('typing');
    box.hidden = false;
    clearTimeout(typingTimer);
    typingTimer = setTimeout(function () { box.hidden = true; }, 3200);
  }

  function hideTyping() {
    clearTimeout(typingTimer);
    var box = el('typing');
    if (box) box.hidden = true;
  }

  el('message-input').addEventListener('input', sendTyping);

  /* إرفاق صورة في المحادثة */
  el('attach').addEventListener('click', function () { el('chat-image').click(); });

  el('chat-image').addEventListener('change', function (event) {
    var file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file || !S.chat) return;
    if (!/^image\//.test(file.type)) { toast(t('pick_photo')); return; }
    var chat = S.chat;
    resizeImage(file, function (dataUrl) {
      if (!chat) return;
      sendChatMessage({ scope: chat.scope, id: chat.id, body: '', image: dataUrl }, chat);
    });
  });

  /* ======================= السوكيت ======================= */
  function messageKey(msg) {
    if (msg.scope === 'public') return 'public';
    if (msg.scope === 'dm') return 'dm:' + (msg.from.id === S.me.id ? msg.dmUserId : msg.from.id);
    return msg.scope + ':' + msg.conversationId;
  }

  function handleIncoming(msg) {
    var k = messageKey(msg);
    var list = S.messages[k];
    if (list && !list.some(function (m) { return m.id === msg.id; })) list.push(msg);
    S.last[k] = msg;

    if (S.chat && S.chat.k === k) {
      hideTyping();
      if (S.view === 'chat') {
        messagesBox.appendChild(bubbleNode(msg));
        decorateBubbles();
        messagesBox.scrollTop = messagesBox.scrollHeight;
      }
    } else {
      S.unread[k] = (S.unread[k] || 0) + 1;
    }
    if (S.view === 'chats') renderChatList();
  }

  function connectSocket() {
    if (S.socket) return;
    S.socket = io();
    if (window.ArabCalls) window.ArabCalls.attach(S);
    S.socket.on('connect', function () {
      markOnline();
      flushOutbox();
      if (S.me) refreshConversations().catch(function () {});
      if (S.chat) loadMessages(S.chat);
    });
    S.socket.on('disconnect', function () {
      if (navigator.onLine === false) setOffline(true);
    });
    S.socket.on('message:new', handleIncoming);
    S.socket.on('status:new', function () {
      if (S.view === 'status') loadStatuses();
    });
    S.socket.on('typing', function (data) {
      if (!data || !data.from || (S.me && data.from.id === S.me.id)) return;
      if (!S.chat || S.view !== 'chat') return;
      var k = messageKey({ scope: data.scope, conversationId: data.conversationId, dmUserId: data.dmUserId, from: data.from });
      if (k !== S.chat.k) return;
      showTyping(data.from.username);
    });
    S.socket.on('connect_error', function (err) {
      if (err && err.message === 'unauthorized') {
        S.me = null;
        appScreen.hidden = true;
        authScreen.hidden = false;
        setAuthMode('login');
      }
    });
  }

  /* ======================= الحالات ======================= */
  function loadStatuses() {
    api('/api/statuses').then(function (data) {
      S.statuses = data.statuses;
      renderStatusList();
    }).catch(function (err) { toast(err.message); });
  }

  function renderStatusList() {
    var box = el('status-list');
    box.textContent = '';

    var mine = S.statuses.filter(function (g) { return S.me && g.user.id === S.me.id; })[0];
    var mineRow = el2('button', 'status-row');
    mineRow.type = 'button';
    var mineRing = el2('span', 'status-ring' + (mine ? '' : ' seen'));
    mineRing.appendChild(el2('span', 'avatar', initial(S.me ? S.me.username : '؟')));
    mineRow.appendChild(mineRing);
    var mineInfo = el2('div', 'status-info');
    mineInfo.appendChild(el2('div', 'status-name', t('my_status')));
    mineInfo.appendChild(el2('div', 'status-sub', mine ? t(countKey('statuses_edit', mine.items.length), { n: mine.items.length }) : t('tap_add_status')));
    mineRow.appendChild(mineInfo);
    mineRow.addEventListener('click', function () { openCompose(); });
    box.appendChild(mineRow);

    var others = S.statuses.filter(function (g) { return !S.me || g.user.id !== S.me.id; });
    if (!others.length) {
      box.appendChild(el2('div', 'empty-state', t('no_statuses')));
      return;
    }

    box.appendChild(el2('div', 'section-label', t('recent_updates')));
    others.forEach(function (group, index) {
      var row = el2('button', 'status-row');
      row.type = 'button';
      var ring = el2('span', 'status-ring' + (group.allViewed ? ' seen' : ''));
      ring.appendChild(el2('span', 'avatar', initial(group.user.username)));
      row.appendChild(ring);

      var info = el2('div', 'status-info');
      info.appendChild(el2('div', 'status-name', group.user.username));
      info.appendChild(el2('div', 'status-sub', t(countKey('statuses_count', group.items.length), { n: group.items.length }) + ' · ' + timeLabel(group.items[group.items.length - 1].created_at)));
      row.appendChild(info);

      row.addEventListener('click', function () { openViewer(index, 0); });
      box.appendChild(row);
    });
  }

  function openViewer(groupIndex, itemIndex) {
    var others = S.statuses.filter(function (g) { return !S.me || g.user.id !== S.me.id; });
    var group = others[groupIndex];
    if (!group) return;
    S.viewer = { groupIndex: groupIndex, itemIndex: itemIndex, others: others };
    el('status-viewer').hidden = false;
    paintViewer();
  }

  function paintViewer() {
    var v = S.viewer;
    if (!v) return;
    var group = v.others[v.groupIndex];
    var item = group.items[v.itemIndex];
    if (!item) return;

    el('viewer-name').textContent = group.user.username;
    el('viewer-avatar').textContent = initial(group.user.username);
    paintAvatar(el('viewer-avatar'), group.user.username);

    var bars = el('status-viewer').querySelectorAll('.viewer-bars i');
    Array.prototype.forEach.call(bars, function (bar, index) {
      bar.className = index < v.itemIndex ? 'on' : index === v.itemIndex ? 'on cur' : '';
    });

    var body = el('viewer-body');
    body.textContent = '';
    if (item.image) {
      var img = document.createElement('img');
      img.src = item.image;
      img.alt = t('status_alt');
      body.appendChild(img);
      if (item.body) {
        var caption = el2('div', null, item.body);
        caption.style.marginTop = '14px';
        caption.style.fontSize = '16px';
        body.appendChild(caption);
      }
    } else {
      body.appendChild(el2('div', null, item.body || ''));
    }

    api('/api/statuses/' + item.id + '/view', { method: 'POST' }).catch(function () {});

    clearTimeout(S.viewerTimer);
    S.viewerTimer = setTimeout(nextStatus, 6000);
  }

  function nextStatus() {
    var v = S.viewer;
    if (!v) return;
    var group = v.others[v.groupIndex];
    if (v.itemIndex + 1 < group.items.length) {
      v.itemIndex += 1;
      paintViewer();
      return;
    }
    if (v.groupIndex + 1 < v.others.length) {
      v.groupIndex += 1;
      v.itemIndex = 0;
      paintViewer();
      return;
    }
    closeViewer();
  }

  function prevStatus() {
    var v = S.viewer;
    if (!v) return;
    if (v.itemIndex > 0) { v.itemIndex -= 1; paintViewer(); return; }
    if (v.groupIndex > 0) {
      v.groupIndex -= 1;
      var group = v.others[v.groupIndex];
      v.itemIndex = group.items.length - 1;
      paintViewer();
    }
  }

  function closeViewer() {
    clearTimeout(S.viewerTimer);
    S.viewer = null;
    el('status-viewer').hidden = true;
    loadStatuses();
  }

  el('viewer-next').addEventListener('click', nextStatus);
  el('viewer-prev').addEventListener('click', prevStatus);
  el('viewer-close').addEventListener('click', closeViewer);
  el('viewer-body').addEventListener('click', function () { nextStatus(); });

  /* ---- نشر حالة ---- */
  function openCompose() {
    S.pendingImage = null;
    el('status-text').value = '';
    el('status-image').value = '';
    el('status-preview').hidden = true;
    el('status-compose').hidden = false;
  }

  el('status-fab').addEventListener('click', openCompose);
  el('status-cancel').addEventListener('click', function () { el('status-compose').hidden = true; });

  el('status-image').addEventListener('change', function (event) {
    var file = event.target.files && event.target.files[0];
    if (!file) return;
    resizeImage(file, function (dataUrl) {
      S.pendingImage = dataUrl;
      var preview = el('status-preview');
      preview.src = dataUrl;
      preview.hidden = false;
    });
  });

  function resizeImage(file, done) {
    var reader = new FileReader();
    reader.onload = function () {
      var img = new Image();
      img.onload = function () {
        var max = 1280;
        var scale = Math.min(1, max / Math.max(img.width, img.height));
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        done(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.onerror = function () { toast(t('image_unreadable')); };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  el('status-publish').addEventListener('click', function () {
    var body = el('status-text').value.trim();
    if (!body && !S.pendingImage) { toast(t('need_text_or_photo')); return; }
    var button = el('status-publish');
    button.disabled = true;
    api('/api/statuses', { method: 'POST', body: { body: body, image: S.pendingImage } })
      .then(function () {
        el('status-compose').hidden = true;
        toast(t('status_posted'));
        loadStatuses();
        showView('status');
      })
      .catch(function (err) { toast(err.message); })
      .then(function () { button.disabled = false; });
  });

  /* ======================= جديد: مجموعات وقنوات واكتشاف ======================= */
  function renderNew() {
    var members = el('group-members');
    members.textContent = '';
    if (!S.users.length) {
      members.appendChild(el2('div', 'muted-small', t('no_other_users')));
    }
    S.users.forEach(function (user) {
      var label = el2('label', 'pick-item');
      var checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = String(user.id);
      label.appendChild(checkbox);
      label.appendChild(el2('span', 'avatar', initial(user.username)));
      label.appendChild(el2('span', 'grow', user.username));
      members.appendChild(label);
    });

    var discover = el('discover-list');
    discover.textContent = '';
    if (!S.discover.length) {
      discover.appendChild(el2('div', 'muted-small', t('no_discover')));
    }
    S.discover.forEach(function (conv) {
      var row = el2('div', 'pick-item');
      row.appendChild(el2('span', 'avatar', conv.type === 'channel' ? '📢' : '👨‍👩‍👦'));
      row.appendChild(el2('span', 'grow', conv.name + ' · ' + (conv.type === 'channel' ? t('channel_word') : t('group_word'))));
      var join = el2('button', 'mini-btn', conv.type === 'channel' ? t('follow') : t('join'));
      join.type = 'button';
      join.addEventListener('click', function () {
        api('/api/conversations/' + conv.id + '/join', { method: 'POST' })
          .then(function () { toast(t('done')); return refreshConversations(); })
          .catch(function (err) { toast(err.message); });
      });
      row.appendChild(join);
      discover.appendChild(row);
    });
  }

  el('group-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var name = el('group-name').value.trim();
    var ids = Array.prototype.slice.call(el('group-members').querySelectorAll('input[type=checkbox]:checked'))
      .map(function (input) { return Number(input.value); });
    if (name.length < 2) { toast(t('need_group_name')); return; }
    api('/api/groups', { method: 'POST', body: { name: name, memberIds: ids } })
      .then(function (data) {
        el('group-name').value = '';
        return refreshConversations().then(function () {
          toast(t('group_created'));
          openChat({ scope: 'group', id: data.conversation.id, title: data.conversation.name, avatar: '👨‍👩‍👦' });
        });
      })
      .catch(function (err) { toast(err.message); });
  });

  el('channel-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var name = el('channel-name').value.trim();
    if (name.length < 2) { toast(t('need_channel_name')); return; }
    api('/api/channels', { method: 'POST', body: { name: name } })
      .then(function (data) {
        el('channel-name').value = '';
        return refreshConversations().then(function () {
          toast(t('channel_created'));
          openChat({ scope: 'channel', id: data.conversation.id, title: data.conversation.name, avatar: '📢' });
        });
      })
      .catch(function (err) { toast(err.message); });
  });

  /* ======================= التشغيل ======================= */
  var booted = false;

  function refreshConversations() {
    return api('/api/conversations').then(function (data) {
      S.users = data.users;
      S.groups = data.groups;
      S.channels = data.channels;
      S.discover = data.discover;
      renderChatList();
      renderNew();
      return loadPreviews();
    });
  }

  /* آخر رسالة في كل محادثة — عشان القائمة تبان زي تطبيقات الشات */
  function loadPreviews() {
    return api('/api/overview').then(function (data) {
      var last = (data && data.last) || {};
      Object.keys(last).forEach(function (k) { S.last[k] = last[k]; });
      if (S.view === 'chats') renderChatList();
    }).catch(function () {});
  }

  function boot() {
    authScreen.hidden = true;
    appScreen.hidden = false;
    paintMe();
    if (S.me) idbPut('kv', 'me', S.me);
    connectSocket();
    if (!booted) { booted = true; showView('chats'); }
    return refreshConversations().catch(function () {});
  }

  function showAuth() {
    appScreen.hidden = true;
    authScreen.hidden = false;
    setAuthMode('login');
  }

  function applyConversations(data) {
    if (!data) return;
    S.users = data.users || [];
    S.groups = data.groups || [];
    S.channels = data.channels || [];
    S.discover = data.discover || [];
  }

  function paintMe() {
    if (!S.me) return;
    el('me-name').textContent = S.me.username;
    el('me-avatar').textContent = initial(S.me.username);
    paintAvatar(el('me-avatar'), S.me.username);
  }

  applyTheme();
  applyLang();

  /* 1) نفتح التطبيق من اللي متخزن على طول — يشتغل حتى من غير نت */
  Promise.all([
    idbGet('kv', 'me'),
    idbGet('kv', 'conversations'),
    idbGet('kv', 'overview')
  ]).then(function (rows) {
    if (rows[0] && !S.me) { S.me = rows[0]; boot(); }
    if (rows[1]) { applyConversations(rows[1]); renderChatList(); renderNew(); }
    if (rows[2]) {
      Object.keys(rows[2]).forEach(function (k) { if (!S.last[k]) S.last[k] = rows[2][k]; });
      renderChatList();
    }
    if (!navigator.onLine) setOffline(true);
  }).catch(function () {});

  /* 2) وبعدين نشوف السيرفر: تسجيل الدخول، تحديث البيانات، وطابور الإرسال */
  api('/api/me').then(function (data) {
    S.me = data.user;
    boot();
    flushOutbox();
  }).catch(function (err) {
    if (err && err.status === 401) { S.me = null; showAuth(); return; }
    if (S.me) { setOffline(true); return; }
    showAuth();
    toast(t('need_net_first'));
  });
})();
