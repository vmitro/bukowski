#!/usr/bin/env node
// Which session file a running bukowski instance writes, and which CLI session
// each of its agents really runs. Helper for refresh-fleet.sh.
//
//   fleet-session.js probe <instance-pid>
//     → JSON { file, id, name, ageSec, via, live: { <agentId>: <sessionId> } }
//   fleet-session.js patch <session-file> '<live JSON>' [--dry]
//     → rewrites agents[].agentSessionId to the live ids, prints each change
//
// The file: one whose `writer` stamp names this pid and its start time (code
// from 2026-12-17 on). Older instances do not stamp, so the file is the one
// whose agents agree most with the live processes (agent id AND session id),
// newest on a tie.
//
// The live ids: each pane process carries BUKOWSKI_AGENT_ID. Claude names its
// session in ~/.claude/sessions/<pid>.json, codex holds its rollout open; a
// `--resume`/`--session-id`/`resume` uuid on the command line is the fallback.
// Pre-bug-45 instances save whatever they scraped or guessed, so a restore from
// their file can resume another pane's conversation: `patch` corrects it after
// the instance has exited and before it is started again. Only ids the process
// itself vouches for (registry, open rollout) are patched in: a cmdline id is
// what the pane was started with, and in managed's codex-1 it was another
// instance's conversation (2026-12-17).
//
// `suspect` lists saved ids no live process vouches for whose transcript is not
// from this instance's cwd (or is missing): restoring them resumes someone
// else's conversation. refresh-fleet.sh will not restart such an instance
// unless told to.

const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.join(__dirname, '..', '..');
const { procStartTime } = require(path.join(REPO, 'src', 'utils', 'agentSessions'));
const { Agent } = require(path.join(REPO, 'src', 'core', 'Agent'));

const SESSION_DIR = path.join(os.homedir(), '.config', 'bukowski', 'sessions');
// Autosave runs every 30s; refresh-fleet calls anything older not live.
const FRESH_MS = 300 * 1000;
const UUID =/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const children = (pid) => {
  let out = '';
  for (const tid of (() => { try { return fs.readdirSync(`/proc/${pid}/task`); } catch { return []; } })()) {
    out += ' ' + (read(`/proc/${pid}/task/${tid}/children`) || '');
  }
  return out.split(/\s+/).filter(Boolean).map(Number);
};

function liveAgents(instancePid) {
  const live = {};
  for (const pid of children(instancePid)) {
    const env = (read(`/proc/${pid}/environ`) || '').split('\0');
    const agentId = env.find((e) => e.startsWith('BUKOWSKI_AGENT_ID='))?.slice(18);
    if (!agentId) continue;
    const argv = (read(`/proc/${pid}/cmdline`) || '').split('\0');
    // Executable or script name only: prompts and flags may mention either CLI.
    const exe = argv.slice(0, 2).map((a) => path.basename(a)).join(' ');
    const type = /codex/.test(exe) ? 'codex' : /claude/.test(exe) ? 'claude' : null;
    let sid = null;
    if (type) {
      const probe = Object.create(Agent.prototype);
      Object.assign(probe, { type, pty: { pid } });
      sid = probe.resolveLiveSessionId();
    }
    if (sid) live[agentId] = sid;
  }
  return live;
}

// Is <sid>'s transcript from <cwd>? true / false / null (no transcript found).
function transcriptCwdMatches(type, cwd, sid) {
  if (type === 'claude') {
    const base = path.join(os.homedir(), '.claude', 'projects');
    const dirs = new Set([cwd.replace(/\//g, '-'), cwd.replace(/[^a-zA-Z0-9]/g, '-')]);
    for (const d of dirs) if (fs.existsSync(path.join(base, d, `${sid}.jsonl`))) return true;
    try {
      for (const d of fs.readdirSync(base)) if (fs.existsSync(path.join(base, d, `${sid}.jsonl`))) return false;
    } catch {}
    return null;
  }
  if (type === 'codex') {
    const root = path.join(os.homedir(), '.codex', 'sessions');
    const walk = (dir, depth) => {
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
      for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.isDirectory() && depth < 3) { const r = walk(p, depth + 1); if (r) return r; }
        else if (e.isFile() && e.name.endsWith(`-${sid}.jsonl`)) return p;
      }
      return null;
    };
    const file = walk(root, 0);
    if (!file) return null;
    const head = (() => { try {
      const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(8192);
      const n = fs.readSync(fd, b, 0, 8192, 0); fs.closeSync(fd); return b.toString('utf8', 0, n);
    } catch { return ''; } })();
    const m = head.match(/"cwd":"([^"]*)"/);
    return m ? m[1] === cwd : null;
  }
  return null;
}

