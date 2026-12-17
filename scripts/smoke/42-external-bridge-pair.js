#!/usr/bin/env node
// Regression: one external CLI is one seat, whatever bridges it runs (bug-43).
//
// A claude REPL outside any pane starts two bridges as siblings: the tools
// bridge and the channel-plugin bridge. Keyed per bridge pid they were minted
// claude-projects-2 and claude-projects-1 (bridge.log, ppid 3559864): pushes
// went to a seat whose tools answered under another name. Pairing is by the
// shared parent, across roles only — codex's app-server daemon parents several
// tools bridges of different agents, and those must stay apart.
//
// Real child processes (for /proc ppid), fake sockets, no MCP sockets.

const path = require('path');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const ROOT = path.join(__dirname, '..', '..');
const { MCPServer } = require(path.join(ROOT, 'src', 'mcp', 'MCPServer'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

function server() {
  const s = Object.create(MCPServer.prototype);
  EventEmitter.call(s);
  s.session = { getAllAgents: () => [], getAgent: () => null };
  s.clients = new Map();
  s.externalAgents = new Map();
  s.externalAgentKeys = new Map();
  s.externalOwners = new Map();
  s.agentCounters = new Map();
  s.agentAliases = new Map();
  s.messageQueues = new Map();
  return s;
}
const sock = () => Object.assign(new EventEmitter(), { destroyed: false });
const connect = (s, pid, role, type = 'claude') => {
  const so = sock();
  const id = s._assignAgentId(type, so, '/home/x/projects', pid, role);
  s.clients.set(so, { agentId: id });
  return { so, id };
};
const close = (s, c) => { c.so.destroyed = true; s.clients.delete(c.so); c.so.emit('close'); };

// A parent with two children, like claude with its two bridges.
function family() {
  const parent = spawn('sh', ['-c', 'sleep 30 & sleep 30 & wait'], { stdio: 'ignore' });
  return new Promise((resolve) => {
    const t = setInterval(() => {
      let kids = '';
      try { kids = fs.readFileSync(`/proc/${parent.pid}/task/${parent.pid}/children`, 'utf8').trim(); } catch {}
      const pids = kids.split(/\s+/).filter(Boolean).map(Number);
      if (pids.length >= 2) { clearInterval(t); resolve({ parent, kids: pids }); }
    }, 20);
  });
}

(async () => {
  const fam = [await family(), await family()];
  try {
    // ── 1. Tools + channel of one REPL share a seat ─────────────────────────
    const s = server();
    const [tPid, cPid] = fam[0].kids;
    const tools = connect(s, tPid, undefined);
    const chan = connect(s, cPid, 'channel');
    ok(chan.id === tools.id, `channel bridge joins the tools seat (${tools.id})`);
    ok(s.externalAgents.get(tools.id).socket === tools.so, 'the tools socket stays the agent socket');
    ok([...s.externalAgents.keys()].length === 1, 'one external agent listed, not two');

    // ── 2. Channel first, then tools: same seat, tools takes the socket ─────
    const s2 = server();
    const c2 = connect(s2, cPid, 'channel');
    const t2 = connect(s2, tPid, undefined);
    ok(c2.id === t2.id && s2.externalAgents.get(t2.id).socket === t2.so,
      'order does not matter; tools becomes the agent socket');

    // ── 3. One bridge closing keeps the seat on its sibling ─────────────────
    close(s, tools);
    ok(s.externalAgents.get(chan.id)?.socket === chan.so, 'tools closes → seat survives on the channel socket');
    close(s, chan);
    ok(!s.externalAgents.has(chan.id), 'both closed → seat released');

    // ── 4. Reconnect of the same bridge keeps its id ────────────────────────
    const s3 = server();
    const a = connect(s3, tPid, undefined);
    close(s3, a);
    const a2 = connect(s3, tPid, undefined);
    ok(a2.id === a.id, 'a reconnecting bridge keeps its name');

    // ── 5. Same role twice under one parent stays apart (codex daemon) ──────
    const s4 = server();
    const x = connect(s4, fam[1].kids[0], undefined, 'codex');
    const y = connect(s4, fam[1].kids[1], undefined, 'codex');
    ok(x.id !== y.id, `two tools bridges of one parent are two agents (${x.id}, ${y.id})`);

    // ── 6. Different REPLs in the same cwd stay apart ───────────────────────
    const s5 = server();
    const p = connect(s5, fam[0].kids[0], undefined);
    const q = connect(s5, fam[1].kids[1], 'channel');
    ok(p.id !== q.id, 'channel bridge of another REPL does not join');
  } finally {
    fam.forEach((f) => { f.kids.forEach((k) => { try { process.kill(k); } catch {} }); f.parent.kill(); });
  }
  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
