#!/usr/bin/env node
// Regression: refresh-fleet finds the live save of an unstamped instance whose
// save holds wrong ids (bug-45).
//
// The hub runs pre-stamp code and autosaved c0de0002 every 30s, but with
// claude-1 on another instance's session. No file agreed with its live id
// except a 13-day-old one, so probe matched that and refresh-fleet skipped
// the hub as "not autosaved". The fallback: the one fresh unstamped save with
// exactly the instance's seats; two such → no guess.
//
// Fake HOME; a real process tree (instance → "claude" child) for /proc.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..', '..');
const HELPER = path.join(ROOT, 'scripts', 'ops', 'fleet-session.js');

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-probe-'));
const SESS = path.join(HOME, '.config', 'bukowski', 'sessions');
const REG = path.join(HOME, '.claude', 'sessions');
fs.mkdirSync(SESS, { recursive: true });
fs.mkdirSync(REG, { recursive: true });
const CLAUDE = path.join(HOME, 'claude');
fs.symlinkSync('/bin/sh', CLAUDE);

const LIVE_SID = '11111111-0000-4000-8000-000000000001';
const WRONG_SID = '22222222-0000-4000-8000-000000000002';
const save = (id, sid, ageSec, writer) => {
  const f = path.join(SESS, `${id}.json`);
  fs.writeFileSync(f, JSON.stringify({ id, name: 'Main', agents: [{ id: 'claude-1', type: 'claude', agentSessionId: sid }], ...(writer ? { writer } : {}) }));
  const t = (Date.now() / 1000) - ageSec;
  fs.utimesSync(f, t, t);
};
const startOf = (pid) => {
  const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return st.slice(st.lastIndexOf(')') + 2).split(' ')[19];
};
const probe = (pid) => JSON.parse(execFileSync('node', [HELPER, 'probe', String(pid)], { env: { ...process.env, HOME } }));

(async () => {
  // instance (sh) → child "claude" with the pane's agent id
  const inst = spawn('/bin/sh', ['-c', `BUKOWSKI_AGENT_ID=claude-1 '${CLAUDE}' -c 'sleep 30' & wait`], { stdio: 'ignore' });
  let kid = null;
  for (let i = 0; i < 100 && !kid; i++) {
    await new Promise((r) => setTimeout(r, 20));
    try { kid = Number(fs.readFileSync(`/proc/${inst.pid}/task/${inst.pid}/children`, 'utf8').trim().split(/\s+/)[0]) || null; } catch {}
  }
  try {
    fs.writeFileSync(path.join(REG, `${kid}.json`), JSON.stringify({ pid: kid, sessionId: LIVE_SID, procStart: startOf(kid), kind: 'interactive' }));
    save('aaaaaaaa-old', LIVE_SID, 13 * 86400);             // agrees, but 13 days old
    save('bbbbbbbb-live', WRONG_SID, 10);                    // the live save, wrong id
    save('cccccccc-other', WRONG_SID, 5, { pid: 1, procStart: '1' }); // another instance's (stamped)

    let p = probe(inst.pid);
    ok(p.live['claude-1'] === LIVE_SID, 'live id read from the registry');
    ok(p.id === 'bbbbbbbb-live' && /fresh unstamped/.test(p.via), `unstamped live save found (${p.id}, ${p.via})`);

    save('dddddddd-twin', WRONG_SID, 20);                    // a second candidate
    p = probe(inst.pid);
    ok(p.id === 'aaaaaaaa-old', 'two fresh candidates → no guess (old match kept, refresh-fleet skips it)');
  } finally {
    inst.kill();
    try { process.kill(kid); } catch {}
    fs.rmSync(HOME, { recursive: true, force: true });
  }
  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
