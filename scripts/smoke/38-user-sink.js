#!/usr/bin/env node
/**
 * The human off-terminal: user-sink push, user_reply, notify_user (ADR 0002).
 *
 * `user` was reachable only through the ChatPane of the instance an agent
 * lived on. A client that initializes with role:'user-sink' (the phone
 * gateway) now gets every message delivered to `user` as a push, and may
 * answer with user_reply, which must reach the agent exactly as a reply
 * typed into the ChatPane does: FIPA from `user`, on the same thread.
 *
 * Pure/fast: a real FIPAHub over a recording IPC hub, fipa:sent wired to the
 * same `to === 'user'` branch multi.js deliverFipaToLocal takes.
 */

const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..', '..');
const { MCPServer } = require(path.join(ROOT, 'src', 'mcp', 'MCPServer'));
const { FIPAHub } = require(path.join(ROOT, 'src', 'acl', 'FIPAHub'));

let passed = 0;
let failed = 0;
function ok(cond, label) {
  if (cond) { passed++; console.log(`  ok   ${label}`); }
  else { failed++; console.log(`  FAIL ${label}`); }
}

class FakeSocket extends require('events').EventEmitter {
  constructor() { super(); this.written = []; }
  write(s) { this.written.push(s); return true; }
  frames() { return this.written.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
  pushes() { return this.frames().filter((f) => f.method === 'notifications/user/message'); }
  reply(id) { return this.frames().find((f) => f.id === id); }
}

function setup() {
  const agents = [{ id: 'claude-1', type: 'claude', name: 'Builder' }];
  const session = {
    id: 'sess-1', name: 'azra-agent',
    agents: new Map(agents.map((a) => [a.id, a])),
    getAllAgents: () => agents,
    getAgent: (id) => agents.find((a) => a.id === id) || null,
  };
  const ipcSends = [];
  const ipcHub = Object.assign(new (require('events').EventEmitter)(), {
    session, send: (...a) => ipcSends.push(a),
  });
  const fipaHub = new FIPAHub(ipcHub);
  const server = new MCPServer(session, fipaHub, ipcHub, null);
  const toAgent = [];
  fipaHub.on('fipa:sent', ({ message, to }) => {
    if (to === 'user') server.pushToUserSinks(message);
    else toAgent.push({ message, to });
  });
  return { server, fipaHub, toAgent, ipcSends };
}

async function main() {
  console.log('1. no sink attached: sending to user is unchanged');
  let { server } = setup();
  ok(server.userSinks.size === 0, 'no sinks by default');
  const r0 = server._sendFipaMessage('inform', 'claude-1', 'user', 'hello');
  ok(r0.success === true, 'to:user still succeeds');

  console.log('2. a user-sink receives what is delivered to user');
  ({ server } = setup());
  const sink = new FakeSocket();
  const st = { agentId: null, buffer: '' };
  await server._handleRequest(sink, st, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { role: 'user-sink' } });
  ok(sink.reply(1)?.result, 'initialize answers');
  ok(server.userSinks.has(sink) && st.userSink === true, 'socket registered as user-sink');
  const sent = await server._handleToolCall('notify_user', {
    text: 'Build fails on node 22: missing polyfill in src/x.js',
    re: 'why did the nightly build fail?', urgency: 'blocking', expectsReply: true,
    spoken: 'The build fails on node twenty-two. Want me to pin node twenty?',
  }, 'claude-1');
  ok(sent.success && sent.conversationId, 'notify_user returns a conversationId');
  const p = sink.pushes();
  ok(p.length === 1, `exactly one push (${p.length})`);
  const pp = p[0]?.params || {};
  ok(pp.conversationId === sent.conversationId, 'push carries the conversationId');
  ok(pp.messageId && pp.performative === 'inform', 'and messageId + performative');
  ok(pp.from === 'claude-1' && pp.agentName === 'Builder', `and who sent it (${pp.from}/${pp.agentName})`);
  ok(pp.instance?.sessionId === 'sess-1' && pp.instance?.sessionName === 'azra-agent' && pp.instance?.cwd,
    'and which instance');
  ok(pp.re === 'why did the nightly build fail?', 're survives to the phone');
  ok(pp.urgency === 'blocking' && pp.expectsReply === true, 'urgency + expectsReply survive');
  ok(/twenty-two/.test(pp.spoken || ''), 'spoken survives');
  ok(/polyfill/.test(pp.text), 'text is the message');
  ok(Array.isArray(pp.aliases) && pp.aliases.length === 0, 'aliases listed (none yet)');

  console.log('3. plain to:user sends reach the sink without notify_user fields');
  server._sendFipaMessage('inform', 'claude-1', 'user', 'plain');
  const plain = sink.pushes()[1]?.params || {};
  ok(plain.text === 'plain', 'plain send pushed');
  ok(!('urgency' in plain) && !('re' in plain), 'no invented urgency/re (gateway defaults them)');

