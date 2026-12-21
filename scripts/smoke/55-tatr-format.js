#!/usr/bin/env node
// Regression: the tatr mirror wrote YAML frontmatter into id-named dirs under
// entries/, which the real tatr tool (github.com/tsoding/tatr) does not read —
// `tatr ls` found no tasks. It now writes tatr's own format into HUID dirs
// under tasks/. If a tatr binary is around (TATR_BIN, PATH, ~/install/tatr),
// it is run against the store.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { TatrStore, _internals } = require('../../src/dashboard/TatrStore');
const { serializeTask, parseTask, mintHuid } = _internals;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bukowski-tatrfmt-'));
process.on('exit', () => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} });
process.env.BUKOWSKI_HOST = 'hub';

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

// ── format ──────────────────────────────────────────────────────────────────
const e = {
  id: 'bug-49', status: 'in_progress', oneliner: 'curator orphaned', owner: 'claude-bukowski-1',
  priority: 20, repo: 'bukowski', refs: ['c907b0c', 'src/x.js'], links: [{ rel: 'blocked-on', target: 'todo-2' }],
  causal_parent: 'bug-40', tags: ['dashboard'], body: 'line one\n\nline two', ts: 1797000000000, rev: 7, archived: false,
};
const text = serializeTask(e, 'bugs');
ok(text.startsWith('# curator orphaned\n\n- STATUS: OPEN\n- PRIORITY: 20\n- TAGS: bugs, dashboard\n'), 'title, then STATUS/PRIORITY/TAGS');
ok(/^- DID: bug-49$/m.test(text) && /^- STATE: in_progress$/m.test(text), 'our id and state ride as extra properties');
const back = parseTask(text);
ok(back.category === 'bugs' && back.entry.id === 'bug-49' && back.entry.status === 'in_progress', 'round-trip: id, category, state');
ok(back.entry.tags.join() === 'dashboard' && back.entry.refs.join() === 'c907b0c,src/x.js'
  && back.entry.links[0].target === 'todo-2' && back.entry.body === 'line one\n\nline two', 'round-trip: tags, refs, links, body');

// tatr closes it: STATUS wins over a stale STATE.
ok(parseTask(text.replace('- STATUS: OPEN', '- STATUS: CLOSED')).entry.status === 'closed', 'tatr close on in_progress → closed');
ok(parseTask(serializeTask({ ...e, status: 'wontfix' }, 'bugs').replace('- STATUS: CLOSED', '- STATUS: OPEN')).entry.status === 'open',
  'tatr reopen on wontfix → open');

// Old YAML mirror files still load.
const yaml = '---\nid: tip-3\ncategory: tips\nstatus: closed\npriority: 5\ntags: a, b\nts: 1\n---\n\n# old tip\n\nbody\n';
const y = parseTask(yaml);
ok(y.category === 'tips' && y.entry.id === 'tip-3' && y.entry.status === 'closed' && y.entry.oneliner === 'old tip' && y.entry.body === 'body',
  'legacy YAML entry parses');

ok(mintHuid(Date.UTC(2026, 11, 21, 12, 0, 5), 'hub', new Set()) === '20261221-120005-hub', 'HUID = UTC time + host');
ok(mintHuid(Date.UTC(2026, 11, 21, 12, 0, 5), 'hub', new Set(['20261221-120005-hub'])) === '20261221-120005-hub-2', 'HUID collision → numbered');

// ── store ───────────────────────────────────────────────────────────────────
const store = new TatrStore({ root: ROOT });
const pid = store.createProject('user', { name: 'Fmt', goal: 'g', repos: [{ repo: 'bukowski', root: '/x/bukowski' }] }, { ts: 1 }).projectId;
const r1 = store.setEntry('user', { projectId: pid, repo: 'bukowski', category: 'bugs', oneliner: 'first', refs: ['abc1234'] }, { ts: 2 });
store.setEntry('user', { projectId: pid, repo: 'bukowski', category: 'todos', oneliner: 'second', refs: ['abc1234'] }, { ts: 3 });
const tdir = path.join(ROOT, pid, 'tasks');
const dirs = fs.readdirSync(tdir);
ok(dirs.length === 2 && dirs.every((d) => /^[0-9]{8}-[0-9]{6}-hub(-\d+)?$/.test(d)), 'entries land in HUID dirs under tasks/');
store.closeEntry('user', { projectId: pid, entryId: r1.entryId }, { ts: 4 });
ok(fs.readdirSync(tdir).join() === dirs.join(), 'an edit keeps the entry in its dir');
const again = new TatrStore({ root: ROOT });
ok(again.queryEntries('user', { projectId: pid, status: 'all' }).entries.length === 2, 'store reloads from tasks/');

// Old layout migrates: entries/<id>/ YAML → tasks/<huid>/ tatr.
const P2 = path.join(ROOT, 'old');
fs.mkdirSync(path.join(P2, 'entries', 'tip-3'), { recursive: true });
fs.writeFileSync(path.join(P2, 'meta.md'), '# Old\n\ngoal: g\nrepos: \ncurator: user\nrev: 1\n');
fs.writeFileSync(path.join(P2, 'entries', 'tip-3', 'TASK.md'), yaml);
const mig = new TatrStore({ root: ROOT });
mig.setGoal('user', { projectId: 'old', goal: 'g2' }, { ts: 5 });
const mdirs = fs.readdirSync(path.join(P2, 'tasks'));
ok(!fs.existsSync(path.join(P2, 'entries')) && mdirs.length === 1 && /^[0-9]{8}-/.test(mdirs[0]), 'entries/<id> migrated to tasks/<huid>');
ok(fs.readFileSync(path.join(P2, 'tasks', mdirs[0], 'TASK.md'), 'utf-8').startsWith('# old tip\n'), 'migrated entry rewritten in tatr format');

// ── the real tool ───────────────────────────────────────────────────────────
const bin = [process.env.TATR_BIN, path.join(os.homedir(), 'install', 'tatr', 'build', 'tatr')]
  .find((b) => b && fs.existsSync(b))
  || (() => { try { return execFileSync('sh', ['-c', 'command -v tatr'], { encoding: 'utf-8' }).trim() || null; } catch { return null; } })();
if (!bin) {
  console.log('  skip - no tatr binary (TATR_BIN / PATH / ~/install/tatr)');
} else {
  const run = (...a) => execFileSync(bin, a, { cwd: path.join(ROOT, pid), encoding: 'utf-8' });
  const open = run('ls');
  ok(/OPEN \[PRIORITY:\s+0\] \[todos\] second/.test(open) && !/INVALID/.test(open), 'tatr ls lists the open entry');
  ok(/CLOSED.*\[bugs\] first/.test(run('ls', '-c')), 'tatr ls -c lists the closed one');
  ok(/second/.test(run('ls', ':todos')) && !/first/.test(run('ls', '-c', ':todos')), 'TQL on the category tag');
  run('ls', '-update', 'close', ':todos');
  const st = new TatrStore({ root: ROOT });
  const all = st.queryEntries('user', { projectId: pid, status: 'all' }).entries;
  ok(all.length === 2 && all.every((x) => x.status === 'closed'), 'a tatr bulk close reads back as closed');
  ok(all.every((x) => x.refs.join() === 'abc1234' && x.repo === 'bukowski'), 'tatr keeps our extra properties');
}

console.log(failed ? `\n${failed} failed` : '\nall ok');
process.exit(failed ? 1 : 0);
