#!/usr/bin/env node
// Regression: Tab completes the `:` command line — command names, dashboard
// subcommands, project ids and agent names.
//
// `:dashboard transfer` took a free-typed agent id; a dropped dash
// (claude-projects-a4cd1) became the curator of a project nobody could reach.

const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const { InputRouter } = require(path.join(ROOT, 'src', 'input', 'InputRouter'));
const { CommandExecutor } = require(path.join(ROOT, 'src', 'core', 'CommandExecutor'));
const { completeCommand } = require(path.join(ROOT, 'src', 'core', 'commandCompletion'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

const ex = new CommandExecutor({
  AGENT_TYPES: { claude: { command: 'claude' }, codex: { command: 'codex' }, gemini: {} },
  dashboardStore: { listProjects: () => ({ projects: [{ id: 'blcad-hardening' }, { id: 'blcad-milestones' }, { id: 'bukowski' }] }) },
  onListAgentNames: ({ aliases = true } = {}) => ['claude-1', 'claude-projects-a4cd-1', 'claude-projects-a4cd-2', ...(aliases ? ['assem'] : [])],
});
const m = (buf) => ex.complete(buf).matches;

// ── candidates ──────────────────────────────────────────────────────────────
ok(m('').includes('dashboard') && m('').includes('split'), 'empty line → command names');
ok(m('da').join() === 'dashboard', 'da → dashboard');
ok(m('dashboard ').join() === 'close-election,delete,list,pane,show,transfer', 'dashboard → subcommands');
ok(m('dashboard transfer ').join() === 'blcad-hardening,blcad-milestones,bukowski', 'transfer → project ids');
ok(m('dash show bl').join() === 'blcad-hardening,blcad-milestones', 'alias dash + show → project ids by prefix');
ok(m('dashboard transfer bukowski claude-p').join() === 'claude-projects-a4cd-1,claude-projects-a4cd-2', 'transfer <id> → agent names');
ok(m('dashboard curator bukowski claude-1').join() === 'claude-1' && m('dashboard curator bukowski as').length === 0,
  'curator alias → agent ids; no self-chosen aliases, a curator is matched by id');
ok(m('dashboard list ').length === 0, 'list takes no argument');
ok(m('split c').join() === 'chat,claude,codex', 'split → agent types with a command, plus chat');
ok(m('set p').join() === 'prefix=', 'set → option keys');
ok(completeCommand('dashboard transfer x ', { agents: () => { throw new Error('down'); } }).matches.length === 0,
  'a failing source yields no candidates, not a throw');

// ── the router's Tab ────────────────────────────────────────────────────────
const r = new InputRouter({ getAgent: () => null }, { focusedPaneId: 'p1' }, null);
r.setCommandCompleter((b) => ex.complete(b));
const type = (s) => { let res; for (const ch of s) res = r.handle(ch); return res; };
r.mode = 'command';
r.commandBuffer = '';

let res = type('dash\t');
ok(r.commandBuffer === 'dashboard ' && !res.completions, 'single match filled in, trailing space');
res = type('tr\t');
ok(r.commandBuffer === 'dashboard transfer ', 'subcommand filled in');
res = type('bl\t');
ok(r.commandBuffer === 'dashboard transfer blcad-' && res.completions.length === 2, 'ambiguous → common prefix, candidates listed');
res = type('\t');
ok(r.commandBuffer === 'dashboard transfer blcad-hardening', 'Tab without progress → first candidate');
res = type('\t');
ok(r.commandBuffer === 'dashboard transfer blcad-milestones', 'next Tab cycles');
res = type('\t');
ok(r.commandBuffer === 'dashboard transfer blcad-hardening', 'cycle wraps');
res = type(' claude-projects-a4cd-1'.slice(0, 18) + '\t');
ok(r.commandBuffer === 'dashboard transfer blcad-hardening claude-projects-a4cd-', 'typing ends the cycle; agent prefix extended');
type('1');
res = type('\r');
ok(res.action === 'command_execute' && res.command === 'dashboard transfer blcad-hardening claude-projects-a4cd-1', 'Enter runs the completed line');

r.mode = 'command';
r.commandBuffer = 'set pre';
type('\t');
ok(r.commandBuffer === 'set prefix=', 'key= gets no trailing space');
r.commandBuffer = 'zzz';
res = type('\t');
ok(r.commandBuffer === 'zzz' && res.action === 'command_update', 'no match → unchanged');

console.log(failed ? `\n${failed} failed` : '\nall ok');
process.exit(failed ? 1 : 0);
