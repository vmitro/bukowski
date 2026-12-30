#!/usr/bin/env node
// Redact leaked values (patient ids, secrets) from everything bukowski keeps,
// fleet-wide (todo-16). Dry run unless --apply. Values are never printed.
//
//   fipa-redact.js --values <file> [--apply] [--scan <dir>]... [--no-live] [--no-transcripts]
//
// <file>: one value per line (# comments ok), at least 4 characters. Keep it
// 0600, outside any repo, and shred it afterwards. Never pass values on the
// command line or over FIPA. Files are preselected with grep -F, so a value
// that JSON stores escaped (quotes, backslashes, \u-escaped non-ASCII) is
// missed in files; ids and plain tokens are safe.
//
// Order matters, and this script keeps it:
//  1. Every live instance (~/.bukowski/peers) redacts its in-memory FIPA state
//     and saves at once. Editing a session file under a running instance is
//     undone by its next autosave.
//  2. Files: session files (and their .bak copies), the gateway log, agent
//     transcripts (~/.claude/projects, ~/.codex/sessions), plus any --scan dir.
//     Matching runs on decoded JSON strings; a file is replaced atomically.
//  3. Report what stays: a live agent whose transcript was hit still holds the
//     values in its context until its instance restarts; the gateway holds its
//     log in memory until `systemctl --user restart bukowski-gateway`.

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const { buildMatchers, redactFile, readValues } = require('../../src/utils/redact');

const HOME = os.homedir();
const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const opt = (f) => argv.flatMap((a, i) => (a === f && argv[i + 1] ? [argv[i + 1]] : []));
const valuesFile = opt('--values')[0];
if (!valuesFile) {
  console.error('usage: fipa-redact.js --values <file> [--apply] [--scan <dir>]... [--no-live] [--no-transcripts]');
  process.exit(2);
}
const st = fs.statSync(valuesFile);
if (st.mode & 0o077) console.error(`warning: ${valuesFile} is readable by others (mode ${(st.mode & 0o777).toString(8)}); chmod 600`);
const values = readValues(valuesFile);
const matchers = buildMatchers(values);
const dry = !flag('--apply');
const tilde = (p) => p.replace(HOME, '~');

function rpc(socketPath, method, params, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buf = '';
    const t = setTimeout(() => { sock.destroy(); reject(new Error('timeout')); }, timeoutMs);
    const send = (id, m, p) => sock.write(JSON.stringify({ jsonrpc: '2.0', id, method: m, params: p }) + '\n');
    sock.on('connect', () => send(1, 'initialize', { role: 'redactor' }));
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) send(2, method, params);
        else if (msg.id === 2) {
          clearTimeout(t); sock.end();
          msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
        }
      }
    });
    sock.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function live() {
  const dir = path.join(HOME, '.bukowski', 'peers');
  const out = [];
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!f.endsWith('.json')) continue;
    let p; try { p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (!p.mcpSocket || !alive(p.pid)) continue;
    try {
      const r = await rpc(p.mcpSocket, 'redact', { values, dry });
      out.push({ ...p, result: r });
      const n = r.conversations + r.queued + r.chat;
      console.log(`live ${p.host} (pid ${p.pid}): ${n} match(es) [conversations ${r.conversations}, inbox ${r.queued}, chat ${r.chat}]${r.saved ? ', saved' : ''}`);
    } catch (e) {
      out.push({ ...p, error: e.message });
      console.log(`live ${p.host} (pid ${p.pid}): FAILED ${e.message}${/redact/.test(e.message) ? '' : ' (pre-todo-16 code? restart it, or stop it before the file pass)'}`);
    }
  }
  return out;
}

// Candidate files by a fast literal pass (grep -F), then the exact JSON-aware
// pass on those only. grep reads the values from the file, never from argv.
function candidates(roots) {
  const existing = roots.filter((r) => fs.existsSync(r));
  if (!existing.length) return [];
  try {
    const out = execFileSync('grep', ['-rlIF', '-f', valuesFile, '--exclude-dir=node_modules', '--exclude-dir=.git', ...existing],
      { encoding: 'utf8', maxBuffer: 64 << 20 });
    return out.split('\n').filter(Boolean);
  } catch (e) {
    if (e.status === 1) return [];
    throw e;
  }
}

(async () => {
  console.log(dry ? '== DRY RUN (add --apply to write)' : '== APPLY');
  const instances = flag('--no-live') ? [] : await live();
  if (instances.length) await new Promise((r) => setTimeout(r, 1500)); // let the triggered saves land

  const roots = [
    path.join(HOME, '.config', 'bukowski', 'sessions'),
    path.join(HOME, '.bukowski', 'gateway'),
    ...(flag('--no-transcripts') ? [] : [path.join(HOME, '.claude', 'projects'), path.join(HOME, '.codex', 'sessions')]),
    ...opt('--scan'),
  ];
  const valuesReal = fs.realpathSync(valuesFile);
  const files = candidates(roots).filter((f) => fs.realpathSync(f) !== valuesReal);
  const hit = [];
  for (const f of files) {
    try {
      const r = redactFile(f, matchers, { dry });
      if (!r.matches) continue; // literal hit inside a longer token: not the value
      hit.push(f);
      console.log(`file ${tilde(f)}: ${r.matches}${r.written ? ' redacted' : ''}${r.error ? ` (${r.error})` : ''}`);
    } catch (e) {
      console.log(`file ${tilde(f)}: FAILED ${e.message}`);
    }
  }

  // What still holds the values in memory.
  const liveSessions = new Map(); // agent CLI session id -> "<host>/<agent>"
  for (const p of instances) {
    let s; try { s = JSON.parse(fs.readFileSync(path.join(HOME, '.config', 'bukowski', 'sessions', `${p.sessionId}.json`), 'utf8')); } catch { continue; }
    for (const a of s.agents || []) if (a.agentSessionId) liveSessions.set(a.agentSessionId, `${p.host}/${a.id}`);
  }
  const contexts = [...new Set(hit.flatMap((f) => [...liveSessions].filter(([sid]) => f.includes(sid)).map(([, who]) => who)))];
  console.log(`\n${hit.length} file(s) ${dry ? 'would change' : 'changed'}.`);
  if (contexts.length) console.log(`Live agent contexts still holding values (restart their instance): ${contexts.join(', ')}`);
  if (hit.some((f) => f.includes(`${path.sep}gateway${path.sep}`))) console.log('Gateway log hit: systemctl --user restart bukowski-gateway; the phone app may cache the message too.');
  const failedLive = instances.filter((p) => p.error).map((p) => p.host);
  if (failedLive.length && !dry) console.log(`WARNING: not redacted in memory: ${failedLive.join(', ')}. Their next autosave restores the values in their session files: stop them and rerun, or restart them on current code first.`);
  if (!dry) console.log(`Now: shred -u ${valuesFile}`);
})().catch((e) => { console.error(e.message); process.exit(1); });
