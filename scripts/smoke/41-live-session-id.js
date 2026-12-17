#!/usr/bin/env node
// Regression: a pane's saved session id is the one its process runs (bug-45).
//
// The hub's claude-1 saved blcad CORE's session (c0de0001) because the pane
// displayed CORE's cmdline and the scraper took any `--resume <uuid>` on screen
// as the pane's own. blcad's CORE saved the my-title REPL's session because
// spawn() dropped the 'resumed' trust and mtime guessing picked the newest
// transcript in the shared cwd. Claude's ~/.claude/sessions/<pid>.json names
// the live session; it now outranks scrape and guess.
//
// Fake HOME, real child processes for /proc starttime checks.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-live-sid-'));
process.env.HOME = HOME;
const ROOT = path.join(__dirname, '..', '..');
const { readClaudeLiveSession, liveClaudeSessions } = require(path.join(ROOT, 'src', 'utils', 'agentSessions'));
const { Agent } = require(path.join(ROOT, 'src', 'core', 'Agent'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

const SID_OWN = 'c0de0005-0000-4000-8000-000000000001';
const SID_SIB = 'c0de0001-0000-4000-8000-000000000002';
const regDir = path.join(HOME, '.claude', 'sessions');
fs.mkdirSync(regDir, { recursive: true });
const startOf = (pid) => {
  const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return st.slice(st.lastIndexOf(')') + 2).split(' ')[19];
};
const register = (pid, sessionId, procStart = startOf(pid)) =>
  fs.writeFileSync(path.join(regDir, `${pid}.json`), JSON.stringify({ pid, sessionId, procStart, kind: 'interactive' }));

function fakeAgent(pid) {
  const a = Object.create(Agent.prototype);
  Object.assign(a, { id: 'claude-1', type: 'claude', pty: { pid }, agentSessionId: null,
    sessionIdSource: null, sessionIdCaptured: false, _sessionIdScanBuffer: '', _liveSessionId: null });
  return a;
}

(async () => {
  const kids = [spawn('sleep', ['30']), spawn('sleep', ['30'])];
  const [me, other] = kids.map((k) => k.pid);
  try {
    // ── 1. The registry is read only for a live, matching process ───────────
    register(me, SID_OWN);
    ok(readClaudeLiveSession(me) === SID_OWN, 'registry names the live process session');
    register(other, SID_SIB, '1');
    ok(readClaudeLiveSession(other) === null, 'a reused pid (procStart mismatch) is ignored');
    register(other, SID_SIB);
    register(999999999, SID_SIB, '1');
    const live = liveClaudeSessions();
    ok(live.size === 2 && live.get(other) === SID_SIB, 'liveClaudeSessions lists live processes only');

    // ── 2. An agent resolves its own pane process ───────────────────────────
    const a = fakeAgent(me);
    ok(a.resolveLiveSessionId() === SID_OWN, 'agent resolves the session of its pty process');

    // ── 3. Scraped `--resume <uuid>` of a sibling is rejected (hub case) ────
    a.setSessionId(SID_OWN, 'registry');
    a._scanForSessionId(`child 2218722: claude --resume ${SID_SIB}\r\n`);
    ok(a.agentSessionId === SID_OWN && a.sessionIdSource === 'registry',
      'a sibling id shown on screen does not replace the live one');
    a._scanForSessionId(`Resume this session with:\r\nclaude --resume ${SID_OWN}\r\n`);
    ok(a.agentSessionId === SID_OWN, 'its own exit line is consistent');

    // ── 4. Without a registry entry the scrape still works (older claude) ───
    const b = fakeAgent(4194303);
    b._scanForSessionId(`claude --resume ${SID_SIB}\r\n`);
    ok(b.agentSessionId === SID_SIB && b.sessionIdSource === 'scraped', 'no registry → scrape is accepted');

    // ── 5. spawn() keeps a resumed id trusted (blcad CORE case) ─────────────
    const c = new Agent({ id: 'claude-9', type: 'claude', command: 'sleep', args: ['30'] });
    c.setSessionId(SID_OWN, 'resumed');
    c.spawn(80, 24);
    ok(c.sessionIdCaptured === true, 'a resumed id survives spawn as authoritative');
    c.kill();
    const d = new Agent({ id: 'claude-8', type: 'claude', command: 'sleep', args: ['30'],
      agentSessionId: SID_SIB, sessionIdSource: 'guessed' });
    d.spawn(80, 24);
    ok(d.sessionIdCaptured === false, 'a guessed id is still re-derived after spawn');
    d.kill();
  } finally {
    kids.forEach((k) => k.kill());
    fs.rmSync(HOME, { recursive: true, force: true });
  }
  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
