#!/usr/bin/env node
// Regression: the bridge offers only the tools its instance implements (bug-30).
//
// tools/list answered from the bridge's static TOOLS, which are this
// checkout's. A running instance holds the code it was started with, so after
// a pull every new tool was advertised and then failed with "Unknown tool".
// The bridge now asks the instance for its list, narrows tools/list to it, and
// names the cause when a call still hits a tool the instance lacks.
//
// Real bridge over stdio; a fake instance on a unix socket in a fake HOME.

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const BRIDGE = path.join(__dirname, '..', '..', 'src', 'mcp', 'bukowski-mcp-bridge.js');
const { TOOLS } = require(BRIDGE);

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-skew-'));
const SOCK = path.join(HOME, `bukowski-mcp-${process.pid}.sock`);
// Lists dashboard_digest but cannot dispatch it: the old-dispatch-table case.
const LISTED = ['fipa_inform', 'list_agents', 'dashboard_digest'];

const server = net.createServer((c) => {
  let buf = '';
  c.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      const reply = (o) => c.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...o }) + '\n');
      if (m.method === 'initialize') reply({ result: {} });
      else if (m.method === 'tools/list') reply({ result: { tools: LISTED.map((name) => ({ name })) } });
      else if (m.method === 'tools/call' && m.params.name !== 'dashboard_digest' && LISTED.includes(m.params.name)) {
        reply({ result: { content: [{ type: 'text', text: `ran ${m.params.name}` }] } });
      } else reply({ error: { code: -32000, message: `Unknown tool: ${m.params.name}` } });
    }
  });
});

function bridge(sock) {
  const child = spawn('node', [BRIDGE], {
    cwd: HOME,
    env: { ...process.env, HOME, BUKOWSKI_MCP_SOCKET: sock, BUKOWSKI_AGENT_ID: 'claude-1',
      BUKOWSKI_BRIDGE_LOG: path.join(HOME, 'bridge.log') },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let out = '';
  const waiting = new Map();
  child.stdout.on('data', (d) => {
    out += d;
    const lines = out.split('\n');
    out = lines.pop();
    for (const line of lines) {
      try { const m = JSON.parse(line); waiting.get(m.id)?.(m); } catch {}
    }
  });
  let n = 0;
  const call = (method, params) => new Promise((resolve) => {
    const id = ++n;
    const t = setTimeout(() => resolve(null), 5000);
    waiting.set(id, (m) => { clearTimeout(t); resolve(m.result); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { call, kill: () => child.kill() };
}

(async () => {
  await new Promise((r) => server.listen(SOCK, r));
  try {
    const b = bridge(SOCK);
    await b.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
    const list = await b.call('tools/list', {});
    const names = (list?.tools || []).map((t) => t.name).sort();
    ok(names.join() === [...LISTED].sort().join(), `tools/list narrowed to the instance's tools (${names.join(',')})`);

    const ran = await b.call('tools/call', { name: 'fipa_inform', arguments: {} });
    ok(ran && !ran.isError && /ran fipa_inform/.test(ran.content[0].text), 'implemented tool still forwarded');

    const missing = await b.call('tools/call', { name: 'whoami', arguments: {} });
    ok(missing?.isError && /does not implement whoami/.test(missing.content[0].text)
      && /restarts/.test(missing.content[0].text), 'unlisted tool refused with the cause, not forwarded');

    const unknown = await b.call('tools/call', { name: 'dashboard_digest', arguments: {} });
    ok(unknown?.isError && new RegExp(`pid ${process.pid}\\).*does not implement dashboard_digest`).test(unknown.content[0].text),
      '"Unknown tool" from the instance explained the same way');
    b.kill();

    const t0 = Date.now();
    const lone = bridge(path.join(HOME, 'nobody.sock'));
    await lone.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
    const all = await lone.call('tools/list', {});
    ok(all?.tools?.length === TOOLS.length && Date.now() - t0 < 1500, `no instance → full static list, no long wait (${Date.now() - t0}ms)`);
    lone.kill();

    const log = fs.readFileSync(path.join(HOME, 'bridge.log'), 'utf8');
    ok(/tools-skew.*whoami/.test(log), 'skew logged with the missing tools');
  } finally {
    server.close();
    fs.rmSync(HOME, { recursive: true, force: true });
  }
  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
