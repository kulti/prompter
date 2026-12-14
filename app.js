'use strict';
const $ = id => document.getElementById(id);
const MODEL_URL = new URL('model/ru-small-0.22.tar.gz', location.href).href;
const LATENCY = 0.25; // seconds between speech and partial result, for provisional times
const params = new URLSearchParams(location.search);
const AUTOTEST = params.has('autotest');

// ---------- settings ----------
const DEFAULTS = { font: 48, line: 25, width: 90, keyword: 'стоп дубль', mirror: false, flip: false, showHeard: true, recordAudio: true };
const settings = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('prompter.settings') || '{}'));
$('script').value = localStorage.getItem('prompter.script') || '';

function applySettings() {
  const r = document.documentElement.style;
  r.setProperty('--font', settings.font + 'px');
  r.setProperty('--readline', settings.line + '%');
  r.setProperty('--width', settings.width + '%');
  $('fontVal').textContent = settings.font + ' px';
  $('lineVal').textContent = settings.line + '% сверху';
  $('widthVal').textContent = settings.width + '%';
  $('prompter').classList.toggle('mirror', settings.mirror);
  $('prompter').classList.toggle('flip', settings.flip);
  $('heard').classList.toggle('hidden', !settings.showHeard);
  localStorage.setItem('prompter.settings', JSON.stringify(settings));
}
for (const k of ['font', 'line', 'width']) {
  $(k).value = settings[k];
  $(k).addEventListener('input', () => { settings[k] = +$(k).value; applySettings(); });
}
$('keyword').value = settings.keyword;
$('keyword').addEventListener('change', () => { settings.keyword = $('keyword').value.trim(); applySettings(); });
for (const k of ['mirror', 'flip', 'showHeard', 'recordAudio']) {
  $(k).checked = settings[k];
  $(k).addEventListener('change', () => { settings[k] = $(k).checked; applySettings(); });
}
$('script').addEventListener('input', () => localStorage.setItem('prompter.script', $('script').value));
applySettings();

function show(view) {
  for (const v of ['setup', 'prompter', 'results']) $(v).classList.toggle('hidden', v !== view);
}
function hint(msg) { $('hint').textContent = msg || ''; }

// ---------- model ----------
let model = null, modelLoading = null;
function setModelStatus(text, ok) { $('modelStatus').textContent = text; $('modelStatus').classList.toggle('ok', !!ok); }

// Download progress: percent, MB, speed-based time estimate; then an "unpacking" phase with a stopwatch.
const prog = { t0: 0, samples: [], phase: '', timer: null, extractT0: 0 };
function fmtDur(sec) {
  sec = Math.max(0, Math.round(sec));
  return sec < 60 ? sec + ' с' : Math.floor(sec / 60) + ' мин ' + String(sec % 60).padStart(2, '0') + ' с';
}
function showProgress(text, frac) {
  $('progress').classList.remove('hidden');
  $('progress').classList.toggle('indeterminate', frac == null);
  if (frac != null) $('progressBar').style.width = (frac * 100).toFixed(1) + '%';
  $('progressText').textContent = text;
  if (params.has('voskdebug')) console.log('UI', text);
}
function hideProgress() { $('progress').classList.add('hidden'); clearInterval(prog.timer); prog.timer = null; }
function onModelProgress(msg) {
  const now = performance.now() / 1000;
  if (msg.phase === 'download') {
    if (prog.phase !== 'download') { prog.phase = 'download'; prog.t0 = now; prog.samples = []; }
    const { loaded, total } = msg;
    prog.samples.push([now, loaded]);
    while (prog.samples.length > 2 && now - prog.samples[0][0] > 5) prog.samples.shift(); // speed over last ~5 s
    const [t1, l1] = prog.samples[0];
    const speed = now - t1 > 0.5 ? (loaded - l1) / (now - t1) : 0;
    const mb = x => (x / 1048576).toFixed(1);
    let text = total ? `Скачивание модели: ${Math.floor(100 * loaded / total)}% · ${mb(loaded)} из ${mb(total)} МБ` : `Скачивание модели: ${mb(loaded)} МБ`;
    if (speed > 0) text += ` · ${mb(speed)} МБ/с`;
    if (speed > 0 && total) text += ` · осталось ~${fmtDur((total - loaded) / speed)}`;
    else if (now - prog.t0 > 1) text += ' · оцениваю время…';
    showProgress(text, total ? loaded / total : null);
    setModelStatus('модель: скачивание ' + (total ? Math.floor(100 * loaded / total) + '%' : '…'));
  } else if (msg.phase === 'extract' || msg.phase === 'cached') {
    prog.phase = msg.phase; prog.extractT0 = now;
    const label = msg.phase === 'extract' ? 'Распаковка модели (один раз, обычно до минуты)' : 'Загрузка модели';
    const tick = () => showProgress(`${label}… ${fmtDur(performance.now() / 1000 - prog.extractT0)}`, null);
    tick(); clearInterval(prog.timer); prog.timer = setInterval(tick, 1000);
    setModelStatus(msg.phase === 'extract' ? 'модель: распаковка…' : 'модель: загрузка…');
  }
}

