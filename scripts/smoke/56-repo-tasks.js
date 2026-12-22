#!/usr/bin/env node
// ADR 0005: a repo with a tatr ./tasks dir carries its own dashboard entries.
// The bridge writes them there in tatr format and reads edits made with tatr
// or an editor back into the board. Repos without tasks/ (or with a tasks/
// that is not tatr's) are not touched.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { BridgedTatrStore } = require('../../src/dashboard/TatrStore');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bukowski-repotasks-'));
process.on('exit', () => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} });
process.env.BUKOWSKI_HOST = 'hub';
delete process.env.BUKOWSKI_REPO_TASKS;

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

const repoA = path.join(ROOT, 'repo-a');   // opted in
const repoB = path.join(ROOT, 'repo-b');   // no tasks/
const repoC = path.join(ROOT, 'repo-c');   // tasks/ is a code dir
fs.mkdirSync(path.join(repoA, 'tasks'), { recursive: true });
fs.writeFileSync(path.join(repoA, 'tasks', 'README.md'), 'tatr tasks\n');
fs.mkdirSync(repoB, { recursive: true });
fs.mkdirSync(path.join(repoC, 'tasks'), { recursive: true });
fs.writeFileSync(path.join(repoC, 'tasks', 'celery.py'), '');
// A human's own task in repo-a: no PROJECT/DID.
fs.mkdirSync(path.join(repoA, 'tasks', '20261201-000000'));
fs.writeFileSync(path.join(repoA, 'tasks', '20261201-000000', 'TASK.md'), '# human task\n\n- STATUS: OPEN\n');

const open = () => new BridgedTatrStore({ root: path.join(ROOT, 'dash'), mirrorRoot: path.join(ROOT, 'mirror') });
let store = open();
const pid = store.createProject('user', { name: 'Repo', goal: 'g', repos: [
  { repo: 'a', root: repoA }, { repo: 'b', root: repoB }, { repo: 'c', root: repoC }] }, { ts: 1 }).projectId;
const bug = store.setEntry('user', { projectId: pid, repo: 'a', category: 'bugs', oneliner: 'in a', refs: ['abc1234'] }, { ts: Date.UTC(2026, 11, 21, 10) }).entryId;
const todo = store.setEntry('user', { projectId: pid, repo: 'a', category: 'todos', oneliner: 'todo in a', refs: ['abc1234'] }, { ts: Date.UTC(2026, 11, 21, 11) }).entryId;
store.setEntry('user', { projectId: pid, repo: 'b', category: 'bugs', oneliner: 'in b', refs: ['abc1234'] }, { ts: 3 });
store.setEntry('user', { projectId: pid, repo: 'c', category: 'bugs', oneliner: 'in c', refs: ['abc1234'] }, { ts: 4 });

const tasksA = path.join(repoA, 'tasks');
const ours = () => fs.readdirSync(tasksA).filter((d) => d.endsWith('-hub') || /-hub-\d+$/.test(d)).sort();
const read = (d) => fs.readFileSync(path.join(tasksA, d, 'TASK.md'), 'utf-8');
const byDid = (did) => ours().find((d) => new RegExp(`^- DID: ${did}$`, 'm').test(read(d)));

ok(ours().length === 2, 'repo-a entries land in repo-a/tasks');
ok(/^- PROJECT: /m.test(read(byDid(bug))) && read(byDid(bug)).startsWith('# in a\n'), 'tatr format with PROJECT + DID');
ok(!fs.existsSync(path.join(repoB, 'tasks')), 'repo without tasks/ is not opted in');
ok(fs.readdirSync(path.join(repoC, 'tasks')).join() === 'celery.py', 'a non-tatr tasks/ dir is left alone');
ok(fs.existsSync(path.join(tasksA, '20261201-000000', 'TASK.md')), "the human's task is kept");

// An edit on the board: same dir, one file changes, the other is untouched.
const todoDir = byDid(todo);
const mtime = fs.statSync(path.join(tasksA, todoDir, 'TASK.md')).mtimeMs;
store.setEntry('user', { projectId: pid, entryId: bug, repo: 'a', category: 'bugs', oneliner: 'in a, renamed', refs: ['abc1234'] }, { ts: Date.UTC(2026, 11, 21, 12) });
ok(read(byDid(bug)).startsWith('# in a, renamed\n') && ours().length === 2, 'board edit rewrites in place');
ok(fs.statSync(path.join(tasksA, todoDir, 'TASK.md')).mtimeMs === mtime, 'unchanged entries are not rewritten');

