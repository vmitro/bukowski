#!/usr/bin/env node
// Regression: a session saved zoomed restores zoomed (2026-12-18).
//
// The save kept only the unzoomed layout, so every restart came back split
// even when the user ran with a pane zoomed. Saves now record `zoomed`, and
// the restore re-zooms the focused pane after every agent has spawned.
//
// Boots multi.js in a fake 120x30 PTY with a fake HOME and a fake `claude`
// (a script that idles), restores a 2-pane session saved zoomed on claude-2,
// and checks the status bar shows [ZOOM]; the same session saved unzoomed
// must not.

'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

let pty;
try { pty = require('node-pty'); }
catch (err) { console.error('SKIP: node-pty not installed:', err.message); process.exit(0); }

const REPO = path.resolve(__dirname, '..', '..');
const { Container, Pane } = require(path.join(REPO, 'src', 'layout', 'LayoutNode'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');

function home(zoomed) {
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-zoom-home-'));
  const bin = path.join(HOME, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho fake-claude; exec sleep 60\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });

  const root = new Container('horizontal', [0.5, 0.5]);
  const p1 = new Pane('claude-1');
  const p2 = new Pane('claude-2');
  root.children = [p1, p2];
  p1.parent = root; p2.parent = root;
  const id = '0000aaaa-0000-4000-8000-00000000zoom'.replace('zoom', zoomed ? '0001' : '0000');
  const agent = (n) => ({ id: `claude-${n}`, name: `claude-${n}`, type: 'claude', command: 'claude', args: [] });
  const data = {
    id, name: 'zoomtest', agents: [agent(1), agent(2)],
    layout: root.toJSON(), focusedPaneId: p2.id, zoomed,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), conversations: [],
  };
  const dir = path.join(HOME, '.config', 'bukowski', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(data));
  return { HOME, bin, id };
}

function boot(zoomed) {
  const { HOME, bin, id } = home(zoomed);
  return new Promise((resolve) => {
    const child = pty.spawn('node', [path.join(REPO, 'multi.js'), '--restore', id], {
      name: 'xterm-256color', cols: 120, rows: 30, cwd: REPO,
      env: { ...process.env, HOME, PATH: `${bin}:${process.env.PATH}`, BUKOWSKI_HOST: 'smoketest' },
    });
    let buf = '';
    child.onData((d) => { buf += d; });
    setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        let saved = null;
        try { saved = JSON.parse(fs.readFileSync(path.join(HOME, '.config', 'bukowski', 'sessions', `${id}.json`), 'utf8')); } catch {}
        fs.rmSync(HOME, { recursive: true, force: true });
        resolve({ screen: strip(buf), saved });
      }, 1500);
    }, 4000);
  });
}

(async () => {
  const z = await boot(true);
  ok(z.screen.includes('[ZOOM]'), 'session saved zoomed restores zoomed');
  ok(!/TypeError|ReferenceError|Cannot read propert/.test(z.screen), 'no crash on zoomed restore');
  ok(z.saved && z.saved.zoomed === true && z.saved.layout.type !== 'pane' && (z.saved.layout.children || []).length === 2,
    'exit save keeps zoomed and the full 2-pane layout');

  const u = await boot(false);
  ok(!u.screen.includes('[ZOOM]'), 'session saved unzoomed restores split');
  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
