#!/usr/bin/env node
// Regression: an agent is told its seat on every start (bug-46).
//
// A restore can put a resumed conversation on another seat (c0de0003:
// claude-1 → claude-3). Nothing said so; whoami exists but is pull-only, and
// the agent kept using the name its transcript remembered. The bridge's MCP
// initialize now carries `instructions` naming the seat of this run, which
// claude and codex read on every start.
//
// Real bridge process over stdio; fake HOME, so no instance to connect to.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const BRIDGE = path.join(__dirname, '..', '..', 'src', 'mcp', 'bukowski-mcp-bridge.js');

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

function initialize(args, env) {
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-seat-'));
  const child = spawn('node', [BRIDGE, ...args], {
    env: { ...process.env, HOME, BUKOWSKI_BRIDGE_LOG: path.join(HOME, 'bridge.log'), BUKOWSKI_AGENT_ID: '', ...env },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  return new Promise((resolve) => {
    let out = '';
    const done = (r) => { child.kill(); fs.rmSync(HOME, { recursive: true, force: true }); resolve(r); };
    const t = setTimeout(() => done(null), 5000);
    child.stdout.on('data', (d) => {
      out += d;
      for (const line of out.split('\n')) {
        try {
          const m = JSON.parse(line);
          if (m.id === 1) { clearTimeout(t); done(m.result); return; }
        } catch {}
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } }) + '\n');
  });
}

(async () => {
  const pane = await initialize(['--agent-id', 'claude-3'], {});
  ok(pane && /seat in this run is claude-3\b/.test(pane.instructions || ''), 'pane bridge names its seat (--agent-id)');
  ok(pane && /whoami/.test(pane.instructions), 'and points at whoami');

  const env = await initialize([], { BUKOWSKI_AGENT_ID: 'codex-2' });
  ok(env && /seat in this run is codex-2\b/.test(env.instructions || ''), 'env seat when no --agent-id');

  const both = await initialize(['--agent-id', 'codex-1'], { BUKOWSKI_AGENT_ID: 'claude-9' });
  ok(both && /codex-1\b/.test(both.instructions) && !/claude-9/.test(both.instructions), '--agent-id beats an inherited env (bug-22)');

  const ext = await initialize([], {});
  ok(ext && /external/.test(ext.instructions || ''), 'external agent told to ask whoami');
  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
