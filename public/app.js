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

  /* ======================= أدوات ======================= */
  function api(path, options) {
    options = options || {};
    return fetch(path, {
      method: options.method || 'GET',
      headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
      credentials: 'same-origin',
      body: options.body ? JSON.stringify(options.body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error((data && data.error) || 'حصل خطأ، جرب تاني');
          err.status = res.status;
          throw err;
        }
        return data;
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

  function timeLabel(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var now = new Date();
    var sameDay = d.toDateString() === now.toDateString();
    try {
      if (sameDay) return d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
      return d.toLocaleDateString('ar-EG', { day: 'numeric', month: 'short' });
    } catch (e) {
      return d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0');
    }
  }

  function el2(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  /* ======================= الدخول ======================= */
  function setAuthMode(mode) {
    S.authMode = mode;
    var isLogin = mode === 'login';
    el('auth-sub').textContent = isLogin ? 'سجل دخولك وابدأ الكلام' : 'اعمل حساب جديد في ثانية';
    el('auth-submit').textContent = isLogin ? 'دخول' : 'إنشاء الحساب';
    el('auth-toggle').textContent = isLogin ? 'معنديش حساب — اعمل حساب جديد' : 'عندي حساب بالفعل — سجل دخول';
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
      appScreen.hidden = true;
      authScreen.hidden = false;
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
      title: 'العامة', avatar: '👥',
      sub: S.last.public ? previewText(S.last.public) : 'الغرفة العامة — كل الناس'
    });

    S.groups.forEach(function (g) {
      rows.push({
        k: 'group:' + g.id, scope: 'group', id: g.id,
        title: g.name, avatar: '👨‍👩‍👦',
        sub: S.last['group:' + g.id] ? previewText(S.last['group:' + g.id]) : g.members.length + ' أعضاء'
      });
    });

    S.channels.forEach(function (c) {
      rows.push({
        k: 'channel:' + c.id, scope: 'channel', id: c.id,
        title: c.name, avatar: '📢',
        sub: S.last['channel:' + c.id] ? previewText(S.last['channel:' + c.id]) : 'قناة — ' + c.members.length + ' مشترك'
      });
    });

    S.users.forEach(function (u) {
      rows.push({
        k: 'dm:' + u.id, scope: 'dm', id: u.id,
        title: u.username, avatar: initial(u.username),
        sub: S.last['dm:' + u.id] ? previewText(S.last['dm:' + u.id]) : 'محادثة خاصة'
      });
    });

    var search = S.search.trim().toLowerCase();
    if (search) rows = rows.filter(function (r) { return r.title.toLowerCase().indexOf(search) >= 0; });
    return rows;
  }

  function previewText(msg) {
    var mine = S.me && msg.from && msg.from.id === S.me.id;
    var body = msg.body || '';
    if (body.length > 34) body = body.slice(0, 34) + '…';
    return (mine ? 'انت: ' : '') + body;
  }

  function renderChatList() {
    var box = el('chat-list');
    box.textContent = '';
    var rows = chatRows();

    if (!rows.length) {
      box.appendChild(el2('div', 'empty-state', 'مفيش نتايج للبحث ده'));
      return;
    }

    var lastSection = null;
    rows.forEach(function (row) {
      var section = row.scope === 'public' ? 'عام' : row.scope === 'group' ? 'المجموعات' : row.scope === 'channel' ? 'القنوات' : 'محادثات خاصة';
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
    el('chat-sub').textContent = '';
    showView('chat');
    renderMessages();
    loadMessages(chat);
  }

  function loadMessages(chat) {
    var query = '/api/messages?scope=' + chat.scope + (chat.id ? '&id=' + chat.id : '');
    api(query).then(function (data) {
      S.messages[chat.k] = data.messages;
      if (data.messages.length) S.last[chat.k] = data.messages[data.messages.length - 1];
      if (S.chat && S.chat.k === chat.k) renderMessages();
      if (S.view === 'chats') renderChatList();
    }).catch(function (err) { toast(err.message); });
  }

  function bubbleNode(msg) {
    var mine = S.me && msg.from && msg.from.id === S.me.id;
    var node = el2('div', 'bubble' + (mine ? ' mine' : ''));
    if (!mine && (S.chat.scope === 'public' || S.chat.scope === 'group' || S.chat.scope === 'channel')) {
      node.appendChild(el2('span', 'author', msg.from.username));
    }
    node.appendChild(el2('div', 'body', msg.body));
    var meta = el2('div', 'meta');
    meta.appendChild(el2('span', null, timeLabel(msg.created_at)));
    node.appendChild(meta);
    return node;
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
      messagesBox.appendChild(el2('div', 'empty-state', 'مفيش رسايل لسه.\nابدأ انت بأول رسالة.'));
    } else {
      list.forEach(function (msg) { messagesBox.appendChild(bubbleNode(msg)); });
    }

    if (chat.scope === 'group') {
      var group = findGroup(chat.id);
      if (group) el('chat-sub').textContent = group.members.length + ' أعضاء';
    } else if (isChannel) {
      el('chat-sub').textContent = channel && channel.role === 'owner' ? 'قناتك — انت اللي بتنشر' : 'قناة — قراءة فقط';
    } else if (chat.scope === 'public') {
      el('chat-sub').textContent = 'الغرفة العامة';
    } else {
      el('chat-sub').textContent = 'محادثة خاصة';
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

    var payload = { scope: S.chat.scope, id: S.chat.id, body: text };
    if (S.socket && S.socket.connected) {
      S.socket.emit('message:send', payload, function (res) {
        if (res && res.error) toast(res.error);
      });
    } else {
      api('/api/messages', { method: 'POST', body: payload })
        .then(function (data) { handleIncoming(data.message); })
        .catch(function (err) { toast(err.message); });
    }
    input.focus();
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
      if (S.view === 'chat') {
        messagesBox.appendChild(bubbleNode(msg));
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
    S.socket.on('message:new', handleIncoming);
    S.socket.on('status:new', function () {
      if (S.view === 'status') loadStatuses();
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
    mineInfo.appendChild(el2('div', 'status-name', 'حالتي'));
    mineInfo.appendChild(el2('div', 'status-sub', mine ? mine.items.length + ' حالة — اضغط للتعديل' : 'اضغط لإضافة حالة'));
    mineRow.appendChild(mineInfo);
    mineRow.addEventListener('click', function () { openCompose(); });
    box.appendChild(mineRow);

    var others = S.statuses.filter(function (g) { return !S.me || g.user.id !== S.me.id; });
    if (!others.length) {
      box.appendChild(el2('div', 'empty-state', 'مفيش حالات من حد تاني دلوقتي.\nالحالات بتختفي لوحدها بعد 24 ساعة.'));
      return;
    }

    box.appendChild(el2('div', 'section-label', 'حالات حديثة'));
    others.forEach(function (group, index) {
      var row = el2('button', 'status-row');
      row.type = 'button';
      var ring = el2('span', 'status-ring' + (group.allViewed ? ' seen' : ''));
      ring.appendChild(el2('span', 'avatar', initial(group.user.username)));
      row.appendChild(ring);

      var info = el2('div', 'status-info');
      info.appendChild(el2('div', 'status-name', group.user.username));
      info.appendChild(el2('div', 'status-sub', group.items.length + ' حالة · ' + timeLabel(group.items[group.items.length - 1].created_at)));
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

    var bars = el('status-viewer').querySelectorAll('.viewer-bars i');
    Array.prototype.forEach.call(bars, function (bar, index) {
      bar.className = index <= v.itemIndex ? 'on' : '';
    });

    var body = el('viewer-body');
    body.textContent = '';
    if (item.image) {
      var img = document.createElement('img');
      img.src = item.image;
      img.alt = 'حالة';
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
      img.onerror = function () { toast('الصورة مش مقروءة'); };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  el('status-publish').addEventListener('click', function () {
    var body = el('status-text').value.trim();
    if (!body && !S.pendingImage) { toast('اكتب نص أو اختار صورة'); return; }
    var button = el('status-publish');
    button.disabled = true;
    api('/api/statuses', { method: 'POST', body: { body: body, image: S.pendingImage } })
      .then(function () {
        el('status-compose').hidden = true;
        toast('نشرت الحالة');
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
      members.appendChild(el2('div', 'muted-small', 'مفيش مستخدمين تانيين لسه.'));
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
      discover.appendChild(el2('div', 'muted-small', 'مفيش مجموعات أو قنوات تانية دلوقتي.'));
    }
    S.discover.forEach(function (conv) {
      var row = el2('div', 'pick-item');
      row.appendChild(el2('span', 'avatar', conv.type === 'channel' ? '📢' : '👨‍👩‍👦'));
      row.appendChild(el2('span', 'grow', conv.name + ' · ' + (conv.type === 'channel' ? 'قناة' : 'مجموعة')));
      var join = el2('button', 'mini-btn', conv.type === 'channel' ? 'متابعة' : 'انضمام');
      join.type = 'button';
      join.addEventListener('click', function () {
        api('/api/conversations/' + conv.id + '/join', { method: 'POST' })
          .then(function () { toast('تم'); return refreshConversations(); })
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
    if (name.length < 2) { toast('اكتب اسم للمجموعة'); return; }
    api('/api/groups', { method: 'POST', body: { name: name, memberIds: ids } })
      .then(function (data) {
        el('group-name').value = '';
        return refreshConversations().then(function () {
          toast('اتعملت المجموعة');
          openChat({ scope: 'group', id: data.conversation.id, title: data.conversation.name, avatar: '👨‍👩‍👦' });
        });
      })
      .catch(function (err) { toast(err.message); });
  });

  el('channel-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var name = el('channel-name').value.trim();
    if (name.length < 2) { toast('اكتب اسم للقناة'); return; }
    api('/api/channels', { method: 'POST', body: { name: name } })
      .then(function (data) {
        el('channel-name').value = '';
        return refreshConversations().then(function () {
          toast('اتعملت القناة');
          openChat({ scope: 'channel', id: data.conversation.id, title: data.conversation.name, avatar: '📢' });
        });
      })
      .catch(function (err) { toast(err.message); });
  });

  /* ======================= التشغيل ======================= */
  function refreshConversations() {
    return api('/api/conversations').then(function (data) {
      S.users = data.users;
      S.groups = data.groups;
      S.channels = data.channels;
      S.discover = data.discover;
      renderChatList();
      renderNew();
    });
  }

  function boot() {
    authScreen.hidden = true;
    appScreen.hidden = false;
    el('me-name').textContent = S.me.username;
    el('me-avatar').textContent = initial(S.me.username);
    connectSocket();
    showView('chats');
    return refreshConversations().catch(function (err) { toast(err.message); });
  }

  api('/api/me').then(function (data) {
    S.me = data.user;
    return boot();
  }).catch(function () {
    appScreen.hidden = true;
    authScreen.hidden = false;
    setAuthMode('login');
  });
})();