function loadModel() {
  if (model) return Promise.resolve(model);
  if (!modelLoading) {
    setModelStatus('модель: подготовка…');
    showProgress('Запуск распознавания… (несколько секунд)', null);
    $('loadModel').disabled = true;
    modelLoading = new Promise((resolve, reject) => {
      const m = new Vosk.Model(MODEL_URL, params.has('voskdebug') ? 2 : -1);
      m.on('progress', onModelProgress);
      m.on('load', msg => msg.result ? resolve(m) : reject(new Error('модель не загрузилась')));
      m.on('error', msg => reject(new Error(msg.error)));
    }).then(m => {
      model = m;
      localStorage.setItem('prompter.modelCached', '1');
      setModelStatus('модель готова', true);
      hideProgress();
      $('loadModel').classList.add('hidden');
      return m;
    }).catch(e => {
      modelLoading = null;
      $('loadModel').disabled = false;
      setModelStatus('ошибка загрузки модели');
      hideProgress();
      throw e;
    });
  }
  return modelLoading;
}
$('loadModel').addEventListener('click', () => loadModel().catch(e => hint(String(e))));
if (localStorage.getItem('prompter.modelCached') || AUTOTEST) loadModel().catch(() => {});

// ---------- session ----------
let doc, tracker, wordEls = [];
let stream, ctx, proc, recognizer, mediaRec, chunks = [], audioMime = '';
let fed = 0, sampleRate = 48000, running = false, paused = false, startedAt = null, wakeLock = null;
let autoScroll = true, scrollTarget = 0, lastCursor = -1;

const now = () => fed / sampleRate;

function render() {
  const box = $('text');
  box.innerHTML = '';
  wordEls = [];
  for (const para of doc.paragraphs) {
    const p = document.createElement('p');
    para.tokens.forEach((t, k) => {
      if (k) p.appendChild(document.createTextNode(' '));
      const s = document.createElement('span');
      s.textContent = t.text;
      if (t.word >= 0) { s.className = 'w'; s.dataset.i = t.word; wordEls[t.word] = s; } else s.className = 'p';
      p.appendChild(s);
    });
    box.appendChild(p);
  }
}

function updateView() {
  const c = tracker.cursor;
  for (let i = 0; i < wordEls.length; i++) {
    const cls = i < c ? (tracker.times[i] || doc.words[i].soft ? 'w read' : 'w skipped') : i === c ? 'w cur' : 'w';
    if (wordEls[i].className !== cls) wordEls[i].className = cls;
  }
  const jump = lastCursor === -1;
  if (c !== lastCursor) { lastCursor = c; autoScroll = true; }
  const el = wordEls[Math.min(c, wordEls.length - 1)];
  if (el) {
    const sc = $('scroller');
    const line = sc.clientHeight * settings.line / 100;
    scrollTarget = el.offsetTop + el.offsetHeight / 2 - line;
    if (jump) sc.scrollTop = scrollTarget;
  }
}

