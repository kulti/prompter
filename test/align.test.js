// Run: jsc align.js test/align.test.js   (or: node -e "require('./align.js');require('./test/align.test.js')")
const log = typeof print !== 'undefined' ? print : console.log;
let fails = 0;
function eq(a, b, msg) { const A = JSON.stringify(a), B = JSON.stringify(b); if (A !== B) { fails++; log('FAIL ' + msg + ': ' + A + ' != ' + B); } else log('ok   ' + msg); }
const { parseScript, Tracker } = Align;

const doc = parseScript('Привет, друзья! Сегодня я расскажу про 3 способа.\n\nЭто будет быстро. Начнём с первого.');
eq(doc.words.length, 14, 'word count');
eq(doc.sentences.map(s => [s.first, s.last]), [[0, 1], [2, 7], [8, 10], [11, 13]], 'sentences');
eq(doc.words[6].soft, true, 'digit is soft');

let t = new Tracker(doc, { keyword: ['стоп', 'дубль'] });
t.partial('привет друзья', 1); eq(t.cursor, 2, 'partial advances');
t.final([{ word: 'привет', start: 0.5, end: 0.9 }, { word: 'друзья', start: 1.0, end: 1.4 }], '', 1.5);
eq(t.times[0], { s: 0.5, e: 0.9 }, 'final word times');
t.partial('сегодня я расскажу про способа', 3); eq(t.cursor, 8, 'soft digit skipped');
t.partial('сегодня я расскажу про способа это', 3.2); eq(t.cursor, 9, 'next sentence');

// noise word that appears later in text must not jump
t = new Tracker(doc, { keyword: ['стоп', 'дубль'] });
t.partial('привет друзья сегодня я', 1); eq(t.cursor, 4, 'base');
t.partial('привет друзья сегодня я способа', 1); eq(t.cursor, 4, 'stray far word ignored');
t.partial('привет друзья сегодня я про', 1); eq(t.cursor, 4, 'skip of 1 waits for confirm in partial');
t.partial('привет друзья сегодня я про способа', 1); eq(t.cursor, 8, 'confirmed skip');

// voice retake mid-sentence
t = new Tracker(doc, { keyword: ['стоп', 'дубль'] });
t.final([{ word: 'привет', start: 0, end: .4 }, { word: 'друзья', start: .5, end: 1 }], '', 1);
t.partial('сегодня я расскажу', 3); eq(t.cursor, 5, 'before retake');
t.partial('сегодня я расскажу стоп дубль', 4); eq(t.cursor, 2, 'retake to sentence start');
eq(t.attempts.length, 1, 'attempt recorded');
t.partial('сегодня я расскажу стоп дубль сегодня я', 5); eq(t.cursor, 4, 'continues after keyword in same utterance');
t.final([{ word: 'сегодня', start: 2, end: 2.3 }, { word: 'я', start: 2.3, end: 2.4 }, { word: 'расскажу', start: 2.4, end: 3 },
  { word: 'стоп', start: 3.2, end: 3.5 }, { word: 'дубль', start: 3.5, end: 3.9 },
  { word: 'сегодня', start: 4.5, end: 4.9 }, { word: 'я', start: 5, end: 5.1 }], '', 6);
eq(t.cursor, 4, 'final keeps position');
eq(t.times[2], { s: 4.5, e: 4.9 }, 'final times come from the new take');
eq(t.times[3], { s: 5, e: 5.1 }, 'final times 2');

// retake right at sentence boundary goes to previous sentence
t = new Tracker(doc, { keyword: ['стоп', 'дубль'] });
t.final([{ word: 'привет', start: 0, end: .4 }, { word: 'друзья', start: .5, end: 1 }], '', 1);
t.final([{ word: 'стоп', start: 2, end: 2.3 }, { word: 'дубль', start: 2.3, end: 2.6 }], '', 3);
eq(t.cursor, 0, 'retake at boundary -> previous sentence');
t.final([{ word: 'привет', start: 4, end: 4.4 }, { word: 'друзья', start: 4.5, end: 5 }], '', 5);
eq(t.segments()[0], { i: 0, text: 'Привет, друзья!', start: 4, end: 5, retakes: 1 }, 'segment uses last take');

// button retake ignores words already heard in this utterance
t = new Tracker(doc, {});
t.partial('привет друзья сегодня', 1); eq(t.cursor, 3, 'pre');
t.retake(2); eq(t.cursor, 2, 'button retake');
t.partial('привет друзья сегодня', 2.1); eq(t.cursor, 2, 'old words not re-applied');
t.partial('привет друзья сегодня сегодня я', 2.5); eq(t.cursor, 4, 'new words applied');

// cut list skips discarded take
t = new Tracker(doc, { keyword: ['стоп', 'дубль'] });
t.final([{ word: 'привет', start: 0, end: .4 }, { word: 'друзья', start: .5, end: 1 }], '', 1);
t.final([{ word: 'сегодня', start: 2, end: 2.4 }, { word: 'стоп', start: 3, end: 3.3 }, { word: 'дубль', start: 3.3, end: 3.6 }], '', 4);
t.final('сегодня я расскажу про способа'.split(' ').map((w, k) => ({ word: w, start: 5 + k * .4, end: 5.3 + k * .4 })), '', 8);
eq(t.cutList(), [{ start: 0, end: 1.4 }, { start: 4.75, end: 7.3 }], 'cut list');
log(t.srt().split('\n').slice(0, 3).join(' | '));
log(fails ? fails + ' FAILED' : 'ALL OK');
const d2 = parseScript('Главное — чтобы текст шёл.');
eq(new Tracker(d2, {}).segments()[0].text, 'Главное — чтобы текст шёл.', 'dash kept in segment text');
eq(JSON.parse(Align.grammar(d2, [])).includes('шёл'), true, 'grammar keeps ё');
log(fails ? fails + ' FAILED' : 'ALL OK');
