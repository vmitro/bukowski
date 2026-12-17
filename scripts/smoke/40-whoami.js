#!/usr/bin/env node
// Regression: an agent can ask the server who it is (bug-44).
//
// After the blcad session was rebuilt by hand, CORE was restored into seat
// claude-1 but kept introducing itself as claude-2 / claude-projects-a4cd-2 —
// the seat it remembered. Nothing it could call answered "who am I?" from the
// server's side; register_agent did, but only as a side effect of claiming a
// name. whoami reports the routing truth, and list_agents marks the caller's
// own row.
//
// Pure/fast: real MCPServer dispatch + real FederationHub, no sockets.

const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const { MCPServer } = require(path.join(ROOT, 'src', 'mcp', 'MCPServer'));
const { FederationHub } = require(path.join(ROOT, 'src', 'federation', 'FederationHub'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

function setup() {
  const core = { id: 'claude-1', name: 'CORE', type: 'claude', pty: { pid: 4242 },
    agentSessionId: 'c0de0001-0000-0000-0000-000000000000', sessionIdSource: 'minted' };
  const integ = { id: 'claude-2', name: 'INTEG', type: 'claude', pty: { pid: 4243 } };
  const session = {
    id: 'sess-blcad', name: 'blcad', cwd: '/nonexistent/blcad',
    getAgent: (id) => [core, integ].find((a) => a.id === id) || null,
    getAllAgents: () => [core, integ],
  };
  const s = Object.create(MCPServer.prototype);
  s.session = session;
  s.externalAgents = new Map();
  s.agentCounters = new Map();
  s.agentAliases = new Map();
  s.messageQueues = new Map();
  const fed = new FederationHub({ host: 'projects-a4cd', sessionId: 'sess-blcad', machineHost: 'box' });
  fed.getLocalRoster = () => [
    ...session.getAllAgents().map((a, i) => ({ localId: a.id, type: a.type, federatedId: `claude-projects-a4cd-${i + 1}` })),
    ...s.getExternalAgents().map((a) => ({ localId: a.id, type: a.type, federatedId: a.id })),
  ];
  s.federationHub = fed;
  return s;
}

(async () => {
  const s = setup();

  // ── 1. A pane agent learns its seat, federated id and CLI session ─────────
  const me = await s._handleToolCall('whoami', {}, 'claude-1');
  ok(me.id === 'claude-1', 'whoami reports the seat the server routes to');
  ok(me.source === 'session' && me.paneName === 'CORE', 'and that it is the CORE pane');
  ok(me.federatedId === 'claude-projects-a4cd-1', 'with the federated id peers use');
  ok(me.routableAs.includes('claude-projects-a4cd-1') && !me.routableAs.includes('claude-projects-a4cd-2'),
    'routableAs lists its own names only');
  ok(me.agentSessionId?.startsWith('c0de0001') && me.agentSessionIdSource === 'minted',
    'carries the CLI session id and its provenance');
  ok(me.instance.sessionName === 'blcad' && me.instance.sessionId === 'sess-blcad',
    'names the bukowski session it runs in');
  ok(me.instance.host === 'projects-a4cd' && me.instance.pid === process.pid,
    'and the instance host and pid');

  // ── 2. An external bridge client gets an answer too ───────────────────────
  const extId = s._assignAgentId('claude', { once: () => {} }, '/home/x/projects');
  const ext = await s._handleToolCall('whoami', {}, extId);
  ok(ext.id === extId && ext.source === 'external' && ext.agentSessionId === null,
    'an external client is reported as external, without a pane session');

  // ── 3. No identity → said plainly, nothing minted ────────────────────────
  const none = await s._handleToolCall('whoami', {}, null);
  ok(none.id === null && /no identity/.test(none.reason), 'an unidentified connection gets null, not a made-up id');

  // ── 4. list_agents marks exactly the caller's row ────────────────────────
  const roster = await s._handleToolCall('list_agents', {}, 'claude-1');
  const selfRows = roster.filter((a) => a.self);
  ok(selfRows.length === 1 && selfRows[0].id === 'claude-1', 'list_agents marks only the caller as self');

  // ── 5. Bridge advertises the same schema (static tools/list path) ─────────
  const { TOOLS } = require(path.join(ROOT, 'src', 'mcp', 'bukowski-mcp-bridge.js'));
  const server = s._defineTools ? s._defineTools() : null;
  const b = TOOLS.find((t) => t.name === 'whoami');
  ok(!!b, 'bridge static TOOLS advertises whoami');
  if (server) {
    const sv = server.find((t) => t.name === 'whoami');
    ok(sv && JSON.stringify(sv) === JSON.stringify(b), 'server and bridge definitions are identical');
  }

  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