function scrollLoop() {
  const sc = $('scroller');
  if (!$('prompter').classList.contains('hidden') && autoScroll) {
    const d = scrollTarget - sc.scrollTop;
    if (Math.abs(d) > 1) sc.scrollTop += d * 0.12;
  }
  requestAnimationFrame(scrollLoop);
}
requestAnimationFrame(scrollLoop);
for (const ev of ['touchstart', 'wheel']) $('scroller').addEventListener(ev, () => { autoScroll = false; }, { passive: true });

$('text').addEventListener('click', e => {
  const i = e.target.dataset && e.target.dataset.i;
  if (i == null || !tracker) return;
  if (previewing) { for (let k = 0; k < tracker.times.length; k++) tracker.times[k] = k < +i ? { s: 0, e: 0 } : null; tracker.cursor = +i; updateView(); return; }
  tracker.jumpTo(+i, now());
  updateView();
});

function keywordWords() { return settings.keyword.split(/\s+/).map(Align.norm).filter(Boolean); }

// Preview: check font / reading line on the rig without the mic. Tap words to move.
let previewing = false;
function preview(at) {
  doc = Align.parseScript($('script').value);
  if (!doc.words.length) { hint('Сначала вставьте текст.'); return; }
  render(); show('prompter');
  tracker = new Align.Tracker(doc, {});
  for (let i = 0; i < Math.min(at || 0, doc.words.length); i++) tracker.times[i] = { s: 0, e: 0 };
  tracker.cursor = at || 0;
  previewing = true; lastCursor = -1; autoScroll = true;
  $('btnPause').classList.add('hidden'); $('btnRetake').classList.add('hidden');
  $('heard').textContent = 'предпросмотр — нажмите на слово';
  requestAnimationFrame(updateView);
}
$('preview').addEventListener('click', () => preview(0));

async function start() {
  previewing = false;
  $('btnPause').classList.remove('hidden'); $('btnRetake').classList.remove('hidden');
  $('heard').textContent = '';
  const text = $('script').value;
  doc = Align.parseScript(text);
  if (!doc.words.length) { hint('Сначала вставьте текст.'); return; }
  hint('');
  let m;
  if (!model) hint('Начнём, как только загрузится модель.');
  try { m = await loadModel(); } catch (e) { hint('Не удалось загрузить модель: ' + e.message + '. Проверьте интернет и нажмите ещё раз.'); return; }
  hint('');

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
  } catch (e) { hint('Нет доступа к микрофону: ' + e.message); return; }

  render();
  show('prompter');
  const kw = keywordWords();
  tracker = new Align.Tracker(doc, { keyword: kw });
  lastCursor = -1; autoScroll = true; $('scroller').scrollTop = 0;
  updateView();

  ctx = new (window.AudioContext || window.webkitAudioContext)();
  await ctx.resume();
  sampleRate = ctx.sampleRate; fed = 0;
  recognizer = new m.KaldiRecognizer(sampleRate, Align.grammar(doc, kw));
  recognizer.setWords(true);
  recognizer.on('partialresult', msg => onPartial(msg.result.partial || ''));
  recognizer.on('result', msg => onFinal(msg.result));

  const src = ctx.createMediaStreamSource(stream);
  proc = ctx.createScriptProcessor(4096, 1, 1);
  const mute = ctx.createGain(); mute.gain.value = 0;
  proc.onaudioprocess = e => {
    if (!running) return;
    window.__frames = (window.__frames || 0) + 1;
    const buf = e.inputBuffer;
    recognizer.acceptWaveform(buf);
    fed += buf.length;
    const d = buf.getChannelData(0);
    let sum = 0; for (let i = 0; i < d.length; i += 4) sum += d[i] * d[i];
    window.__maxRms = Math.max(window.__maxRms || 0, Math.sqrt(sum / (d.length / 4)));
    $('level').firstChild.style.width = Math.min(100, Math.sqrt(sum / (d.length / 4)) * 400) + '%';
  };
  src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);

  chunks = []; mediaRec = null; audioMime = '';
  if (settings.recordAudio && window.MediaRecorder) {
    audioMime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(t => MediaRecorder.isTypeSupported(t)) || '';
    mediaRec = new MediaRecorder(stream, audioMime ? { mimeType: audioMime } : undefined);
    audioMime = mediaRec.mimeType || audioMime;
    mediaRec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    mediaRec.start(1000);
  }
  running = true; paused = false; startedAt = new Date();
  $('rec').classList.add('on');
  $('btnPause').textContent = '❚❚';
  acquireWakeLock();
  if (!AUTOTEST) countdown(3);
}

