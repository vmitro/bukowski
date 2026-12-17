#!/usr/bin/env node
// Regression (ADR 0003 Phase A): an alias follows the agent's SESSION, not its seat.
//
// 2026-12-15: blcad's save was zeroed (bug-40) and rebuilt by hand. The rebuild
// put ASSEM's codex session on seat codex-1; the alias file still said
// place -> codex-1, so PLACE's name (and PLACE's mail) went to ASSEM, with no
// error anywhere. Seats are ephemeral; the session is the identity.
//
// Pure/fast: real MCPServer + real AliasStore + real Agent on a temp root.

const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..', '..');
const { MCPServer } = require(path.join(ROOT, 'src', 'mcp', 'MCPServer'));
const { AliasStore } = require(path.join(ROOT, 'src', 'mcp', 'AliasStore'));
const { Agent } = require(path.join(ROOT, 'src', 'core', 'Agent'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'alias-session-'));
process.env.BUKOWSKI_ALIAS_ROOT = tmpRoot;

function instance(agents) {
  const session = {
    id: 's1',
    getAgent: (id) => agents.find((a) => a.id === id) || null,
    getAllAgents: () => agents,
  };
  const s = new MCPServer(session, null, null, null);
  s.externalAgents = new Map();
  s.messageQueues = new Map();
  return s;
}
const SID_PLACE = '01a10002-0000-7000-8000-00000000000a';
const SID_ASSEM = '01a10002-0000-7000-8000-00000000000b';
function pane(id, sid, source) {
  const a = new Agent({ id, name: 'codex', type: 'codex', command: 'true' });
  if (sid) a.setSessionId(sid, source);
  return a;
}
const storeFile = () => path.join(tmpRoot, fs.readdirSync(tmpRoot).find((f) => f.endsWith('.json')));

console.log('1. a claim records the claimant\'s trusted session (v2)');
const a = instance([pane('codex-1', SID_PLACE, 'fd'), pane('codex-2', SID_ASSEM, 'fd')]);
ok(a._claimAlias('codex-1', 'place').ok, 'PLACE claims on codex-1');
ok(a._claimAlias('codex-2', 'assem').ok, 'ASSEM claims on codex-2');
const disk = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
ok(disk.version === 2, 'store is v2');
ok(disk.claims.place.agentSessionId === SID_PLACE, 'place record carries PLACE\'s session');

console.log('2. restore with permuted seats: names follow sessions');
// The blcad rebuild: ASSEM's session now sits on codex-1, PLACE's on codex-2.
const b = instance([pane('codex-1', SID_ASSEM, 'resumed'), pane('codex-2', SID_PLACE, 'resumed')]);
ok(b._resolveAlias('place') === 'codex-2', 'place routes to the seat running PLACE\'s session');
ok(b._resolveAlias('assem') === 'codex-1', 'assem routes to the seat running ASSEM\'s session');
const disk2 = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
ok(disk2.claims.place.agentId === 'codex-2', 'the seat hint is refreshed on disk');

console.log('3. a session that is not running leaves its name unbound');
const c = instance([pane('codex-1', SID_ASSEM, 'resumed')]);
ok(c._resolveAlias('place') === null, 'PLACE not running: place resolves to nothing');
ok(c._resolveAlias('assem') === 'codex-1', 'while assem still resolves');

console.log('4. a guessed session never carries a name');
const d = instance([pane('codex-1', SID_PLACE, 'guessed')]);
ok(d._resolveAlias('place') === null, 'mtime-guessed id does not rebind place');
const g = d._claimAlias('codex-1', 'guessy');
ok(g.ok, 'a guessed seat may still claim');
ok(JSON.parse(fs.readFileSync(storeFile(), 'utf8')).claims.guessy.agentSessionId === null,
  'but its record is seat-keyed (no untrusted session stamped)');

console.log('5. an alias ends with its session (/clear)');
const p5 = pane('codex-1', SID_PLACE, 'fd');
const e = instance([p5]);
ok(e._resolveAlias('place') === 'codex-1', 'bound while PLACE runs on codex-1');
p5.setSessionId('01a10002-0000-7000-8000-0000000000cc', 'scraped');  // new conversation
ok(e._resolveAlias('place') === null, 'after the session changes, place no longer routes there');
const re = e._claimAlias('codex-1', 'place');
ok(re.ok && re.tookOverStaleClaim, 'the new session may re-claim it, reported as a takeover');