function probe(instancePid) {
  const live = liveAgents(instancePid);
  const start = procStartTime(instancePid);
  let best = null;
  for (const f of fs.readdirSync(SESSION_DIR)) {
    if (!f.endsWith('.json')) continue;
    const file = path.join(SESSION_DIR, f);
    let d;
    try { d = JSON.parse(read(file)); } catch { continue; }
    if (!d || !Array.isArray(d.agents)) continue;
    const m = fs.statSync(file).mtimeMs;
    const stamped = d.writer && d.writer.pid === instancePid && String(d.writer.procStart) === start;
    const hits = d.agents.filter((a) => live[a.id] && live[a.id] === a.agentSessionId).length;
    const score = stamped ? Infinity : hits;
    if (!score) continue;
    if (!best || score > best.score || (score === best.score && m > best.m)) {
      best = { file, id: d.id, name: d.name, score, m, via: stamped ? 'writer' : `${hits} agent ids` };
    }
  }
  // An unstamped instance whose save holds wrong ids matches nothing, or an
  // old file by chance (bug-45: the hub wrote c0de0002 every 30s, claude-1 on
  // a blcad session, and probe picked a 13-day-old file). Its live file is then
  // the one fresh unstamped save with exactly its seats; two such → no guess.
  if (!best || (best.via !== 'writer' && Date.now() - best.m > FRESH_MS)) {
    const seats = Object.keys(live).sort().join(',');
    const fresh = [];
    for (const f of fs.readdirSync(SESSION_DIR)) {
      if (!f.endsWith('.json')) continue;
      const file = path.join(SESSION_DIR, f);
      let d;
      try { d = JSON.parse(read(file)); } catch { continue; }
      if (!d || !Array.isArray(d.agents) || d.writer) continue;
      const m = fs.statSync(file).mtimeMs;
      if (Date.now() - m > FRESH_MS) continue;
      const ids = d.agents.filter((a) => ['claude', 'codex', 'gemini'].includes(a.type)).map((a) => a.id).sort().join(',');
      if (seats && ids === seats) fresh.push({ file, id: d.id, name: d.name, m, via: 'only fresh unstamped save with these seats' });
    }
    if (fresh.length === 1) best = fresh[0];
  }
  const out = { live, suspect: [] };
  if (best) {
    Object.assign(out, { file: best.file, id: best.id, name: best.name, via: best.via,
      ageSec: Math.round((Date.now() - best.m) / 1000) });
    const cwd = fs.readlinkSync(`/proc/${instancePid}/cwd`);
    for (const a of JSON.parse(read(best.file)).agents || []) {
      if (live[a.id] || !a.agentSessionId || !['claude', 'codex'].includes(a.type)) continue;
      const ok = transcriptCwdMatches(a.type, cwd, a.agentSessionId);
      if (ok !== true) out.suspect.push(`${a.id}=${a.agentSessionId.slice(0, 8)} (${ok === false ? 'transcript from another cwd' : 'no transcript'})`);
    }
  }
  return out;
}

function patch(file, live, dry) {
  const d = JSON.parse(read(file));
  let changed = 0;
  for (const a of d.agents || []) {
    const sid = live[a.id];
    if (!sid || sid === a.agentSessionId) continue;
    console.log(`  ${dry ? 'will fix' : 'fixed'}: ${a.id} ${a.agentSessionId || '-'} -> ${sid}`);
    a.agentSessionId = sid;
    a.sessionIdSource = a.type === 'codex' ? 'fd' : 'registry';
    changed++;
  }
  if (!changed || dry) return;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
  fs.renameSync(tmp, file);
}

const [cmd, a1, a2, a3] = process.argv.slice(2);
if (cmd === 'probe' && a1) console.log(JSON.stringify(probe(Number(a1))));
else if (cmd === 'patch' && a1 && a2) patch(a1, JSON.parse(a2), a3 === '--dry');
else { console.error('usage: fleet-session.js probe <pid> | patch <file> <live-json>'); process.exit(2); }
