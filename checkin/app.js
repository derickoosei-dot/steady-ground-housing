/* Steady Ground Housing — Weekly House Manager Check-in.
 * Personal reusable links. One question at a time, a short read countdown,
 * then up to ~50 seconds to answer. Retakes are allowed per question, both
 * right after recording and from the summary before submitting. */
(function () {
  'use strict';

  var CFG = window.SGH_CONFIG || {};
  var API = CFG.apiUrl || '';
  var CHUNK = 256 * 1024;
  var S = {
    token: readToken(),
    sid: '',
    info: null,
    questions: [],
    total: 6,
    saved: [],
    stream: null,
    facing: 'user',
    rec: null,
    blob: null,
    blobUrl: '',
    phase: 'idle',
    phaseEnd: 0,
    phaseLen: 1,
    tick: null,
    index: 0,
    fromSummary: false,
    audioCtx: null,
    picTimer: null,
    pendingSave: null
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
  function store(key, value) {
    try {
      if (value === null) localStorage.removeItem('sgh-checkin-' + S.token + '-' + key);
      else if (value === undefined) return localStorage.getItem('sgh-checkin-' + S.token + '-' + key) || '';
      else localStorage.setItem('sgh-checkin-' + S.token + '-' + key, value);
    } catch (err) { /* private mode */ }
    return '';
  }

  var ERR = {
    invalid: ['Check the link', 'This check-in link isn’t valid', 'Use the exact link you were sent. If you need help, call or text the number below.'],
    inactive: ['Unavailable', 'This check-in link is turned off', 'If you think this is a mistake, call or text the number below.'],
    no_session: ['Start again', 'This check-in can’t be continued', 'Reload this page to start a new check-in. Your saved answers stay saved.'],
    no_open: ['Start again', 'There’s no unfinished check-in to continue', 'Reload this page to start a new check-in.'],
    already_submitted: ['Submitted', 'This check-in was already submitted', 'Reload this page to start a new one.'],
    unsupported: ['Browser', 'This browser can’t record video', 'Open the link in Safari on an iPhone, or in Chrome on an Android phone or computer. Don’t open it inside a text preview or a social media app.'],
    network: ['Connection', 'We couldn’t reach the check-in service', 'Check your connection and reload this page. Answers you already saved stay saved.'],
    server_error: ['Problem', 'Something went wrong on our side', 'Please call or text the number below and tell us what happened.'],
    bad_request: ['Not ready', 'The check-in service isn’t ready yet', 'Please call or text the number below.'],
    config: ['Not ready', 'This check-in page isn’t configured yet', 'The page is missing its saving address. Call or text the number below.'],
    too_small: ['Recording', 'The recording didn’t capture video', 'Please retake this question.'],
    too_large: ['Recording', 'That answer was too large to save', 'Please retake it a little shorter.'],
    incomplete: ['Missing answer', 'One or more answers aren’t saved yet', 'Go back to the summary and record the missing questions.'],
    upload_failed: ['Saving', 'We couldn’t save that answer', 'Check your connection and try again.']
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
  function withRetry(fn, maxTries) {
    var attempt = 0;
    function run() {
      return fn().then(function (res) {
        if (res && res.ok === false && (res.code === 'upload_failed' || res.code === 'server_error') && attempt < maxTries) {
          attempt += 1;
          $('retry-note').hidden = false;
          return wait(Math.min(8000, 1000 * Math.pow(2, attempt))).then(run);
        }
        return res;
      }, function (err) {
        if (attempt < maxTries) {
          attempt += 1;
          $('retry-note').hidden = false;
          return wait(Math.min(8000, 1000 * Math.pow(2, attempt))).then(run);
        }
        throw err;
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

  function listQuestions(target, questions) {
    target.innerHTML = '';
    questions.forEach(function (q) {
      var li = document.createElement('li');
      var strong = document.createElement('strong');
      strong.textContent = q.title + ': ';
      var text = String(q.text || '');
      var prefix = q.title + ':';
      if (text.indexOf(prefix) === 0) text = text.slice(prefix.length).trim();
      li.appendChild(strong);
      li.appendChild(document.createTextNode(text));
      target.appendChild(li);
    });
  }

  function init() {
    setPhone(CFG.supportPhone);
    if (!API || API.indexOf('PASTE_') !== -1) return fatal('config');
    if (!S.token) return fatal('invalid');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) return fatal('unsupported');
    api({ action: 'checkinHello' }).then(function (res) {
      if (!res.ok) return fatal(res.code);
      S.info = res;
      S.questions = res.questions || [];
      S.total = res.total || S.questions.length;
      setPhone(res.supportPhone);
      setTest(!!res.test);
      $('w-name').textContent = res.firstName || 'there';
      $('w-total').textContent = String(S.total);
      $('w-week').textContent = res.weekLabel || 'Weekly check-in';
      listQuestions($('w-questions'), S.questions);
      if (res.openSubmission && res.openSubmission.sid) {
        var savedCount = (res.openSubmission.saved || []).filter(Boolean).length;
        $('w-resume').hidden = false;
        $('w-resume-text').textContent = 'You have an unfinished check-in from ' + res.openSubmission.startedText + ' with ' + savedCount + ' of ' + S.total + ' answers saved.';
        $('btn-resume').hidden = false;
        $('btn-resume').setAttribute('data-sid', res.openSubmission.sid);
        $('btn-to-check').textContent = 'Start a new check-in';
        $('btn-to-check').className = 'btn btn-ghost';
      }
      if (res.submittedThisWeek > 0) {
        $('w-done-week').hidden = false;
        $('w-done-week').textContent = 'You already submitted ' + (res.submittedThisWeek === 1 ? 'a check-in' : res.submittedThisWeek + ' check-ins') + ' this week. You can send another if something changed.';
      }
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
    $('btn-begin').disabled = !(S.camOk && S.micOk);
  }

  function getStream(facing) {
    var constraints = {
      video: { facingMode: facing, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } },
      audio: { echoCancellation: true, noiseSuppression: true }
    };
    return navigator.mediaDevices.getUserMedia(constraints).catch(function () {
      return navigator.mediaDevices.getUserMedia({ video: { facingMode: facing }, audio: true });
    });
  }

  function startDevices() {
    $('check-alert').hidden = true;
    $('btn-cam').disabled = true;
    $('btn-cam').textContent = 'Waiting for permission…';
    getStream(S.facing).then(function (stream) {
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
      setRow('ck-cam', 'ok', 'Connected');
      setRow('ck-mic', 'ok', 'Connected. Say hello and watch the bar.');
      $('btn-cam').hidden = true;
      $('btn-switch-check').hidden = false;
      watchMic(stream);
      watchPicture();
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

  function switchCamera() {
    if (S.phase === 'answer' || S.phase === 'starting') return;
    var next = S.facing === 'user' ? 'environment' : 'user';
    var old = S.stream;
    // Get the other camera first. Only let go of the current one once the new one works.
    getStream(next).then(function (stream) {
      if (old && stream !== old) old.getTracks().forEach(function (t) { t.onended = null; t.stop(); });
      var settings = {};
      try { settings = stream.getVideoTracks()[0].getSettings() || {}; } catch (err) { settings = {}; }
      if (!settings.facingMode || settings.facingMode === next) S.facing = next;
      S.stream = stream;
      attach(stream);
    }).catch(function () {
      if (!old) return;
      var live = old.getVideoTracks().some(function (t) { return t.readyState === 'live'; });
      if (!live) {
        getStream(S.facing).then(function (stream) { S.stream = stream; attach(stream); }).catch(function () {});
      }
    });
  }

  function attach(stream) {
    ['preview', 'live'].forEach(function (id) {
      var el = $(id);
      el.srcObject = stream;
      el.muted = true;
      el.setAttribute('playsinline', '');
      var frame = el.closest('.frame');
      if (frame) frame.classList.toggle('rear', S.facing !== 'user');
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
      for (var i = 0; i < data.length; i += 4) sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      var mean = sum / (data.length / 4);
      $('check-hint').hidden = false;
      $('check-hint').textContent = mean > 18 ? 'The picture looks usable.' : 'The picture looks dark. Add light or uncover the camera.';
    }, 700);
  }
  function watchMic(stream) {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      if (!S.audioCtx) S.audioCtx = new AC();
      var src = S.audioCtx.createMediaStreamSource(stream);
      var an = S.audioCtx.createAnalyser();
      an.fftSize = 1024;
      src.connect(an);
      var buf = new Float32Array(an.fftSize);
      (function loop() {
        if (S.phase !== 'idle') return;
        an.getFloatTimeDomainData(buf);
        var rms = 0;
        for (var i = 0; i < buf.length; i++) rms += buf[i] * buf[i];
        rms = Math.sqrt(rms / buf.length);
        $('mic-level').style.width = Math.min(100, rms * 700) + '%';
        requestAnimationFrame(loop);
      })();
      if (S.audioCtx.state === 'suspended') S.audioCtx.resume();
    } catch (err) { /* the track is enough */ }
  }

  function begin(resumeSid) {
    $('btn-begin').disabled = true;
    $('btn-resume').disabled = true;
    var payload = { action: 'checkinBegin' };
    if (resumeSid) { payload.resume = true; payload.sid = resumeSid; }
    api(payload).then(function (res) {
      if (!res.ok) return fatal(res.code);
      S.sid = res.sid;
      store('sid', res.sid);
      S.questions = res.questions || S.questions;
      S.total = res.total || S.questions.length;
      S.saved = res.saved || S.questions.map(function () { return false; });
      S.weekLabel = res.weekLabel;
      S.phase = 'ready';
      clearInterval(S.picTimer);
      var next = firstUnsaved();
      if (next === -1) return showSummary();
      showQuestion(next);
    }).catch(function () {
      $('btn-begin').disabled = false;
      $('btn-resume').disabled = false;
      fatal('network');
    });
  }
  function firstUnsaved() {
    for (var i = 0; i < S.total; i++) if (!S.saved[i]) return i;
    return -1;
  }

  function showQuestion(index) {
    S.index = index;
    var q = S.questions[index] || {};
    $('q-count').textContent = 'Question ' + (index + 1) + ' of ' + S.total + (q.title ? ' · ' + q.title : '');
    $('q-text').textContent = q.text || '';
    $('btn-ready').hidden = false;
    $('btn-finish').hidden = true;
    $('idle-pill').hidden = false;
    $('rec-pill').hidden = true;
    $('frame').setAttribute('data-state', 'read');
    $('cam-lost').hidden = true;
    $('btn-switch').hidden = false;
    show('s-question');
    if (S.stream) attach(S.stream);
    phaseRead(q.readSeconds || 5);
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
        else if (S.phase === 'answer') stopAnswer();
      }
    };
    step();
    S.tick = setInterval(step, 200);
  }
  function phaseRead(secs) {
    S.phase = 'read';
    S.phaseLen = secs * 1000;
    S.phaseEnd = Date.now() + S.phaseLen;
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
    var q = S.questions[S.index] || {};
    S.answerSeconds = q.answerSeconds || 50;
    S.phaseLen = S.answerSeconds * 1000;
    S.phaseEnd = Date.now() + S.phaseLen;
    $('idle-pill').hidden = true;
    $('rec-pill').hidden = false;
    $('btn-ready').hidden = true;
    $('btn-finish').hidden = false;
    $('btn-switch').hidden = true;
    $('frame').setAttribute('data-state', 'answer');
    $('phase-label').textContent = 'Recording';
    $('phase-label').className = 'phase answer';
    $('phase-help').textContent = 'Answer now. Press Stop recording when you’re done.';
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
    for (var i = 0; i < types.length; i++) {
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

  function stopAnswer() {
    if (S.phase !== 'answer') return;
    S.phase = 'review';
    clearInterval(S.tick);
    var handle = S.rec;
    S.rec = null;
    stopRecorder(handle).then(function (blob) {
      if (!blob || blob.size < 800) {
        $('r-note').textContent = 'That recording didn’t capture video. Please retake this question.';
        S.blob = null;
        showReview(null);
        return;
      }
      S.blob = blob;
      showReview(blob);
    });
  }

  function showReview(blob) {
    var q = S.questions[S.index] || {};
    $('r-count').textContent = 'Question ' + (S.index + 1) + ' of ' + S.total + (q.title ? ' · ' + q.title : '');
    $('r-text').textContent = q.text || '';
    var v = $('playback');
    if (S.blobUrl) { try { URL.revokeObjectURL(S.blobUrl); } catch (err) { /* ignore */ } }
    if (blob) {
      S.blobUrl = URL.createObjectURL(blob);
      v.src = S.blobUrl;
      v.hidden = false;
      $('btn-keep').hidden = false;
      if (!$('r-note').textContent || $('r-note').textContent.indexOf('didn’t') === -1) $('r-note').textContent = 'Watch it if you like. Keep it, or retake this question.';
    } else {
      v.removeAttribute('src');
      v.hidden = true;
      $('btn-keep').hidden = true;
    }
    S.phase = 'review';
    show('s-review');
  }

  function retakeQuestion(index, fromSummary) {
    S.fromSummary = !!fromSummary;
    showQuestion(index);
  }

  function keepAnswer() {
    if (!S.blob) return;
    var index = S.index;
    var blob = S.blob;
    S.pendingSave = { index: index, blob: blob };
    savePending();
  }

  function savePending() {
    var p = S.pendingSave;
    if (!p) return;
    S.phase = 'save';
    $('save-count').textContent = 'Saving answer ' + (p.index + 1) + ' of ' + S.total;
    $('save-bar').style.width = '0%';
    $('save-pct').textContent = '0%';
    $('retry-note').hidden = true;
    $('btn-save-back').hidden = true;
    show('s-saving');
    uploadBlob(p.index, p.blob).then(function (res) {
      if (!res || !res.ok) throw Object.assign(new Error('save'), { code: res && res.code });
      S.saved = res.saved || S.saved;
      S.saved[p.index] = true;
      S.pendingSave = null;
      S.blob = null;
      afterSaved(p.index);
    }).catch(function (err) {
      $('save-count').textContent = 'That answer didn’t save';
      $('retry-note').hidden = false;
      $('retry-note').textContent = 'Check your connection, then go back and keep the answer again. Your recording is still here.';
      $('btn-save-back').hidden = false;
    });
  }

  function afterSaved(index) {
    if (S.fromSummary) {
      S.fromSummary = false;
      return showSummary();
    }
    var next = -1;
    for (var i = index + 1; i < S.total; i++) if (!S.saved[i]) { next = i; break; }
    if (next === -1) next = firstUnsaved();
    if (next === -1) return showSummary();
    showQuestion(next);
  }

  function uploadBlob(index, blob) {
    return blob.arrayBuffer().then(function (buf) {
      var bytes = new Uint8Array(buf);
      var offset = 0;
      var ready = false;
      var mime = blob.type || 'video/webm';
      function step() {
        var initP = ready ? Promise.resolve({ ok: true, received: offset }) : withRetry(function () {
          return api({ action: 'checkinUploadInit', index: index, mime: mime, totalBytes: bytes.length });
        }, 4);
        return initP.then(function (res) {
          if (!res.ok) {
            if (res.code === 'restart') { ready = false; offset = 0; return step(); }
            return res;
          }
          ready = true;
          offset = res.received || 0;
          if (offset >= bytes.length && !res.complete) return { ok: true, saved: S.saved };
          var end = Math.min(offset + CHUNK, bytes.length);
          return withRetry(function () {
            return api({ action: 'checkinUploadChunk', index: index, offset: offset, data: bytesToB64(bytes.subarray(offset, end)) });
          }, 4).then(function (chunk) {
            if (!chunk.ok && chunk.code === 'restart') { ready = false; offset = 0; return step(); }
            if (!chunk.ok && chunk.code === 'bad_offset') { offset = chunk.received || 0; return step(); }
            if (!chunk.ok) return chunk;
            offset = chunk.received;
            var pct = Math.round(offset / bytes.length * 100);
            $('save-bar').style.width = pct + '%';
            $('save-pct').textContent = pct + '%';
            if (offset < bytes.length || !chunk.complete) return step();
            return chunk;
          });
        });
      }
      return step();
    });
  }

  function showSummary() {
    S.phase = 'summary';
    $('sum-week').textContent = S.weekLabel || 'Summary';
    var list = $('sum-list');
    list.innerHTML = '';
    S.questions.forEach(function (q, i) {
      var li = document.createElement('li');
      li.className = 'sum-item' + (S.saved[i] ? '' : ' missing');
      var left = document.createElement('div');
      var t = document.createElement('p');
      t.className = 'sum-title';
      t.textContent = (i + 1) + '. ' + q.title;
      var st = document.createElement('p');
      st.className = 'sum-status';
      st.textContent = S.saved[i] ? 'Saved' : 'Not recorded yet';
      left.appendChild(t);
      left.appendChild(st);
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn ' + (S.saved[i] ? 'btn-ghost' : 'btn-primary');
      btn.textContent = S.saved[i] ? 'Retake' : 'Record';
      btn.addEventListener('click', function () { retakeQuestion(i, true); });
      li.appendChild(left);
      li.appendChild(btn);
      list.appendChild(li);
    });
    var missing = firstUnsaved() !== -1;
    $('btn-submit').disabled = missing;
    $('sum-alert').hidden = !missing;
    if (missing) $('sum-alert').textContent = 'Record the missing questions before you submit.';
    show('s-summary');
  }

  function submitCheckin() {
    if (S.phase === 'submitting' || S.phase === 'done') return;
    S.phase = 'submitting';
    $('btn-submit').disabled = true;
    $('save-count').textContent = 'Submitting your check-in…';
    $('save-bar').style.width = '100%';
    $('save-pct').textContent = '';
    $('btn-save-back').hidden = true;
    show('s-saving');
    withRetry(function () { return api({ action: 'checkinFinish' }); }, 4).then(function (res) {
      if (!res.ok) {
        if (res.code === 'incomplete') {
          S.phase = 'summary';
          return showSummary();
        }
        return fatal(res.code);
      }
      S.phase = 'done';
      store('sid', null);
      stopEverything();
      $('d-name').textContent = (S.info && S.info.firstName) || '';
      $('d-week').textContent = res.weekLabel ? ' for ' + res.weekLabel.replace(/^Week of /, 'the week of ') : '';
      setTest(!!(S.info && S.info.test));
      show('s-done');
    }).catch(function () { fatal('network'); });
  }

  window.addEventListener('beforeunload', function (e) {
    if (S.phase === 'answer' || S.phase === 'review' || S.phase === 'save') {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  $('btn-to-check').addEventListener('click', function () {
    S.resumeSid = '';
    S.startNew = !!S.hasOpen; // an unfinished check-in exists; make the start button spell it out
    $('btn-begin').textContent = S.startNew ? 'Start a new check-in' : 'Start check-in';
    show('s-check');
  });
  $('btn-resume').addEventListener('click', function () {
    S.resumeSid = this.getAttribute('data-sid') || '';
    S.startNew = false;
    $('btn-begin').textContent = 'Continue check-in';
    if (S.stream) begin(S.resumeSid);
    else show('s-check');
  });
  $('btn-cam').addEventListener('click', startDevices);
  $('btn-switch-check').addEventListener('click', switchCamera);
  $('btn-switch').addEventListener('click', switchCamera);
  $('btn-begin').addEventListener('click', function () { begin(S.resumeSid || ''); });
  $('btn-ready').addEventListener('click', startAnswer);
  $('btn-finish').addEventListener('click', stopAnswer);
  $('btn-keep').addEventListener('click', keepAnswer);
  $('btn-retake').addEventListener('click', function () { S.blob = null; showQuestion(S.index); });
  $('btn-save-back').addEventListener('click', function () { showReview(S.pendingSave && S.pendingSave.blob); });
  $('btn-submit').addEventListener('click', submitCheckin);
  $('btn-reload').addEventListener('click', function () { location.reload(); });
  init();
})();
