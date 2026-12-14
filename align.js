// Text parsing, speech-to-script alignment and export.
// Pure logic, no DOM: runs in the browser and in tests (jsc / node).
(function (root) {
  'use strict';

  // Form used by the recognizer vocabulary (keeps ё) and the form used for matching (ё -> е).
  function vocab(s) {
    return s.toLowerCase().replace(/[^a-zа-яё0-9-]/g, '').replace(/^-+|-+$/g, '');
  }
  function norm(s) { return vocab(s).replace(/ё/g, 'е'); }

  // Script -> paragraphs / sentences / words.
  // words[i] = { text, norm, soft, sent, para }; soft = can't be recognized (digits etc.), skipped silently.
  function parseScript(text) {
    const words = [], sentences = [], paragraphs = [];
    const paras = text.replace(/\r/g, '').split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
    paras.forEach((p, pi) => {
      const para = { tokens: [] };
      paragraphs.push(para);
      let sentStart = true;
      for (const chunk of p.split(/\s+/)) {
        const n = norm(chunk);
        if (!n) {
          para.tokens.push({ text: chunk, word: -1 });
          if (words.length && words[words.length - 1].para === pi) words[words.length - 1].after = chunk;
          continue;
        }
        if (sentStart) { sentences.push({ first: words.length, last: words.length, para: pi }); sentStart = false; }
        const si = sentences.length - 1;
        sentences[si].last = words.length;
        para.tokens.push({ text: chunk, word: words.length });
        words.push({ text: chunk, norm: n, vocab: vocab(chunk), soft: /\d/.test(n), sent: si, para: pi });
        if (/[.!?…]["»”)]*$/.test(chunk)) sentStart = true;
      }
    });
    return { words, sentences, paragraphs };
  }

  function lev(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 3;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++)
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[b.length];
  }

  function same(a, b) {
    if (a === b) return true;
    const m = Math.min(a.length, b.length);
    if (m >= 4 && lev(a, b) <= 1) return true;          // small recognition slip
    if (m >= 6 && a.slice(0, 5) === b.slice(0, 5)) return true; // different word ending
    return false;
  }

  // Align recognized words to the script starting at script position `pos`.
  // A match that skips script words needs the next recognized word to confirm it,
  // so a stray word doesn't make the prompter jump ahead.
  function align(doc, pos, rec, opts) {
    const W = doc.words, n = W.length, maxSkip = opts.maxSkip;
    const matches = [];
    for (let i = 0; i < rec.length && pos < n; i++) {
      let j = pos, hard = 0, found = -1, hardSkipped = 0;
      while (j < n && hard <= maxSkip) {
        if (!W[j].soft && same(rec[i], W[j].norm)) { found = j; hardSkipped = hard; break; }
        if (!W[j].soft) hard++;
        j++;
      }
      if (found < 0) continue;
      if (hardSkipped > 0) {
        if (i + 1 < rec.length) {
          let k = found + 1;
          while (k < n && W[k].soft) k++;
          if (!(k < n && same(rec[i + 1], W[k].norm))) continue; // not confirmed: treat as noise
        } else if (!(opts.final && hardSkipped <= 1)) {
          break; // last word of a partial: wait for more speech
        }
      }
      matches.push([i, found]);
      pos = found + 1;
    }
    return { pos, matches };
  }

  function findSeq(rec, kw, from) {
    if (!kw.length) return -1;
    outer: for (let i = from; i + kw.length <= rec.length; i++) {
      for (let k = 0; k < kw.length; k++) if (rec[i + k] !== kw[k]) continue outer;
      return i;
    }
    return -1;
  }

  class Tracker {
    constructor(doc, opts) {
      this.doc = doc;
      this.opts = Object.assign({ maxSkip: 4, keyword: [] }, opts);
      this.times = new Array(doc.words.length).fill(null); // {s, e, prov}
      this.cursor = 0;      // next script word to be read
      this.attempts = [];   // discarded takes
      this.events = [];
      this.uttStart = 0; this.uttOffset = 0; this.uttHits = 0; this.lastLen = 0;
    }

    get done() { return this.cursor >= this.doc.words.length; }

    partial(text, now) {
      const rec = text.split(/\s+/).map(norm).filter(Boolean).map(w => ({ w }));
      this.lastLen = rec.length;
      return this._apply(rec, false, now);
    }

    // result: vosk word list [{word, start, end}] (may be missing)
    final(result, text, now) {
      const rec = result && result.length
        ? result.map(r => ({ w: norm(r.word), s: r.start, e: r.end })).filter(r => r.w)
        : (text || '').split(/\s+/).map(norm).filter(Boolean).map(w => ({ w }));
      const kw = this.opts.keyword;
      let off = Math.min(this.uttOffset, rec.length);
      if (this.uttHits > 0) { // keyword(s) already handled by partials: skip past the same occurrence
        let k = -1, from = 0;
        for (let h = 0; h < this.uttHits; h++) {
          const f = findSeq(rec.map(r => r.w), kw, from);
          if (f < 0) break;
          k = f; from = f + kw.length;
        }
        if (k >= 0) off = k + kw.length;
      }
      this.uttOffset = off;
      const changed = this._apply(rec, true, now);
      this.uttStart = this.cursor; this.uttOffset = 0; this.uttHits = 0; this.lastLen = 0;
      return changed;
    }

    _apply(rec, isFinal, now) {
      const kw = this.opts.keyword, words = rec.map(r => r.w);
      let off = this.uttOffset, changed = false;
      for (;;) {
        const k = findSeq(words, kw, off);
        if (k < 0) break;
        this._segment(rec.slice(off, k), true, now);
        this.retake(rec[k].s != null ? rec[k].s : now, 'voice');
        off = k + kw.length;
        this.uttOffset = off; this.uttHits++; this.uttStart = this.cursor;
        changed = true;
      }
      return this._segment(rec.slice(off), isFinal, now) || changed;
    }

    _segment(rec, isFinal, now) {
      const before = this.cursor;
      const res = align(this.doc, this.uttStart, rec.map(r => r.w), { maxSkip: this.opts.maxSkip, final: isFinal });
      for (let j = res.pos; j < before; j++) this.times[j] = null; // partial hypothesis was revised
      for (const [i, j] of res.matches) {
        const r = rec[i];
        if (r.s != null) this.times[j] = { s: r.s, e: r.e };
        else if (!this.times[j]) this.times[j] = { s: now, e: now, prov: true };
      }
      this.cursor = res.pos;
      return this.cursor !== before || res.matches.length > 0;
    }

    _discard(from, to, now, kind) {
      const t = this.times.slice(from, to).filter(Boolean);
      if (t.length) this.attempts.push({
        from, to: to - 1, sent: this.doc.words[from].sent,
        start: Math.min(...t.map(x => x.s)), end: now, kind,
      });
      for (let j = from; j < this.times.length; j++) this.times[j] = null;
    }

    // Back to the start of the current sentence, or of the previous one
    // if the current hasn't been started yet.
    retake(now, kind) {
      const W = this.doc.words, S = this.doc.sentences, c = this.cursor;
      if (c === 0) return;
      let target;
      if (c >= W.length) target = S[W[W.length - 1].sent].first;
      else {
        const first = S[W[c].sent].first;
        target = c === first ? S[W[c - 1].sent].first : first;
      }
      this._discard(target, c, now, kind || 'button');
      this.events.push({ type: 'retake', t: now, from: c, to: target, kind: kind || 'button' });
      this.cursor = target; this.uttStart = target;
      if (kind !== 'voice') this.uttOffset = this.lastLen; // ignore what was already heard in this utterance
    }

    jumpTo(idx, now) {
      const c = this.cursor;
      if (idx === c) return;
      if (idx < c) this._discard(idx, c, now, 'tap');
      this.events.push({ type: 'jump', t: now, from: c, to: idx });
      this.cursor = idx; this.uttStart = idx; this.uttOffset = this.lastLen;
    }

    // ---- export ----
    segments() {
      const { words, sentences } = this.doc;
      return sentences.map((s, i) => {
        const text = words.slice(s.first, s.last + 1).map((w, k, a) =>
          w.text + (w.after && k < a.length - 1 ? ' ' + w.after : '')).join(' ');
        const t = this.times.slice(s.first, s.last + 1).filter(Boolean);
        const retakes = this.attempts.filter(a => a.sent === i).length;
        if (!t.length) return { i, text, start: null, end: null, retakes };
        const start = Math.min(...t.map(x => x.s));
        let end = Math.max(...t.map(x => x.e));
        if (t[t.length - 1].prov) end += 0.4;
        return { i, text, start: +start.toFixed(2), end: +end.toFixed(2), retakes };
      });
    }

    cutList(padBefore = 0.25, padAfter = 0.4, mergeGap = 0.8) {
      const segs = this.segments().filter(s => s.start != null).sort((a, b) => a.start - b.start);
      const keep = [];
      for (const s of segs) {
        const a = Math.max(0, s.start - padBefore), b = s.end + padAfter;
        const last = keep[keep.length - 1];
        if (last && a - last.end < mergeGap) last.end = Math.max(last.end, b);
        else keep.push({ start: a, end: b });
      }
      return keep.map(k => ({ start: +k.start.toFixed(2), end: +k.end.toFixed(2) }));
    }

    srt(offset = 0) {
      let n = 0;
      return this.segments().filter(s => s.start != null).map(s =>
        `${++n}\n${srtTime(s.start + offset)} --> ${srtTime(s.end + offset)}\n${s.text}\n`).join('\n');
    }
  }

  function srtTime(t) {
    t = Math.max(0, t);
    const ms = Math.round(t * 1000), h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60,
      s = Math.floor(ms / 1000) % 60, r = ms % 1000;
    const p = (x, l = 2) => String(x).padStart(l, '0');
    return `${p(h)}:${p(m)}:${p(s)},${p(r, 3)}`;
  }

  function grammar(doc, keyword) {
    // Vosk drops words missing from its vocabulary, so offer both spellings (е / ё).
    const set = new Set();
    for (const w of doc.words) if (!w.soft) { set.add(w.vocab); set.add(w.norm); }
    keyword.forEach(k => set.add(k));
    return JSON.stringify([...set, '[unk]']);
  }

  root.Align = { norm, parseScript, align, Tracker, grammar, srtTime, same };
})(typeof globalThis !== 'undefined' ? globalThis : this);