function countdown(n) {
  const el = $('countdown');
  el.classList.remove('hidden');
  el.textContent = n;
  const tick = () => { n--; if (n <= 0) el.classList.add('hidden'); else { el.textContent = n; setTimeout(tick, 800); } };
  setTimeout(tick, 800);
}

function onPartial(text) {
  window.__partials = (window.__partials || 0) + 1;
  if (settings.showHeard) $('heard').textContent = text.split(' ').slice(-8).join(' ');
  if (paused) { tracker.lastLen = text.split(/\s+/).filter(Boolean).length; return; }
  if (tracker.partial(text, now() - LATENCY)) updateView();
}

function onFinal(res) {
  if (!tracker) return;
  if (paused) { tracker.uttStart = tracker.cursor; tracker.uttOffset = 0; tracker.lastLen = 0; return; }
  tracker.final(res.result, res.text, now() - LATENCY);
  updateView();
}

function togglePause() {
  paused = !paused;
  if (!paused) tracker.uttOffset = tracker.lastLen; // ignore what was said during pause
  $('btnPause').textContent = paused ? '▶' : '❚❚';
  $('rec').classList.toggle('on', !paused);
}

async function stop() {
  if (previewing) { previewing = false; show('setup'); return; }
  if (!running) return;
  recognizer.retrieveFinalResult();
  await new Promise(r => setTimeout(r, 700));
  running = false;
  const duration = now();
  proc.disconnect();
  let audio = null;
  if (mediaRec && mediaRec.state !== 'inactive') {
    await new Promise(r => { mediaRec.onstop = r; mediaRec.stop(); });
    audio = new Blob(chunks, { type: audioMime || 'audio/mp4' });
  }
  stream.getTracks().forEach(t => t.stop());
  recognizer.remove();
  ctx.close();
  $('rec').classList.remove('on');
  releaseWakeLock();
  const session = buildSession(duration, audio);
  await saveSession(session).catch(() => {});
  showResults(session);
}

function buildSession(duration, audio) {
  const stamp = startedAt.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  const ext = /webm/.test(audioMime) ? 'webm' : 'm4a';
  const segments = tracker.segments();
  return {
    name: 'prompter-' + stamp,
    json: {
      app: 'prompter', version: 1, startedAt: startedAt.toISOString(), duration: +duration.toFixed(2),
      sampleRate, keyword: settings.keyword, audioFile: audio ? 'prompter-' + stamp + '.' + ext : null,
      note: 'Время в секундах от начала записи звука на этом устройстве.',
      segments, keep: tracker.cutList(),
      retakes: tracker.attempts.map(a => ({ sentence: a.sent, start: +a.start.toFixed(2), end: +a.end.toFixed(2), how: a.kind })),
      events: tracker.events, script: $('script').value,
    },
    srt: tracker.srt(),
    audio, ext,
  };
}

function fmt(t) { if (t == null) return '—'; const m = Math.floor(t / 60), s = (t % 60).toFixed(1).padStart(4, '0'); return `${m}:${s}`; }

