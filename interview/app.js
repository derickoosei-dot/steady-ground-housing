/* Steady Ground Housing recorded interview.
 * Question text is never stored in this file. The server reveals one
 * question at a time, with a read countdown and then an answer countdown.
 * Recording starts when the read countdown ends. There are no retakes. */
(function () {
  'use strict';

  var CFG = window.SGH_CONFIG || {};
  var API = CFG.apiUrl || '';
  var CHUNK = 256 * 1024;
  var S = {
    token: readToken(),
    sid: '',
    info: null,
    stream: null,
    rec: null,
    phase: 'idle',
    phaseEnd: 0,
    phaseLen: 1,
    tick: null,
    index: -1,
    total: 0,
    answerSeconds: 120,
    confirmUntil: 0,
    audioCtx: null
  };

  function $(id) { return document.getElementById(id); }
  function readToken() {
    var q = new URLSearchParams(location.search);
    var h = new URLSearchParams(location.hash.replace(/^#/, ''));
    return (q.get('t') || h.get('t') || '').trim();
  }
  function show(id) {
    document.querySelectorAll('.screen').forEach(function (el) { el.hidden = true; });
    $(id).hidden = false;
    window.scrollTo(0, 0);
  }
  function fmtSecs(s) {
    s = Math.max(0, Math.ceil(s));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }
  function human(s) {
    if (s < 60) return s + ' sec';
    var m = s / 60;
    return (m % 1 === 0 ? String(m) : m.toFixed(1)) + ' min';
  }
  function rangeLabel(min, max) {
    if (min === max) return human(min);
    if (max < 60) return min + '–' + max + 's';
    return human(min) + '–' + human(max);
  }
  function telFrom(phone) {
    var d = String(phone || '').replace(/\D/g, '');
    if (d.length === 10) return '+1' + d;
    if (d.length === 11 && d.charAt(0) === '1') return '+' + d;
    return '+17023812025';
  }
  function setPhone(phone) {
    var shown = phone || CFG.supportPhone || '(702) 381-2025';
    var tel = telFrom(shown);
    $('foot-tel').textContent = shown;
    $('foot-tel').href = 'tel:' + tel;
    $('foot-sms').href = 'sms:' + tel;
  }
  function setTest(on) {
    $('test-banner').hidden = !on;
    if ($('d-test')) $('d-test').hidden = !on;
  }

  var ERR = {
    invalid: ['Check the link', 'This interview link isn’t valid', 'Use the exact link you were sent. If you need help, call or text the number below.'],
    expired: ['Expired', 'This interview link has expired', 'If you still want to be considered, call or text the number below.'],
    complete: ['Submitted', 'You’ve already submitted this interview', 'Thank you. We’ll review your answers. If you need anything, call or text the number below.'],
    used: ['Already used', 'This interview link was already used', 'Each link works one time, and answers can’t be redone. If something went wrong, call or text the number below.'],
    unsupported: ['Browser', 'This browser can’t record the interview', 'Open the link in Safari on an iPhone, or in Chrome on an Android phone or computer. Don’t open it inside a text preview or a social media app.'],
    network: ['Connection', 'We couldn’t reach the interview service', 'Check your connection and reload this page. If you had already started, the link can’t be used again. Call or text the number below.'],
    server_error: ['Problem', 'Something went wrong on our side', 'Please call or text the number below and tell us what happened.'],
    config: ['Not ready', 'This interview page isn’t configured yet', 'The page is missing its saving address. Call or text the number below if you were sent this link.'],
    too_small: ['Recording', 'The recording didn’t capture video', 'Call or text the number below. Ask them to reset the link if you should try again.'],
    too_large: ['Recording', 'That answer was too large to save', 'Call or text the number below.'],
    too_late: ['Time', 'That answer took too long to save', 'Call or text the number below and ask them to reset the link if you should try again.'],
    incomplete: ['Problem', 'An answer is missing', 'Call or text the number below. Leave this page open if it is still trying to save.']
  };

  function fatal(code) {
    if (S.phase === 'stopped') return;
    var e = ERR[code] || ERR.server_error;
    $('err-kicker').textContent = e[0];
    $('err-title').textContent = e[1];
    $('err-body').textContent = e[2];
    $('btn-reload').hidden = code !== 'network';
    S.phase = 'stopped';
    stopEverything();
    show('s-error');
  }
  function stopEverything() {
    clearInterval(S.tick);
    clearInterval(S.picTimer);
    try {
      if (S.rec && S.rec.rec.state !== 'inactive') {
        S.rec.rec.onstop = null;
        S.rec.rec.stop();
      }
    } catch (err) { /* already stopped */ }
    if (S.stream) S.stream.getTracks().forEach(function (t) { t.onended = null; t.stop(); });
    if (S.audioCtx) { try { S.audioCtx.close(); } catch (err) { /* ignore */ } }
  }

  function api(payload) {
    var body = Object.assign({ token: S.token, sid: S.sid }, payload || {});
    return fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow',
      cache: 'no-store',
      credentials: 'omit'
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }
  function wait(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  function withRetry(fn) {
    var attempt = 0;
    function run() {
      return fn().then(function (res) {
        if (res && res.ok === false && (res.code === 'upload_failed' || res.code === 'server_error')) {
          attempt += 1;
          $('retry-note').hidden = false;
          return wait(Math.min(20000, 1000 * Math.pow(2, Math.min(attempt, 5)))).then(run);
        }
        return res;
      }, function () {
        attempt += 1;
        $('retry-note').hidden = false;
        return wait(Math.min(20000, 1000 * Math.pow(2, Math.min(attempt, 5)))).then(run);
      });
    }
    return run();
  }
  function bytesToB64(bytes) {
    var out = '';
    var size = 0x8000;
    for (var i = 0; i < bytes.length; i += size) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + size));
    }
    return btoa(out);
  }

  function init() {
    setPhone(CFG.supportPhone);
    if (!API || API.indexOf('PASTE_') !== -1) return fatal('config');
    if (!S.token) return fatal('invalid');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) return fatal('unsupported');
    api({ action: 'hello' }).then(function (res) {
      if (!res.ok) return fatal(res.code);
      S.info = res;
      S.total = res.total;
      setPhone(res.supportPhone);
      setTest(!!res.test);
      $('w-name').textContent = res.firstName || 'there';
      $('w-total').textContent = String(res.total);
      $('w-read').textContent = rangeLabel(res.readMin, res.readMax);
      $('w-answer').textContent = rangeLabel(res.answerMin, res.answerMax);
      var avgRead = (res.readMin + res.readMax) / 2;
      var avgAnswer = (res.answerMin + res.answerMax) / 2;
      var mins = Math.max(1, Math.ceil(res.total * (avgRead + avgAnswer + 15) / 60));
      $('w-length').textContent = mins + ' min';
      $('w-time').textContent = 'About ' + mins + ' minutes without interruptions';
      $('w-deadline').textContent = res.deadlineText ? 'Please finish by ' + res.deadlineText + '.' : '';
      show('s-welcome');
    }).catch(function () { fatal('network'); });
  }

  function setRow(id, state, text) {
    var el = $(id);
    el.classList.remove('ok', 'bad');
    if (state) el.classList.add(state);
    if (text) el.querySelector('small').textContent = text;
  }
  function canBegin() {
    $('btn-begin').disabled = !(S.camOk && S.micOk && $('consent').checked);
  }
  function startDevices() {
    $('check-alert').hidden = true;
    $('btn-cam').disabled = true;
    $('btn-cam').textContent = 'Waiting for permission…';
    var constraints = {
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } },
      audio: { echoCancellation: true, noiseSuppression: true }
    };
    navigator.mediaDevices.getUserMedia(constraints).catch(function () {
      return navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: true });
    }).then(function (stream) {
      var video = stream.getVideoTracks()[0];
      var audio = stream.getAudioTracks()[0];
      if (!video || !audio) {
        stream.getTracks().forEach(function (t) { t.stop(); });
        throw Object.assign(new Error('missing'), { name: video ? 'NoAudio' : 'NoVideo' });
      }
      S.stream = stream;
      attach(stream);
      $('preview-empty').hidden = true;
      S.camOk = true;
      S.micOk = true;
      setRow('ck-cam', 'ok', video.label ? 'Connected' : 'Connected');
      setRow('ck-mic', 'ok', 'Connected. Say hello and watch the bar.');
      $('btn-cam').hidden = true;
      watchMic(stream);
      watchPicture();
      video.onended = function () {
        S.camOk = false;
        canBegin();
        if (S.phase === 'read' || S.phase === 'answer' || S.phase === 'starting') $('cam-lost').hidden = false;
        else setRow('ck-cam', 'bad', 'Camera disconnected. Reload and try again.');
      };
      canBegin();
    }).catch(function (err) {
      $('btn-cam').disabled = false;
      $('btn-cam').textContent = 'Try again';
      S.camOk = false;
      S.micOk = false;
      canBegin();
      setRow('ck-cam', 'bad', 'Not available');
      var name = err && err.name;
      var msg = 'We couldn’t start the camera. Try again, or switch to Safari or Chrome.';
      if (name === 'NotAllowedError' || name === 'SecurityError') msg = 'Camera access was blocked. Allow the camera and microphone for this site, then try again. On iPhone, open the link in Safari, not inside another app.';
      else if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NoVideo') msg = 'We couldn’t find a camera. Use a phone or computer that has one.';
      else if (name === 'NoAudio') msg = 'We couldn’t find a microphone. Connect one and try again.';
      else if (name === 'NotReadableError') msg = 'Your camera is in use by another app. Close that app and try again.';
      $('check-alert').hidden = false;
      $('check-alert').textContent = msg;
    });
  }
  function attach(stream) {
    ['preview', 'live'].forEach(function (id) {
      var el = $(id);
      el.srcObject = stream;
      el.muted = true;
      el.setAttribute('playsinline', '');
      var play = el.play();
      if (play && play.catch) play.catch(function () {});
    });
  }
  function watchPicture() {
    var video = $('preview');
    var canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 24;
    var g = canvas.getContext('2d', { willReadFrequently: true });
    clearInterval(S.picTimer);
    S.picTimer = setInterval(function () {
      if (S.phase !== 'idle' || !video.videoWidth) return;
      g.drawImage(video, 0, 0, 32, 24);
      var data = g.getImageData(0, 0, 32, 24).data;
      var sum = 0;
      var i;
      for (i = 0; i < data.length; i += 4) sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      var mean = sum / (data.length / 4);
      $('check-hint').hidden = false;
      $('check-hint').textContent = mean > 18 ? 'The picture looks usable.' : 'The picture looks dark. Add light or uncover the camera.';
    }, 700);
  }
  function watchMic(stream) {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      S.audioCtx = new AC();
      var src = S.audioCtx.createMediaStreamSource(stream);
      var an = S.audioCtx.createAnalyser();
      an.fftSize = 1024;
      src.connect(an);
      var buf = new Float32Array(an.fftSize);
      (function loop() {
        if (S.phase !== 'idle') return;
        an.getFloatTimeDomainData(buf);
        var rms = 0;
        var i;
        for (i = 0; i < buf.length; i++) rms += buf[i] * buf[i];
        rms = Math.sqrt(rms / buf.length);
        $('mic-level').style.width = Math.min(100, rms * 700) + '%';
        requestAnimationFrame(loop);
      })();
      if (S.audioCtx.state === 'suspended') S.audioCtx.resume();
    } catch (err) { /* the track is enough */ }
  }

  function begin() {
    $('btn-begin').disabled = true;
    api({ action: 'begin' }).then(function (res) {
      if (!res.ok) return fatal(res.code);
      S.sid = res.sid;
      S.total = res.total;
      S.phase = 'read';
      clearInterval(S.picTimer);
      lockBack();
      return revealNext();
    }).catch(function () {
      $('btn-begin').disabled = false;
      fatal('network');
    });
  }
  function revealNext() {
    return api({ action: 'reveal' }).then(function (res) {
      if (!res.ok) return fatal(res.code);
      if (res.done) return finishInterview();
      showQuestion(res);
    }).catch(function () { fatal('network'); });
  }
  function showQuestion(res) {
    S.index = res.index;
    S.total = res.total;
    S.answerSeconds = res.answerSeconds;
    $('q-count').textContent = 'Question ' + (res.index + 1) + ' of ' + res.total;
    $('q-text').textContent = res.text;
    $('btn-ready').hidden = false;
    $('btn-finish').hidden = true;
    $('idle-pill').hidden = false;
    $('rec-pill').hidden = true;
    $('frame').setAttribute('data-state', 'read');
    $('cam-lost').hidden = true;
    show('s-question');
    var play = $('live').play();
    if (play && play.catch) play.catch(function () {});
    phaseRead(res.readSeconds);
  }
  function startTick() {
    clearInterval(S.tick);
    var step = function () {
      var left = (S.phaseEnd - Date.now()) / 1000;
      $('clock').textContent = fmtSecs(left);
      var pct = Math.max(0, Math.min(100, (S.phaseEnd - Date.now()) / S.phaseLen * 100));
      $('bar').style.width = pct + '%';
      if (left <= 0) {
        clearInterval(S.tick);
        if (S.phase === 'read') startAnswer();
        else if (S.phase === 'answer') submitAnswer();
      }
    };
    step();
    S.tick = setInterval(step, 200);
  }
  function phaseRead(secs) {
    S.phase = 'read';
    S.phaseLen = secs * 1000;
    S.phaseEnd = Date.now() + S.phaseLen;
    S.confirmUntil = 0;
    $('phase-label').textContent = 'Read the question';
    $('phase-label').className = 'phase';
    $('phase-help').textContent = 'You are not being recorded. Recording starts when this timer ends.';
    startTick();
  }
  function startAnswer() {
    if (S.phase !== 'read') return;
    S.phase = 'starting';
    clearInterval(S.tick);
    try {
      S.rec = startRecorder();
    } catch (err) {
      fatal('unsupported');
      return;
    }
    S.phase = 'answer';
    S.phaseLen = S.answerSeconds * 1000;
    S.phaseEnd = Date.now() + S.phaseLen;
    S.confirmUntil = 0;
    $('idle-pill').hidden = true;
    $('rec-pill').hidden = false;
    $('btn-ready').hidden = true;
    $('btn-finish').hidden = false;
    var last = S.index + 1 >= S.total;
    $('btn-finish').textContent = last ? 'Finish interview' : 'Finish answer early';
    $('frame').setAttribute('data-state', 'answer');
    $('phase-label').textContent = 'Recording';
    $('phase-label').className = 'phase answer';
    $('phase-help').textContent = last
      ? 'Answer now. You can finish early, or the interview will submit when the timer ends.'
      : 'Answer now. You can finish early. The next question appears after this answer is saved.';
    startTick();
  }
  function pickMime() {
    var types = [
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9,opus',
      'video/webm',
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4'
    ];
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
    var i;
    for (i = 0; i < types.length; i++) {
      if (MediaRecorder.isTypeSupported(types[i])) return types[i];
    }
    return '';
  }
  function startRecorder() {
    if (!S.stream) throw new Error('no stream');
    var mime = pickMime();
    var rec;
    try {
      rec = new MediaRecorder(S.stream, { mimeType: mime || undefined, videoBitsPerSecond: 480000, audioBitsPerSecond: 64000 });
    } catch (err) {
      try { rec = mime ? new MediaRecorder(S.stream, { mimeType: mime }) : new MediaRecorder(S.stream); }
      catch (err2) { rec = new MediaRecorder(S.stream); }
    }
    var chunks = [];
    rec.ondataavailable = function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); };
    try { rec.start(1000); } catch (err) { rec.start(); }
    return { rec: rec, chunks: chunks, mime: rec.mimeType || mime || 'video/webm' };
  }
  function stopRecorder(handle) {
    return new Promise(function (resolve) {
      var type = ((handle && handle.mime) || 'video/webm').split(';')[0];
      if (!handle) return resolve(new Blob([], { type: type }));
      var rec = handle.rec;
      if (rec.state === 'inactive') return resolve(new Blob(handle.chunks, { type: type }));
      rec.onstop = function () { resolve(new Blob(handle.chunks, { type: type })); };
      try { rec.requestData(); } catch (err) { /* ignore */ }
      try { rec.stop(); } catch (err) { resolve(new Blob(handle.chunks, { type: type })); }
    });
  }
  function submitAnswer() {
    if (S.phase !== 'answer') return;
    S.phase = 'save';
    clearInterval(S.tick);
    var handle = S.rec;
    S.rec = null;
    var index = S.index;
    $('save-count').textContent = 'Saving answer ' + (index + 1) + ' of ' + S.total;
    $('save-bar').style.width = '0%';
    $('save-pct').textContent = '0%';
    $('retry-note').hidden = true;
    show('s-saving');
    stopRecorder(handle).then(function (blob) {
      if (!blob || blob.size < 800) return fatal('too_small');
      return uploadBlob(index, blob).then(function () {
        if (S.phase === 'stopped') return;
        if (index + 1 >= S.total) return finishInterview();
        return revealNext();
      });
    }).catch(function () {
      if (S.phase !== 'stopped') fatal('network');
    });
  }
  function uploadBlob(index, blob) {
    var mime = (blob.type || 'video/webm').split(';')[0] || 'video/webm';
    return blob.arrayBuffer().then(function (buf) {
      var bytes = new Uint8Array(buf);
      var offset = 0;
      var ready = false;
      function step() {
        var init = ready ? Promise.resolve({ ok: true, received: offset }) : withRetry(function () {
          return api({ action: 'uploadInit', index: index, mime: mime, totalBytes: bytes.length });
        });
        return init.then(function (res) {
          if (!res.ok) {
            if (res.code === 'restart') { ready = false; offset = 0; return step(); }
            fatal(res.code);
            throw new Error(res.code);
          }
          if (res.already) return;
          ready = true;
          offset = res.received || 0;
          if (offset >= bytes.length) return;
          var end = Math.min(offset + CHUNK, bytes.length);
          return withRetry(function () {
            return api({ action: 'uploadChunk', index: index, offset: offset, data: bytesToB64(bytes.subarray(offset, end)) });
          }).then(function (chunk) {
            if (!chunk.ok && chunk.code === 'restart') { ready = false; offset = 0; return step(); }
            if (!chunk.ok && chunk.code === 'bad_offset') { offset = chunk.received || 0; return step(); }
            if (!chunk.ok) { fatal(chunk.code); throw new Error(chunk.code); }
            offset = chunk.received;
            var pct = Math.round(offset / bytes.length * 100);
            $('save-bar').style.width = pct + '%';
            $('save-pct').textContent = pct + '%';
            if (offset < bytes.length) return step();
          });
        });
      }
      return step();
    });
  }
  function finishInterview() {
    if (S.phase === 'stopped' || S.phase === 'done') return;
    S.phase = 'save';
    $('save-count').textContent = 'Submitting your interview…';
    show('s-saving');
    api({ action: 'finish' }).then(function (res) {
      if (!res.ok) return fatal(res.code);
      S.phase = 'done';
      stopEverything();
      $('d-name').textContent = (S.info && S.info.firstName) || '';
      setTest(!!(S.info && S.info.test));
      show('s-done');
    }).catch(function () { setTimeout(finishInterview, 2500); });
  }
  function lockBack() {
    history.pushState({ sgh: 1 }, '', location.href);
    window.addEventListener('popstate', function () {
      if (S.phase === 'read' || S.phase === 'answer' || S.phase === 'starting' || S.phase === 'save') {
        history.pushState({ sgh: 1 }, '', location.href);
      }
    });
  }

  window.addEventListener('beforeunload', function (e) {
    if (S.phase === 'read' || S.phase === 'answer' || S.phase === 'starting' || S.phase === 'save') {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  $('btn-to-check').addEventListener('click', function () { show('s-check'); });
  $('btn-cam').addEventListener('click', startDevices);
  $('consent').addEventListener('change', canBegin);
  $('btn-begin').addEventListener('click', begin);
  $('btn-ready').addEventListener('click', startAnswer);
  $('btn-finish').addEventListener('click', function () {
    if (S.phase !== 'answer') return;
    var last = S.index + 1 >= S.total;
    if (Date.now() < S.confirmUntil) return submitAnswer();
    S.confirmUntil = Date.now() + 5000;
    this.textContent = last ? 'Tap again to submit' : 'Tap again to save this answer';
  });
  $('btn-reload').addEventListener('click', function () { location.reload(); });
  init();
})();
