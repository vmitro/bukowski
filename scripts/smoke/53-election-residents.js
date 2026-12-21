#!/usr/bin/env node
// Regression (bug-49): a project whose curator AND participants are all dead
// seats could not elect a new lead — only participants could open or vote, and
// with none online the slate fell back to the dead ones, so closing it crowned
// a corpse. Agents resident on the project's repos now stand in; nobody online
// is an error. Also: a curator transfer to an unknown id is refused.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DashboardStore } = require('../../src/dashboard/DashboardStore');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bukowski-elect-'));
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

let ts = 1;
const store = new DashboardStore({ root: ROOT });
const mk = (name) => store.createProject('claude-bukowski-1', { name, goal: 'g', curator: 'claude-bukowski-1', repos: [
  { repo: 'meddaemon', root: '/home/x/projects/meddaemon' },
] }, { ts: ts++ }).projectId;

// The lead and the only participant (repo owner claude-meddaemon-1) are dead.
const PID = mk('Orphan');
store.transferCurator('user', { projectId: PID, to: 'claude-projects-1' }, { ts: ts++ });
ok(store.meta(PID).participants.join() === 'claude-meddaemon-1', 'only participant is the derived repo owner');

const online = ['codex-meddaemon-2', 'claude-meddaemon-3', 'claude-azra-1'];
const opts = { curatorOnline: false, onlineParticipants: [], onlineAgents: online };

ok(code(() => store.openElection('claude-azra-1', { projectId: PID }, { ts: ts++ }, opts)) === 'NOT_RESPONSIBLE',
  'a non-resident still may not open');
const r = store.openElection('codex-meddaemon-2', { projectId: PID }, { ts: ts++ }, opts);
ok(r.candidates.slice().sort().join() === 'claude-meddaemon-3,codex-meddaemon-2',
  'resident opens; slate = online residents, not the dead participant');
store.vote('codex-meddaemon-2', { projectId: PID, candidate: 'claude-meddaemon-3' }, { ts: ts++ });
const v = store.vote('claude-meddaemon-3', { projectId: PID, candidate: 'claude-meddaemon-3' }, { ts: ts++ });
ok(v.tallied && store.meta(PID).curator === 'claude-meddaemon-3', 'residents vote; winner is a live agent');

// A resident candidate may close the election it opened.
const P2 = mk('Orphan two');
store.transferCurator('user', { projectId: P2, to: 'claude-projects-1' }, { ts: ts++ });
store.openElection('claude-meddaemon-3', { projectId: P2 }, { ts: ts++ }, opts);
const c = store.closeElection('claude-meddaemon-3', { projectId: P2 }, { ts: ts++ });
ok(online.includes(c.curator), 'resident candidate closes; winner is online');

// Nobody online at all: an error, not a dead winner.
const P3 = mk('Orphan three');
store.transferCurator('user', { projectId: P3, to: 'claude-projects-1' }, { ts: ts++ });
ok(code(() => store.openElection('user', { projectId: P3 }, { ts: ts++ }, { curatorOnline: false, onlineParticipants: [], onlineAgents: ['claude-azra-1'] })) === 'NO_CANDIDATES',
  'no participant or resident online → NO_CANDIDATES');

// An online participant still takes precedence over residents.
const P4 = mk('Has participant');
store.transferCurator('user', { projectId: P4, to: 'claude-projects-1' }, { ts: ts++ });
const r4 = store.openElection('claude-meddaemon-1', { projectId: P4 }, { ts: ts++ },
  { curatorOnline: false, onlineParticipants: ['claude-meddaemon-1'], onlineAgents: online });
ok(r4.candidates.join() === 'claude-meddaemon-1', 'online participants → residents not on the slate');

// Store-only callers (no liveness) keep the old slate.
const P5 = mk('No liveness');
store.transferCurator('user', { projectId: P5, to: 'claude-projects-1' }, { ts: ts++ });
ok(store.openElection('claude-meddaemon-1', { projectId: P5 }, { ts: ts++ }).candidates.join() === 'claude-meddaemon-1',
  'no liveness passed → participants are the slate, as before');

// Transfer to an unknown id.
const known = (a) => a === 'claude-projects-a4cd-1';
ok(code(() => store.transferCurator('user', { projectId: PID, to: 'claude-projects-a4cd1' }, { ts: ts++ }, { isKnown: known })) === 'UNKNOWN_AGENT',
  'transfer to a typo is refused');
ok(store.transferCurator('user', { projectId: PID, to: 'claude-projects-a4cd-1' }, { ts: ts++ }, { isKnown: known }).curator === 'claude-projects-a4cd-1',
  'transfer to a known agent goes through');

console.log(failed ? `\n${failed} failed` : '\nall ok');
process.exit(failed ? 1 : 0);
