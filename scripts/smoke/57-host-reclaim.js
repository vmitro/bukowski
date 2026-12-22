#!/usr/bin/env node
// bug-50: the bare base host (claude-<host>-1) belongs to a live owner. A lock
// left by a dead process is reclaimed by the next instance, whatever its
// session; a live owner keeps it; our own session's relaunch takes it back.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { PeerRegistry } = require('../../src/federation/PeerRegistry');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bukowski-hostreclaim-'));
process.on('exit', () => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {} });

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

const lock = path.join(DIR, '.host-repo.owner');
const deadPid = spawnSync('true').pid; // exited: its pid is free
const resolve = (pid, sessionId) => {
  const r = new PeerRegistry({ peersDir: DIR, staticPeersDir: path.join(DIR, 'static'), host: 'repo', pid, sessionId });
  r._prune();
  return r._resolveHost();
};

fs.writeFileSync(lock, `${deadPid}:sess-old`);
ok(resolve(process.pid, 'sess-new') === 'repo', 'dead foreign owner: bare host reclaimed');
ok(fs.readFileSync(lock, 'utf8') === `${process.pid}:sess-new`, 'lock now names the new owner');

ok(resolve(process.ppid, 'sess-other').startsWith('repo-'), 'live foreign owner: suffixed');

fs.writeFileSync(lock, `${process.ppid}:sess-mine`);
ok(resolve(process.pid, 'sess-mine') === 'repo', 'own session relaunch: bare host');

fs.writeFileSync(lock, `${deadPid}`);
ok(resolve(process.pid, 'sess-x') === 'repo', 'dead legacy owner: bare host reclaimed');

// Two starters judge the same dead lock: the slower must not drop the
// faster one's fresh claim.
fs.writeFileSync(lock, `${deadPid}:sess-old`);
const slow = new PeerRegistry({ peersDir: DIR, host: 'repo', pid: process.pid, sessionId: 'sess-slow' });
const judged = slow._readOwnerTag(lock);
fs.writeFileSync(lock, `${process.ppid}:sess-fast`); // the faster one claimed meanwhile
slow._unlinkIfUnchanged(lock, judged);
ok(fs.readFileSync(lock, 'utf8') === `${process.ppid}:sess-fast`, "a fresh claim is not unlinked by a stale judgement");

console.log(failed ? `\n${failed} failed` : '\nall ok');
process.exit(failed ? 1 : 0);