// External edit (editor): retitle + priority. Read back on the next op.
const bdir = byDid(bug);
fs.writeFileSync(path.join(tasksA, bdir, 'TASK.md'),
  read(bdir).replace('# in a, renamed', '# edited in vim').replace('- PRIORITY: 0', '- PRIORITY: 7'));
store = open();
let e = store.queryEntries('user', { projectId: pid, status: 'all' }).entries.find((x) => x.id === bug);
ok(e.oneliner === 'edited in vim' && e.priority === 7, 'external edit adopted into the board');
const legacy = fs.readFileSync(path.join(ROOT, 'dash', pid, 'bugs.md'), 'utf-8');
ok(/edited in vim/.test(legacy), 'adopted edit reaches the shared legacy store');
const audit = fs.readdirSync(path.join(ROOT, 'dash', pid, '_audit'))
  .map((f) => fs.readFileSync(path.join(ROOT, 'dash', pid, '_audit', f), 'utf-8')).join('');
ok(/"op":"tatr-edit".*"after":"oneliner,priority"/.test(audit), 'audit records tatr-edit');

// Stale file (lower REV, e.g. an old checkout): ours wins.
const stale = read(bdir).replace('# edited in vim', '# old title').replace(/^- REV: \d+$/m, '- REV: 1');
fs.writeFileSync(path.join(tasksA, bdir, 'TASK.md'), stale);
store = open();
e = store.queryEntries('user', { projectId: pid, status: 'all' }).entries.find((x) => x.id === bug);
ok(e.oneliner === 'edited in vim', 'stale copy is not adopted');

// Loads without external edits change nothing.
const revNow = store.projects.get(pid).rev;
store = open(); store.queryEntries('user', { projectId: pid }); store = open();
ok(store.projects.get(pid).rev === revNow, 'reloads do not bump the rev');

// Moving an entry to another repo removes it from repo-a.
store.transferEntry('user', { projectId: pid, entryId: todo, toRepo: 'b' }, { ts: Date.UTC(2026, 11, 21, 13) });
ok(!byDid(todo) && ours().length === 1, 'entry moved out of the repo is pruned there');

// Opt-out env.
process.env.BUKOWSKI_REPO_TASKS = '0';
store.setEntry('user', { projectId: pid, repo: 'a', category: 'bugs', oneliner: 'env off', refs: ['abc1234'] }, { ts: 7 });
ok(ours().length === 1, 'BUKOWSKI_REPO_TASKS=0 writes nothing');
delete process.env.BUKOWSKI_REPO_TASKS;

// The real tool: close in the repo, read back as closed.
const bin = [process.env.TATR_BIN, path.join(os.homedir(), 'install', 'tatr', 'build', 'tatr')]
  .find((b) => b && fs.existsSync(b))
  || (() => { try { return execFileSync('sh', ['-c', 'command -v tatr'], { encoding: 'utf-8' }).trim() || null; } catch { return null; } })();
if (!bin) {
  console.log('  skip - no tatr binary (TATR_BIN / PATH / ~/install/tatr)');
} else {
  store = open();
  store.setGoal('user', { projectId: pid, goal: 'g2' }, { ts: 8 }); // any write flushes the env-off entry into repo-a
  const run = (...a) => execFileSync(bin, a, { cwd: repoA, encoding: 'utf-8' });
  ok(/human task/.test(run('ls')) && /edited in vim/.test(run('ls')) && !/INVALID/.test(run('ls')), 'tatr ls in the repo shows ours and the human one');
  const mine = run('ls', `:project:${pid}`);
  ok(/edited in vim/.test(mine) && !/human task/.test(mine), 'tatr ls :project:<pid> selects the project');
  ok(store.queryEntries('user', { projectId: pid, status: 'all' }).entries.every((x) => !(x.tags || []).some((t) => t.startsWith('project:'))),
    'the project tag stays out of the board tags');
  run('ls', '-update', 'close', ':bugs');
  store = open();
  const bugs = store.queryEntries('user', { projectId: pid, status: 'all', category: 'bugs' }).entries.filter((x) => x.repo === 'a');
  ok(bugs.length === 2 && bugs.every((x) => x.status === 'closed'), 'tatr bulk close in the repo closes them on the board');
  ok(/^- STATUS: OPEN$/m.test(fs.readFileSync(path.join(tasksA, '20261201-000000', 'TASK.md'), 'utf-8')), "the human's task was not ours to close");
}

console.log(failed ? `\n${failed} failed` : '\nall ok');
process.exit(failed ? 1 : 0);