  console.log('4. notify_user validates');
  let threw = false;
  try { await server._handleToolCall('notify_user', { text: 'x', urgency: 'urgent' }, 'claude-1'); } catch { threw = true; }
  ok(threw, 'unknown urgency refused');
  threw = false;
  try { await server._handleToolCall('notify_user', {}, 'claude-1'); } catch { threw = true; }
  ok(threw, 'missing text refused');
  ok(server.tools.some((t) => t.name === 'notify_user'), 'server advertises notify_user');
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'mcp', 'bukowski-mcp-bridge.js'), 'utf8');
  ok(bridge.includes("require('./userTools').USER_TOOLS"), 'bridge advertises the same schema');

  console.log('5. user_reply reaches the agent as user, on the thread');
  const env = setup();
  const s2 = new FakeSocket();
  const st2 = { agentId: null, buffer: '' };
  await env.server._handleRequest(s2, st2, { id: 1, method: 'initialize', params: { role: 'user-sink' } });
  await env.server._handleRequest(s2, st2, { id: 2, method: 'user_reply', params: {
    to: 'claude-1', conversationId: 'conv-9', inReplyTo: 'm-1', text: 'yes pin node 20', via: 'phone' } });
  ok(s2.reply(2)?.result?.success === true, 'user_reply answers success');
  ok(s2.reply(2)?.result?.conversationId === 'conv-9', 'on the given conversation');
  const d = env.toAgent[0];
  ok(d && d.to === 'claude-1', 'delivered to the agent');
  ok(d?.message.sender.name === 'user', `sender is user (${d?.message.sender.name})`);
  ok(d?.message.conversationId === 'conv-9' && d?.message.inReplyTo === 'm-1', 'threaded');
  ok(d?.message._meta?.via === 'phone', 'marked via:phone for the ChatPane');
  ok(env.ipcSends.length === 1, 'and routed through IPC like a ChatPane send');

  console.log('6. only a sink may speak as user');
  const rogue = new FakeSocket();
  const st3 = { agentId: 'claude-1', buffer: '' };
  await env.server._handleRequest(rogue, st3, { id: 3, method: 'user_reply', params: { to: 'claude-1', text: 'x' } });
  ok(rogue.reply(3)?.error, 'non-sink connection refused');
  await env.server._handleRequest(s2, st2, { id: 4, method: 'user_reply', params: { to: 'nobody-9', text: 'x' } });
  ok(s2.reply(4)?.error, 'unknown agent refused');

  console.log('6b. a reply follows the asker\'s conversation, not its seat (bug-51)');
  const env2 = setup();
  const agents2 = env2.server.session.getAllAgents();
  agents2[0].identitySessionId = 'cli-A';
  env2.server.agentAliases.set('Rook', 'claude-1');
  const s4 = new FakeSocket();
  const st4 = { agentId: null, buffer: '' };
  await env2.server._handleRequest(s4, st4, { id: 1, method: 'initialize', params: { role: 'user-sink' } });
  await env2.server._handleToolCall('notify_user', { text: 'q?' }, 'claude-1');
  ok(s4.pushes()[0]?.params?.agentSessionId === 'cli-A', 'push carries the asker\'s agentSessionId');
  ok(s4.pushes()[0]?.params?.aliases?.join() === 'Rook', 'push carries the asker\'s self-chosen alias');
  // Restart: the asker comes back on claude-2, and claude-1 is now someone else.
  agents2[0].identitySessionId = 'cli-B';
  agents2.push({ id: 'claude-2', type: 'claude', name: 'Builder', identitySessionId: 'cli-A' });
  await env2.server._handleRequest(s4, st4, { id: 2, method: 'user_reply', params: {
    to: 'claude-1', agentSessionId: 'cli-A', text: 'answer' } });
  ok(env2.toAgent.at(-1)?.to === 'claude-2', `delivered to the asker's new seat (${env2.toAgent.at(-1)?.to})`);
  await env2.server._handleRequest(s4, st4, { id: 3, method: 'user_reply', params: {
    to: 'claude-1', agentSessionId: 'cli-gone', text: 'answer' } });
  ok(env2.toAgent.at(-1)?.to === 'claude-1', 'unknown session falls back to the seat');

  console.log('7. a closed sink is dropped');
  s2.emit('close');
  ok(!env.server.userSinks.has(s2), 'sink removed on close');

  console.log('8. multi.js routes user mail to sinks, not a queue');
  const multi = fs.readFileSync(path.join(ROOT, 'multi.js'), 'utf8');
  const i = multi.indexOf("if (to === 'user') {");
  ok(i !== -1 && multi.indexOf('mcpServer.pushToUserSinks(message)', i) > i, 'deliverFipaToLocal pushes user mail');
  ok(i < multi.indexOf('mcpServer.queueMessage(to, message)'), 'and returns before queueMessage (no leak)');
}

main().then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
  console.log('OK: user-sink smoke passed');
  process.exit(0);  // FIPAHub conversation timers would hold the loop open
}).catch((e) => { console.log(`  FAIL ${e.stack}`); process.exit(1); });
