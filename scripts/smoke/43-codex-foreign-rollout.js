#!/usr/bin/env node
// Regression: a codex pane saves only a thread that is its own (2026-12-18).
//
// blcad's ASSEM pane resumed azra-agent's thread while azra-agent held its
// writer lock; codex forked it, and the fork (newest rollout the pane held)
// was saved as ASSEM's session. The capture now skips a rollout started in
// another cwd, or held by a codex outside the pane, and every id change is
// logged. Also: :wqa / :xa / :wa save, and an unknown command says so.
//
// Real child processes (for /proc fds), fake rollout files.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-codex-roll-'));
process.env.BUKOWSKI_SESSION_ID_LOG = path.join(TMP, 'session-ids.log');
const { Agent } = require(path.join(ROOT, 'src', 'core', 'Agent'));
const { CommandExecutor } = require(path.join(ROOT, 'src', 'core', 'CommandExecutor'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

const HERE = path.join(TMP, 'proj');
const ELSE = path.join(TMP, 'other');
fs.mkdirSync(HERE); fs.mkdirSync(ELSE);
const uuid = (n) => `01a10000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const rollout = (n, hour, cwd, source = 'user') => {
  const f = path.join(TMP, `rollout-2026-12-18T${hour}-00-00-${uuid(n)}.jsonl`);
  fs.writeFileSync(f, JSON.stringify({ type: 'session_meta', payload: { id: uuid(n), cwd, thread_source: source } }) + '\n');
  return f;
};
const OWN = rollout(1, '10', HERE);
const FORK = rollout(2, '11', ELSE);          // fork of a thread from elsewhere
const REVIEW = rollout(3, '12', HERE, 'guardian_review');
const STOLEN = rollout(4, '13', HERE);        // another instance writes it

// A shell renamed "codex" so /proc/<pid>/comm looks like one.
const CODEX = path.join(TMP, 'codex');
fs.symlinkSync('/bin/sh', CODEX);
const hold = (cwd, files) => {
  const redir = files.map((f, i) => `${i + 3}<'${f}'`).join(' ');
  return spawn(CODEX, ['-c', `exec ${redir}; while :; do sleep 1; done`], { cwd, stdio: 'ignore' });
};
const waitFds = (p, n) => new Promise((resolve) => {
  const t = setInterval(() => {
    let k = 0;
    try { k = fs.readdirSync(`/proc/${p.pid}/fd`).filter((fd) => /rollout-/.test(fs.readlinkSync(`/proc/${p.pid}/fd/${fd}`))).length; } catch {}
    if (k >= n) { clearInterval(t); resolve(); }
  }, 20);
});
const agentOn = (p, sid) => {
  const a = new Agent({ id: 'codex-1', name: 'codex', type: 'codex', command: 'codex', agentSessionId: sid, sessionIdSource: sid ? 'resumed' : null });
  a.pty = { pid: p.pid };
  return a;
};

(async () => {
  const procs = [];
  try {
    // ── 1. Fork from another cwd and guardian review are skipped ───────────
    const pane = hold(HERE, [OWN, FORK, REVIEW]);
    procs.push(pane);
    await waitFds(pane, 3);
    ok(agentOn(pane).resolveCodexSessionId() === uuid(1), 'fork from another cwd and review thread are skipped');
    pane.kill();   // it holds OWN: left running, it would make OWN foreign below

    // ── 2. A newer same-cwd thread wins while only this pane holds it ──────
    const pane2 = hold(HERE, [OWN, STOLEN]);
    procs.push(pane2);
    await waitFds(pane2, 2);
    ok(agentOn(pane2).resolveCodexSessionId() === uuid(4), 'newest own thread wins (/new inside codex)');

    // ── 3. …but not once another codex holds it ────────────────────────────
    const thief = hold(HERE, [STOLEN]);
    procs.push(thief);
    await waitFds(thief, 1);
    ok(agentOn(pane2).resolveCodexSessionId() === uuid(1), 'a thread another codex holds is not ours');

    // ── 4. Only foreign threads → no live id, saved id untouched ───────────
    const pane3 = hold(HERE, [FORK, STOLEN]);
    procs.push(pane3);
    await waitFds(pane3, 2);
    const a = agentOn(pane3, uuid(9));
    ok(a.resolveCodexSessionId() === null, 'nothing provably ours → null');
    ok(a.agentSessionId === uuid(9), 'saved id kept');

    // ── 5. Every id change is logged, a no-op is not ───────────────────────
    const log = process.env.BUKOWSKI_SESSION_ID_LOG;
    const before = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;
    a.setSessionId(uuid(1), 'fd');
    a.setSessionId(uuid(1), 'fd');
    const lines = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    ok(lines.length === before + 1, 'one line per change');
    ok(lines.at(-1).includes(`agent=codex-1`) && lines.at(-1).includes(`${uuid(9)}(resumed) -> ${uuid(1)}(fd)`) &&
      lines.at(-1).includes(`pty=${pane3.pid}`), 'line names agent, old -> new, sources, pty');
  } finally {
    procs.forEach((p) => p.kill());
  }

  // ── 6. :wqa / :xa / :wa save; unknown commands are reported ─────────────
  const calls = [];
  const msgs = [];
  const ex = new CommandExecutor({ onShowStatusMessage: (m) => msgs.push(m) });
  ex._save = (args, andQuit) => calls.push(andQuit);
  for (const c of ['wqa', 'xa', 'wqall', 'xall']) ex.execute(c);
  for (const c of ['wa', 'wall']) ex.execute(c);
  ok(calls.join() === 'true,true,true,true,false,false', ':wqa/:xa save and quit, :wa saves');
  ex.execute('wqz');
  ok(msgs.at(-1) === 'E492: Not an editor command: wqz', 'unknown command is reported');

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
