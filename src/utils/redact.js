'use strict';
// Redaction of sensitive literals (todo-16): real identifiers that leaked into
// FIPA bodies, session files or transcripts. Matching runs on DECODED strings,
// never on raw file text: in JSON a value after a newline is stored as "\n1234",
// and a raw-text word boundary misses it (the 2026-12-30 PHI scrub found 37 such
// hits only on a second pass). Values are never logged or returned.

const fs = require('fs');

const REPLACEMENT = '[REDACTED]';

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * One regex per value. An alphanumeric edge must not touch another alphanumeric,
 * so 1234567 is not found inside 91234567 or a hash, but is found in "Fall 1234567,".
 * @param {string[]} values
 */
function buildMatchers(values) {
  const list = [...new Set((values || []).map((v) => String(v).trim()).filter(Boolean))];
  if (!list.length) throw new Error('no values to redact');
  for (const v of list) if (v.length < 4) throw new Error('value shorter than 4 characters refused');
  return list.map((v) => new RegExp(
    (/^[0-9A-Za-z]/.test(v) ? '(?<![0-9A-Za-z])' : '') + escape(v) + (/[0-9A-Za-z]$/.test(v) ? '(?![0-9A-Za-z])' : ''),
    'g'
  ));
}

function redactString(s, matchers, replacement = REPLACEMENT) {
  let n = 0;
  let out = s;
  for (const re of matchers) {
    out = out.replace(re, () => { n++; return replacement; });
  }
  return { out, n };
}

/**
 * Replace matches in every string reachable from obj (own enumerable keys),
 * in place unless dry. Returns the number of matches.
 */
function redactDeep(obj, matchers, { dry = false, replacement = REPLACEMENT, seen = new Set() } = {}) {
  if (!obj || typeof obj !== 'object' || seen.has(obj)) return 0;
  seen.add(obj);
  let n = 0;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (typeof v === 'string') {
      const r = redactString(v, matchers, replacement);
      if (r.n) { n += r.n; if (!dry) obj[k] = r.out; }
    } else if (typeof v === 'number' && matchers.some((re) => { re.lastIndex = 0; return re.test(String(v)); })) {
      // A bare number equal to a value (e.g. "fallnr": 1234567) becomes the marker string.
      const r = redactString(String(v), matchers, replacement);
      n += r.n; if (!dry) obj[k] = r.out;
    } else if (v && typeof v === 'object') {
      n += redactDeep(v, matchers, { dry, replacement, seen });
    }
  }
  return n;
}

/** Plain-text count of any value, for lines that are not JSON. */
function rawCount(text, matchers) {
  let n = 0;
  for (const re of matchers) n += (text.match(re) || []).length;
  return n;
}

/**
 * Redact one file. .json is parsed whole and rewritten with its indentation;
 * .jsonl line by line, only changed lines re-serialized; anything else as text.
 * The new content replaces the file atomically (same mode), so a process that
 * appends by path keeps appending to the redacted file.
 * @returns {{matches:number, written:boolean, error?:string}}
 */
function redactFile(file, matchers, { dry = false, replacement = REPLACEMENT } = {}) {
  const text = fs.readFileSync(file, 'utf8');
  let out = text;
  let matches = 0;
  if (file.endsWith('.json')) {
    let data;
    try { data = JSON.parse(text); } catch { return { matches: rawCount(text, matchers), written: false, error: 'not JSON' }; }
    matches = redactDeep(data, matchers, { dry, replacement });
    if (matches && !dry) {
      const m = text.match(/^[{[]\r?\n([ \t]+)/);
      const indent = m ? m[1] : 0;
      out = JSON.stringify(data, null, indent) + (text.endsWith('\n') ? '\n' : '');
    }
  } else if (file.endsWith('.jsonl')) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      let rec;
      try { rec = JSON.parse(lines[i]); } catch {
        const r = redactString(lines[i], matchers, replacement);
        if (r.n) { matches += r.n; lines[i] = r.out; }
        continue;
      }
      const n = redactDeep(rec, matchers, { dry, replacement });
      if (n) { matches += n; lines[i] = JSON.stringify(rec); }
    }
    out = lines.join('\n');
  } else {
    const r = redactString(text, matchers, replacement);
    matches = r.n; out = r.out;
  }
  if (!matches || dry) return { matches, written: false };
  const st = fs.statSync(file);
  const tmp = `${file}.redact-${process.pid}`;
  fs.writeFileSync(tmp, out, { mode: st.mode & 0o777 });
  fs.renameSync(tmp, file);
  return { matches, written: true };
}

/** Read values from a file: one per line, blank lines and #-comments skipped. */
function readValues(file) {
  return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

module.exports = { REPLACEMENT, buildMatchers, redactString, redactDeep, redactFile, rawCount, readValues };