// bug-42: a seat-keyed record binds only when the session now on that seat
// claimed the name itself, as its own transcript proves. Transcripts live
// under HOME; point it at a scratch dir holding fake ones.
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'alias-home-'));
const realHome = process.env.HOME;
process.env.HOME = fakeHome;
const codexDir = path.join(fakeHome, '.codex', 'sessions', '2026', '12', '15');
fs.mkdirSync(codexDir, { recursive: true });
const rollout = (sid, lines) => fs.writeFileSync(
  path.join(codexDir, `rollout-2026-12-15T10-00-00-${sid}.jsonl`), lines.join('\n') + '\n');
const call = (args) => JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed',
  item: { type: 'McpToolCall', server: 'bukowski', tool: 'register_agent', arguments: args } } });
const say = (text) => JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: text } });
// ASSEM claimed "legacy" and "assem2"; PLACE only ever TALKED about "legacy".
rollout(SID_ASSEM, [call({ type: 'codex' }), call({ alias: 'Legacy', type: 'codex' })]);
rollout(SID_PLACE, [say('run register_agent{type:"codex",alias:"legacy"} later'), call({ type: 'codex', alias: 'place' })]);
const v1 = (alias, seat) => ({ agentId: seat, agentType: 'codex', claimedAt: Date.now(), lastSeen: Date.now() });
const tick = () => new Promise((r) => setTimeout(r, 50));

(async () => {
console.log('6. a v1 record never binds by seat alone (bug-42)');
new AliasStore({ cwd: process.cwd() }).save(new Map([['legacy', v1('legacy', 'codex-1')]]));
// The seat now runs PLACE, which never claimed "legacy" (it only mentioned it).
const f = instance([pane('codex-1', SID_PLACE, 'resumed'), pane('codex-2', SID_ASSEM, 'resumed')]);
ok(f._resolveAlias('legacy') === null, 'not bound before its transcript is checked');
await tick();
ok(f._resolveAlias('legacy') === null, 'not bound to a seat whose session never claimed it');
ok(!JSON.parse(fs.readFileSync(storeFile(), 'utf8')).claims.legacy, 'and the false record is dropped from disk');

console.log('7. a v1 record whose seat-holder did claim it upgrades to v2');
new AliasStore({ cwd: process.cwd() }).save(new Map([['legacy', v1('legacy', 'codex-1')]]));
const g7 = instance([pane('codex-1', SID_ASSEM, 'resumed'), pane('codex-2', SID_PLACE, 'resumed')]);
g7._resolveAlias('legacy');
await tick();
ok(g7._resolveAlias('legacy') === 'codex-1', 'bound once ASSEM\'s transcript shows the claim');
ok(JSON.parse(fs.readFileSync(storeFile(), 'utf8')).claims.legacy.agentSessionId === SID_ASSEM,
  'and stamped with ASSEM\'s session');
const g7b = instance([pane('codex-1', SID_PLACE, 'resumed'), pane('codex-2', SID_ASSEM, 'resumed')]);
ok(g7b._resolveAlias('legacy') === 'codex-2', 'from then on it follows the session, not the seat');

console.log('7b. a v1 record on a seat with no trusted session stays unbound');
new AliasStore({ cwd: process.cwd() }).save(new Map([['legacy2', v1('legacy2', 'codex-1')]]));
const h = instance([pane('codex-1', SID_ASSEM, 'guessed')]);
h._resolveAlias('legacy2');
await tick();
ok(h._resolveAlias('legacy2') === null, 'nothing to prove the claim with: unbound');
ok(!!JSON.parse(fs.readFileSync(storeFile(), 'utf8')).claims.legacy2,
  'but the record is kept for a later boot to settle');
const free = h._claimAlias('codex-1', 'legacy2');
ok(free.ok && free.tookOverStaleClaim === 'codex-1', 'and another agent may claim it, reported as a takeover');
process.env.HOME = realHome;
fs.rmSync(fakeHome, { recursive: true, force: true });

console.log('8. provenance survives a save/restore round-trip');
const saved = pane('codex-1', SID_PLACE, 'guessed').toJSON();
const back = Agent.fromJSON(saved);
ok(back.sessionIdSource === 'guessed' && back.identitySessionId === null,
  'a guessed id restores as guessed, not as identity');
ok(Agent.fromJSON(pane('codex-1', SID_PLACE, 'fd').toJSON()).identitySessionId === SID_PLACE,
  'an fd-proven id restores as identity');

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\n${failed === 0 ? 'OK' : 'FAILED'}: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
})();
