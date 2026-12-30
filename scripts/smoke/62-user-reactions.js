#!/usr/bin/env node
// Reactions from the phone (user_reply): an emoji rides in meta.reaction and,
// when quiet, neither wakes the agent nor blocks its stop; a yes/no to a
// query-if comes back as agree/refuse.

const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const { MCPServer } = require(path.join(ROOT, 'src', 'mcp', 'MCPServer'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

const fake = Object.create(MCPServer.prototype);
const sent = [];
const results = [];
fake._agentBySession = () => null;
fake._sendFipaMessage = (perf, from, to, text, conv, irt, meta) => { sent.push({ perf, from, to, text, conv, irt, meta }); return { success: true }; };
fake._sendResult = (s, id, r) => results.push({ id, r });
fake._sendError = (s, id, code, e) => results.push({ id, e });
const sink = { userSink: true };
const reply = (params) => fake._handleRequest(null, sink, { id: 1, method: 'user_reply', params: { to: 'claude-1', ...params } });

reply({ text: '👍', reaction: '👍', quiet: true, inReplyTo: 'm-1', conversationId: 'c-1' });
let m = sent.at(-1);
ok(m.perf === 'inform' && m.meta.reaction.emoji === '👍' && m.meta.reaction.on === 'm-1' && m.meta.quiet === true, 'reaction: inform with meta.reaction, quiet');
reply({ text: 'yes', reaction: '👍', performative: 'agree', inReplyTo: 'm-2' });
m = sent.at(-1);
ok(m.perf === 'agree' && !m.meta.quiet, 'yes to a query-if: agree, not quiet');
reply({ text: 'no', performative: 'refuse' });
ok(sent.at(-1).perf === 'refuse', 'no: refuse');
reply({ text: 'x', performative: 'propose' });
ok(sent.at(-1).perf === 'inform', 'other performatives fall back to inform');
reply({ text: 'plain' });
ok(sent.at(-1).perf === 'inform' && !sent.at(-1).meta.reaction && !sent.at(-1).meta.quiet, 'plain reply unchanged');

// Quiet: no channel push, invisible to the stop hook's peek, still drained.
const pushes = [];
fake._isClaudeAgent = () => true;
fake._isBusy = () => false;
fake.isMuted = () => false;
fake._debugPush = (id, why) => pushes.push(why);
fake.notifyNewMessage('claude-1', { content: '👍', _meta: { quiet: true } });
ok(pushes.at(-1) === 'quiet', 'quiet message is not pushed');
fake.messageQueues = new Map([['claude-1', [
  { performative: 'inform', content: '👍', sender: { name: 'user' }, _meta: { quiet: true } },
  { performative: 'inform', content: 'real', sender: { name: 'user' }, _meta: {} },
]]]);
fake._handleRequest(null, { agentId: 'claude-1' }, { id: 2, method: 'bukowski/peek_messages', params: {} });
const peek = results.at(-1).r;
ok(peek.count === 1 && peek.previews[0].excerpt === 'real', 'stop-hook peek skips quiet messages');
fake.mutedAgents = new Set();
fake._handleToolCall('get_pending_messages', {}, 'claude-1').then((r) => {
  ok(r.messages.length === 2, 'get_pending_messages still returns the reaction');
  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exit(failed ? 1 : 0);
});
