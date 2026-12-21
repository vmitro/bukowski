#!/usr/bin/env node
// Regression: a second prefix key beside Ctrl+Space, settable at startup and
// at runtime.
//
// Ctrl+Space sends NUL, the only prefix there was. Android takes Ctrl+Space
// for layout switching on a physical keyboard, so from a phone bukowski had
// no prefix at all. Ctrl+] is now a second one: BUKOWSKI_PREFIX or
// `:set prefix=` changes it, pressing it twice sends it to the agent.

const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const { parsePrefixKey } = require(path.join(ROOT, 'src', 'input', 'prefixKey'));
const { InputRouter } = require(path.join(ROOT, 'src', 'input', 'InputRouter'));
const { CommandExecutor } = require(path.join(ROOT, 'src', 'core', 'CommandExecutor'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

// ── spec parsing ────────────────────────────────────────────────────────────
const key = (s) => parsePrefixKey(s).key;
ok(key('C-]') === '\x1d' && key('^]') === '\x1d' && key('Ctrl+]') === '\x1d', 'C-] / ^] / Ctrl+] → 0x1d');
ok(key('C-b') === '\x02' && key('C-B') === '\x02', 'C-b → 0x02, case-insensitive');
ok(key('C-Space') === '\x00' && key('C-@') === '\x00', 'C-Space / C-@ → NUL');
ok(key('none') === null && key('off') === null, 'none / off → no second prefix');
ok('error' in parsePrefixKey('C-[') && 'error' in parsePrefixKey('x') && 'error' in parsePrefixKey(''),
  'C-[ (Esc), a bare key and empty are refused');

// ── the router ──────────────────────────────────────────────────────────────
const written = [];
const agent = { write: (d) => written.push(d) };
const session = { getAgent: () => agent };
const layout = { focusedPaneId: 'p1', findPane: () => ({ agentId: 'claude-1' }) };
const router = (env) => {
  if (env === undefined) delete process.env.BUKOWSKI_PREFIX;
  else process.env.BUKOWSKI_PREFIX = env;
  return new InputRouter(session, layout, null);
};

let r = router(undefined);
ok(r.handle('\x00').action === 'prefix_activated', 'Ctrl+Space still the prefix');
r.handle('\x1b');
ok(r.handle('\x1d').action === 'prefix_activated', 'Ctrl+] is the default second prefix');
ok(r.handle('n').action === 'mode_change' && r.getMode() === 'normal', 'Ctrl+] n → normal mode, like Ctrl+Space n');
r.handle('\x1b');
r.handle('\x1d');
const twice = r.handle('\x1d');
ok(twice.action === 'passthrough' && written.at(-1) === '\x1d' && !r.prefixActive, 'Ctrl+] twice → the byte reaches the agent');

r = router('C-b');
ok(r.handle('\x02').action === 'prefix_activated', 'BUKOWSKI_PREFIX=C-b at startup');
r.handle('\x1b');
ok(r.handle('\x1d').action === 'passthrough', 'Ctrl+] no longer a prefix then');

r = router('bogus');
ok(r.handle('\x1d').action === 'prefix_activated', 'unparsable BUKOWSKI_PREFIX → default, not none');
r.handle('\x1b');

r = router('none');
ok(r.handle('\x1d').action === 'passthrough' && r.handle('\x00').action === 'prefix_activated',
  'BUKOWSKI_PREFIX=none → Ctrl+Space only');

// ── :set prefix at runtime ──────────────────────────────────────────────────
r = router(undefined);
const status = [];
const ex = new CommandExecutor({ onSetPrefix: (s) => r.setPrefix(s), onShowStatusMessage: (m) => status.push(m) });
ex._set(['prefix=C-a']);
ok(r.handle('\x01').action === 'prefix_activated' && process.env.BUKOWSKI_PREFIX === 'C-a', ':set prefix=C-a applies at once');
r.handle('\x1b');
ex._set(['prefix', 'C-['] );
ok(/^E: bad prefix/.test(status.at(-1)) && r.handle('\x01').action === 'prefix_activated', 'bad :set value reported, old prefix kept');
r.handle('\x1b');
ex._set(['prefix=none']);
ok(r.handle('\x01').action === 'passthrough' && status.at(-1) === 'prefix: Ctrl+Space only', ':set prefix=none');

console.log(failed ? `\n${failed} failed` : '\nall ok');
process.exit(failed ? 1 : 0);