let current = null;
function showResults(session) {
  current = session;
  const segs = session.json.segments;
  const read = segs.filter(s => s.start != null).length;
  $('summary').textContent = `${fmt(session.json.duration)} · прочитано ${read}/${segs.length} · дублей ${session.json.retakes.length}`;
  $('dlAudio').classList.toggle('hidden', !session.audio);
  const tb = $('segTable').querySelector('tbody');
  tb.innerHTML = '';
  for (const s of segs) {
    const tr = document.createElement('tr');
    if (s.start == null) tr.className = 'miss';
    for (const v of [s.i + 1, fmt(s.start), fmt(s.end), s.retakes || '', s.text]) {
      const td = document.createElement('td'); td.textContent = v; tr.appendChild(td);
    }
    tb.appendChild(tr);
  }
  show('results');
}

async function saveFile(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

$('dlSrt').addEventListener('click', () => saveFile(new Blob([current.srt], { type: 'application/x-subrip' }), current.name + '.srt'));
$('dlJson').addEventListener('click', () => saveFile(new Blob([JSON.stringify(current.json, null, 1)], { type: 'application/json' }), current.name + '.json'));
$('dlAudio').addEventListener('click', () => current.audio && saveFile(current.audio, current.json.audioFile));
$('toSetup').addEventListener('click', () => { show('setup'); refreshLast(); });
$('again').addEventListener('click', () => start());
$('start').addEventListener('click', () => start());
$('btnRetake').addEventListener('click', () => { tracker.retake(now(), 'button'); updateView(); });
$('btnPause').addEventListener('click', togglePause);
$('btnStop').addEventListener('click', stop);

// ---------- wake lock ----------
async function acquireWakeLock() {
  try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {}
}
function releaseWakeLock() { if (wakeLock) wakeLock.release().catch(() => {}); wakeLock = null; }
document.addEventListener('visibilitychange', () => { if (running && document.visibilityState === 'visible') acquireWakeLock(); });
window.addEventListener('beforeunload', e => { if (running) { e.preventDefault(); e.returnValue = ''; } });

// ---------- last session (IndexedDB) ----------
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('prompter', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('sessions');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function saveSession(s) {
  const db = await idb();
  await new Promise((res, rej) => { const tx = db.transaction('sessions', 'readwrite'); tx.objectStore('sessions').put(s, 'last'); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}
async function loadSession() {
  const db = await idb();
  return new Promise((res, rej) => { const r = db.transaction('sessions').objectStore('sessions').get('last'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
async function refreshLast() {
  const s = await loadSession().catch(() => null);
  let b = $('lastBtn');
  if (!s) { if (b) b.remove(); return; }
  if (!b) {
    b = document.createElement('button'); b.id = 'lastBtn'; b.className = 'secondary';
    $('start').before(b);
  }
  b.textContent = 'Последняя запись';
  b.onclick = () => showResults(s);
}
refreshLast();

// ---------- offline ----------
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');

// ---------- automated end-to-end test (headless Chrome with a fake microphone) ----------
if (params.has('preview')) {
  window.addEventListener('load', async () => {
    $('script').value = await (await fetch('test/script.txt')).text();
    for (const k of ['mirror', 'flip']) if (params.has(k)) { settings[k] = true; applySettings(); }
    preview(+params.get('preview'));
  });
}

if (AUTOTEST) {
  window.addEventListener('load', async () => {
    $('script').value = await (await fetch('test/script.txt')).text();
    settings.keyword = 'стоп дубль';
    await start();
    const report = () => fetch('/__log', { method: 'POST', body: JSON.stringify({
      t: +now().toFixed(2), frames: window.__frames, partials: window.__partials, maxRms: window.__maxRms, level: $('level').firstChild.style.width, cursor: tracker.cursor, n: doc.words.length, heard: $('heard').textContent,
      segments: tracker.segments(), retakes: tracker.attempts.length, keep: tracker.cutList(),
    }) }).catch(() => {});
    setInterval(report, 1000);
  });
}
