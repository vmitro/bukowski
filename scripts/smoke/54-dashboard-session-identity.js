#!/usr/bin/env node
// Regression (ADR 0003, bug-49 follow-up): a project's curator and grants are
// seat ids, and a restart gives the same conversation a new seat — the project
// was left led by a dead seat. The store now records the session behind each
// such seat; the seat follows its session, and a seat another session took
// over holds nothing.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DashboardStore } = require('../../src/dashboard/DashboardStore');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bukowski-sessid-'));
process.on('exit', () => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} });

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};
const code = (fn) => {
  try { fn(); return null; } catch (e) {
    const m = /^DASHBOARD_ERROR (.*)$/.exec(e.message);
    return m ? JSON.parse(m[1]).code : e.message;
  }
};

// Seats as this "instance" runs them now.
let seats = { 'claude-projects-2': 'sid-integ', 'codex-projects-1': 'sid-assem' };
const sessionOf = (seat) => seats[seat] || null;
const live = () => Object.entries(seats).map(([seat, sid]) => ({ seat, sid }));

let ts = 1;
const store = new DashboardStore({ root: ROOT, sessionOf });
const pid = store.createProject('user', { name: 'Blcad', goal: 'g', curator: 'claude-projects-2', repos: [] }, { ts: ts++ }).projectId;
store.addParticipant('user', { projectId: pid, agentId: 'codex-projects-1' }, { ts: ts++ });

const meta = () => fs.readFileSync(path.join(ROOT, pid, 'meta.md'), 'utf-8');
ok(/sessions: claude-projects-2=sid-integ, codex-projects-1=sid-assem/.test(meta()), 'curator and grant sessions recorded in meta.md');

// Restart: INTEG resumes on seat 3, ASSEM on seat 2; seat 1 is a new conversation.
seats = { 'claude-projects-3': 'sid-integ', 'codex-projects-2': 'sid-assem', 'claude-projects-1': 'sid-other' };
const moved = store.rebindSessions(live());
ok(moved.length === 2, 'both seats moved');
const m = store.meta(pid);
ok(m.curator === 'claude-projects-3', 'curator follows its session to the new seat');
ok(m.participants.includes('codex-projects-2') && !m.participants.includes('codex-projects-1'), 'grant follows its session');
ok(store.rebindSessions(live()).length === 0, 'second rebind is a no-op');

// The new seat leads; nobody may lead from the old one.
store.setCaller('claude-projects-3', 'sid-integ');
ok(code(() => store.setGoal('claude-projects-3', { projectId: pid, goal: 'g2' }, { ts: ts++ })) === null, 'curator on its new seat may set the goal');

// Seat reuse: the curator's seat is now run by a different conversation.
const p2 = store.createProject('user', { name: 'Reuse', goal: 'g', curator: 'claude-projects-1', repos: [] }, { ts: ts++ }).projectId;
seats = { 'claude-projects-1': 'sid-fresh' };
store.setCaller('claude-projects-1', 'sid-fresh');
ok(code(() => store.setGoal('claude-projects-1', { projectId: p2, goal: 'x' }, { ts: ts++ })) === 'NOT_CURATOR',
  'a seat taken over by another session is not the curator');
store.setCaller('claude-projects-1', 'sid-other');
ok(code(() => store.setGoal('claude-projects-1', { projectId: p2, goal: 'x' }, { ts: ts++ })) === null,
  'the recorded session on that seat still is');

// Legacy project (no sessions line): stamped from the live seat, no rev bump.
const p3 = store.createProject('user', { name: 'Legacy', goal: 'g', curator: 'claude-projects-9', repos: [] }, { ts: ts++ }).projectId;
ok(!/claude-projects-9=/.test(fs.readFileSync(path.join(ROOT, p3, 'meta.md'), 'utf-8')), 'unknown seat → no session recorded');
const rev = store.meta(p3) && store.projects.get(p3).rev;
seats = { 'claude-projects-9': 'sid-late' };
store.rebindSessions(live());
ok(/claude-projects-9=sid-late/.test(fs.readFileSync(path.join(ROOT, p3, 'meta.md'), 'utf-8')), 'live curator seat stamped on next rebind');
ok(store.projects.get(p3).rev === rev, 'stamp does not bump the rev');

// Transfer drops the old seat's record.
store.transferCurator('user', { projectId: p3, to: 'claude-projects-3' }, { ts: ts++ });
ok(!/claude-projects-9=/.test(fs.readFileSync(path.join(ROOT, p3, 'meta.md'), 'utf-8')), 'transfer prunes the previous lead');

// No caller context (store-only, :dashboard): plain seat check as before.
store.setCaller(null);
ok(code(() => store.setGoal('claude-projects-1', { projectId: p2, goal: 'y' }, { ts: ts++ })) === null, 'no caller context → seat check only');

// Reload from disk keeps the records.
const again = new DashboardStore({ root: ROOT });
ok(again.projects.get(pid).sessions['claude-projects-3'] === 'sid-integ', 'sessions round-trip through meta.md');

console.log(failed ? `\n${failed} failed` : '\nall ok');
process.exit(failed ? 1 : 0);
