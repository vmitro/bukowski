#!/usr/bin/env node
// Regression: tool replies carry actionable hints (ADR 0004).
//
// whoami without an alias used to say nothing about aliases; the agent never
// learned it could claim one. The hint engine now adds
// hints:[{code:'alias_unset', tool:'register_agent', ...}], keeps every
// existing field, and stays quiet for COOLDOWN calls once shown.

const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const { HintEngine, COOLDOWN } = require(path.join(ROOT, 'src', 'mcp', 'Hints'));
const { MCPServer } = require(path.join(ROOT, 'src', 'mcp', 'MCPServer'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};
const codes = (r) => (r.hints || []).map((h) => h.code);

const who = (aliases) => ({ id: 'claude-1', type: 'claude', ...(aliases === undefined ? {} : { aliases }) });

let e = new HintEngine();
let r = e.apply('s1', 'whoami', {}, who([]));
ok(codes(r).join() === 'alias_unset' && r.hints[0].tool === 'register_agent', 'empty aliases → alias_unset hint naming register_agent');
ok(r.id === 'claude-1' && r.type === 'claude' && Array.isArray(r.aliases), 'existing fields kept');
ok(codes(new HintEngine().apply('s1', 'whoami', {}, who(undefined))).join() === 'alias_unset', 'absent aliases → hint');
ok(!('hints' in new HintEngine().apply('s1', 'whoami', {}, who(['bob']))), 'alias set → no hints field');
ok(!('hints' in new HintEngine().apply('s1', 'whoami', {}, { id: null, reason: 'x' })), 'no caller id → no hint');
ok(!('hints' in new HintEngine().apply('s1', 'list_agents', {}, who([]))), 'other tool → no hint');
const arr = [1, 2];
ok(new HintEngine().apply('s1', 'whoami', {}, arr) === arr, 'non-object result untouched');

e = new HintEngine();
e.apply('s1', 'whoami', {}, who([]));
ok(!('hints' in e.apply('s1', 'whoami', {}, who([]))), 'second whoami within cooldown → quiet');
ok(codes(e.apply('s2', 'whoami', {}, who([]))).join() === 'alias_unset', 'cooldown is per agent');
for (let i = 0; i < COOLDOWN - 2; i++) e.apply('s1', 'list_agents', {}, {});
ok(codes(e.apply('s1', 'whoami', {}, who([]))).join() === 'alias_unset', `shown again after ${COOLDOWN} calls`);

// Wired into the server: keyed by CLI session, a throwing rule never fails the call.
const fake = { session: { getAgent: (id) => (id === 'claude-1' ? { agentSessionId: 'sess-A' } : null) } };
r = MCPServer.prototype._withHints.call(fake, 'claude-1', 'whoami', {}, who([]));
ok(codes(r).join() === 'alias_unset' && fake.hints.agents.has('sess-A'), 'server keys hints by agentSessionId');
MCPServer.prototype._withHints.call(fake, 'claude-9', 'whoami', {}, who([]));
ok(fake.hints.agents.has('claude-9'), 'no session id → keyed by seat');
fake.hints = new HintEngine({ rules: [{ code: 'x', tools: null, when: () => { throw new Error('boom'); }, hint: {} }] });
const plain = who([]);
ok(MCPServer.prototype._withHints.call(fake, 'claude-1', 'whoami', {}, plain) === plain, 'throwing rule → result returned as is');

console.log(failed ? `\n${failed} failed` : '\nall ok');
process.exit(failed ? 1 : 0);
