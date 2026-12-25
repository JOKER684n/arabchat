/* WebRTC 1:1 audio calls for the web client.
 * Same signalling as the Android app: call:invite / accept / reject / hangup / signal
 * on the existing socket, and the same ICE servers (Open Relay static TURN). */
(function () {
  'use strict';

  var TURN_SECRET = 'openrelayprojectsecret';
  var ICE_URLS = [
    'stun:stun.cloudflare.com:3478',
    'stun:stun.l.google.com:19302',
    'turn:staticauth.openrelay.metered.ca:80',
    'turn:staticauth.openrelay.metered.ca:443',
    'turn:staticauth.openrelay.metered.ca:443?transport=tcp'
  ];

  var st = {
    S: null,
    socket: null,
    peer: null,
    callId: null,
    pc: null,
    local: null,
    remoteSet: false,
    pending: [],
    pendingOffer: null,
    muted: false,
    role: null,
    chatPeer: null
  };

  function el(id) { return document.getElementById(id); }
  function ar() { return document.documentElement.getAttribute('lang') === 'ar'; }
  function txt(a, e) { return ar() ? a : e; }

  function b64(buf) {
    var bytes = new Uint8Array(buf), s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  function iceServers() {
    var expiry = Math.floor(Date.now() / 1000) + 12 * 3600;
    var username = expiry + ':arabchat';
    var enc = new TextEncoder();
    return crypto.subtle.importKey('raw', enc.encode(TURN_SECRET), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
      .then(function (k) { return crypto.subtle.sign('HMAC', k, enc.encode(username)); })
      .then(function (sig) {
        return [{ urls: ICE_URLS, username: username, credential: b64(sig) }];
      })
      .catch(function () { return [{ urls: ICE_URLS.slice(0, 2) }]; });
  }

  function show(name, state, opts) {
    el('call-ui').hidden = false;
    el('call-name').textContent = name || '';
    el('call-state').textContent = state || '';
    el('call-accept').hidden = !(opts && opts.accept);
    el('call-decline').hidden = !(opts && opts.decline);
    el('call-mute').hidden = !(opts && opts.mute);
    el('call-hangup').hidden = !(opts && opts.hangup);
  }

  function hide() {
    el('call-ui').hidden = true;
    el('call-state').textContent = '';
  }

  function cleanup() {
    if (st.local) { st.local.getTracks().forEach(function (t) { t.stop(); }); st.local = null; }
    if (st.pc) { try { st.pc.close(); } catch (e) {} st.pc = null; }
    var a = el('call-audio');
    if (a) a.srcObject = null;
    st.remoteSet = false;
    st.pending = [];
    st.pendingOffer = null;
    st.callId = null;
    st.peer = null;
    st.muted = false;
    st.role = null;
    hide();
  }

  function getMic() {
    if (st.local) return Promise.resolve(st.local);
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false
    }).then(function (s) { st.local = s; return s; });
  }

  function newPeer() {
    if (st.pc) return Promise.resolve(st.pc);
    return iceServers().then(function (servers) {
      var pc = new RTCPeerConnection({ iceServers: servers, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
      st.pc = pc;
      pc.onicecandidate = function (ev) {
        if (!ev.candidate) return;
        send({ type: 'candidate', candidate: ev.candidate.candidate, sdpMid: ev.candidate.sdpMid, sdpMLineIndex: ev.candidate.sdpMLineIndex });
      };
      pc.ontrack = function (ev) {
        var a = el('call-audio');
        if (a) { a.srcObject = ev.streams[0]; a.play().catch(function () {}); }
      };
      pc.onconnectionstatechange = function () {
        if (pc.connectionState === 'connected') {
          show(el('call-name').textContent, txt('متصل', 'Connected'), { mute: true, hangup: true });
        } else if (pc.connectionState === 'failed') {
          show(el('call-name').textContent, txt('المكالمة وقعت', 'Call failed'), { hangup: true });
        }
      };
      return getMic();
    }).then(function (stream) {
      stream.getAudioTracks().forEach(function (t) { st.pc.addTrack(t, stream); });
      return st.pc;
    });
  }

  function send(data) {
    if (!st.socket || !st.callId) return;
    st.socket.emit('call:signal', { callId: st.callId, data: data });
  }

  function offer() {
    return newPeer().then(function (pc) {
      return pc.createOffer({ offerToReceiveAudio: true });
    }).then(function (desc) {
      return st.pc.setLocalDescription(desc).then(function () {
        send({ type: 'offer', sdp: desc.sdp });
      });
    });
  }

  function onSignal(data) {
    if (!data || !data.type) return;
    if (data.type === 'offer') {
      if (!st.pc) { st.pendingOffer = data; return; }
      st.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp }).then(function () {
        st.remoteSet = true;
        return flush();
      }).then(function () {
        return st.pc.createAnswer({ offerToReceiveAudio: true });
      }).then(function (desc) {
        return st.pc.setLocalDescription(desc).then(function () { send({ type: 'answer', sdp: desc.sdp }); });
      }).catch(function (e) { show(el('call-name').textContent, txt('خطأ في المكالمة', 'Call error') + ': ' + e.message, { hangup: true }); });
      return;
    }
    if (data.type === 'answer') {
      if (!st.pc) return;
      st.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp }).then(function () {
        st.remoteSet = true;
        return flush();
      }).catch(function () {});
      return;
    }
    if (data.type === 'candidate') {
      var c = { candidate: data.candidate, sdpMid: data.sdpMid, sdpMLineIndex: data.sdpMLineIndex || 0 };
      if (st.pc && st.remoteSet) { st.pc.addIceCandidate(c).catch(function () {}); }
      else { st.pending.push(c); }
    }
  }

  function flush() {
    var list = st.pending;
    st.pending = [];
    return Promise.all(list.map(function (c) {
      return st.pc.addIceCandidate(c).catch(function () {});
    }));
  }

  function start(peer) {
    if (!peer || !st.socket) return;
    if (st.callId) return;
    st.role = 'caller';
    st.peer = peer;
    show(peer.name, txt('بيرن…', 'Ringing…'), { hangup: true });
    st.socket.emit('call:invite', { to: peer.id }, function (res) {
      if (!res || res.error) {
        var reason = (res && res.error) ? res.error : txt('مش قادر أتصل', 'Could not call');
        show(peer.name, reason, { hangup: true });
        setTimeout(cleanup, 2500);
        return;
      }
      st.callId = res.callId;
      offer().catch(function (e) {
        show(peer.name, txt('الميكروفون مش متاح', 'Microphone unavailable') + ': ' + e.message, { hangup: true });
      });
    });
  }

  function accept() {
    if (!st.callId) return;
    st.role = 'callee';
    st.socket.emit('call:accept', { callId: st.callId });
    show(el('call-name').textContent, txt('بيوصل…', 'Connecting…'), { mute: true, hangup: true });
    newPeer().then(function () {
      if (st.pendingOffer) {
        var offerData = st.pendingOffer;
        st.pendingOffer = null;
        onSignal(offerData);
      }
    }).catch(function (e) {
      show(el('call-name').textContent, txt('الميكروفون مش متاح', 'Microphone unavailable') + ': ' + e.message, { hangup: true });
    });
  }

  function decline() {
    if (st.callId && st.socket) st.socket.emit('call:reject', { callId: st.callId });
    cleanup();
  }

  function hangup() {
    if (st.callId && st.socket) st.socket.emit('call:hangup', { callId: st.callId });
    cleanup();
  }

  function toggleMute() {
    st.muted = !st.muted;
    if (st.local) st.local.getAudioTracks().forEach(function (t) { t.enabled = !st.muted; });
    el('call-mute').textContent = st.muted ? txt('إلغاء الكتم', 'Unmute') : txt('كتم', 'Mute');
  }

  function attach(S) {
    st.S = S;
    st.socket = S.socket;

    S.socket.on('call:incoming', function (p) {
      if (!p || !p.callId) return;
      if (st.callId) { S.socket.emit('call:reject', { callId: p.callId }); return; }
      st.callId = p.callId;
      st.role = 'callee';
      st.peer = { id: p.from, name: p.fromName || '' };
      show(p.fromName || '', txt('مكالمة واردة…', 'Incoming call…'), { accept: true, decline: true });
    });
    S.socket.on('call:accepted', function () {
      show(el('call-name').textContent, txt('متصل', 'Connected'), { mute: true, hangup: true });
    });
    S.socket.on('call:rejected', function () {
      show(el('call-name').textContent, txt('الطرف التاني رفض', 'Declined'), {});
      setTimeout(cleanup, 2000);
    });
    S.socket.on('call:ended', function (p) {
      var reason = p && p.reason;
      var msg = reason === 'no-answer' ? txt('محدش رد', 'No answer')
        : reason === 'missed' ? txt('مكالمة فائتة', 'Missed call')
        : txt('المكالمة خلصت', 'Call ended');
      show(el('call-name').textContent, msg, {});
      setTimeout(cleanup, 1500);
    });
    S.socket.on('call:signal', function (p) {
      if (!p || p.callId !== st.callId) return;
      onSignal(p.data);
    });

    el('call-accept').addEventListener('click', accept);
    el('call-decline').addEventListener('click', decline);
    el('call-hangup').addEventListener('click', hangup);
    el('call-mute').addEventListener('click', toggleMute);
    el('chat-call').addEventListener('click', function () {
      if (st.chatPeer) start(st.chatPeer);
    });
  }

  function setPeer(peer) {
    st.chatPeer = peer && peer.id ? peer : null;
    var btn = el('chat-call');
    if (btn) btn.hidden = !st.chatPeer;
  }

  window.ArabCalls = { attach: attach, setPeer: setPeer, start: start };
})();
