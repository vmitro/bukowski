#!/usr/bin/env node
// Fleet redaction (todo-16): leaked values leave in-memory FIPA state, session
// files, transcripts and the gateway log; neighbours inside longer tokens stay;
// JSON-escaped contexts ("\n1234567") are found; the values are never printed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..', '..');
const { buildMatchers, redactDeep, redactFile } = require(path.join(ROOT, 'src', 'utils', 'redact'));
const { MCPServer } = require(path.join(ROOT, 'src', 'mcp', 'MCPServer'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

const CASE = '7654321';
const ENC = '654987';
const m = buildMatchers([CASE, ENC]);

// Strings: boundaries and escapes.
const o = { a: `Fall ${CASE}, Fall-ID:${ENC}`, b: `x9${CASE} ${CASE}0 hash ab${ENC}cd`, c: `line\n${CASE}\tz`, n: Number(CASE), keep: 42 };
ok(redactDeep(o, m, { dry: true }) === 4 && o.a.includes(CASE), 'dry run counts without changing');
redactDeep(o, m);
ok(o.a === 'Fall [REDACTED], Fall-ID:[REDACTED]', 'whole tokens replaced');
ok(o.b.includes(`x9${CASE}`) && o.b.includes(`${CASE}0`) && o.b.includes(`ab${ENC}cd`), 'value inside a longer token untouched');
ok(o.c === 'line\n[REDACTED]\tz', 'value after a newline/tab (JSON "\\n") found');
ok(o.n === '[REDACTED]' && o.keep === 42, 'bare number equal to a value replaced, others kept');
let threw = false; try { buildMatchers(['abc']); } catch { threw = true; }
ok(threw, 'values under 4 characters refused');

// Files.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redact-smoke-'));
const jf = path.join(dir, 's.json');
fs.writeFileSync(jf, JSON.stringify({ conversations: [{ messages: [{ content: `case ${CASE}` }] }], ts: 17654321000 }, null, 2) + '\n');
fs.chmodSync(jf, 0o600);
const r1 = redactFile(jf, m);
const j = fs.readFileSync(jf, 'utf8');
ok(r1.matches === 1 && r1.written && JSON.parse(j).conversations[0].messages[0].content === "case [REDACTED]" && j.includes('17654321000'), '.json redacted, longer number kept');
ok(j.startsWith('{\n  "conversations"') && (fs.statSync(jf).mode & 0o777) === 0o600, '.json keeps indentation and mode');
const lf = path.join(dir, 't.jsonl');
const keepLine = JSON.stringify({ type: 'x', text: 'nothing here' }, null, 0).replace('{', '{ ');
fs.writeFileSync(lf, [keepLine, JSON.stringify({ message: { content: [{ text: `enc\n${ENC}` }] } }), 'not json ' + CASE, ''].join('\n'));
const r2 = redactFile(lf, m);
const lines = fs.readFileSync(lf, 'utf8').split('\n');
ok(r2.matches === 2 && lines[0] === keepLine && !lines.join('\n').includes(ENC) && lines[2] === 'not json [REDACTED]', '.jsonl: changed lines only, non-JSON line as text');
ok(redactFile(lf, m).matches === 0, 'second pass finds nothing');

// Live instance: conversations, inbox queues and chat copies, then a save event.
const msg = { performative: 'inform', content: `Fall ${CASE}` };
const fake = Object.create(MCPServer.prototype);
require('events').EventEmitter.call(fake);
fake.fipaHub = { conversations: { conversations: new Map([['c1', { messages: [msg] }]]) } };
fake.messageQueues = new Map([['claude-1', [{ content: `queued ${ENC}` }]]]);
fake.session = { getAllAgents: () => [{ messages: [msg, { content: `chat ${CASE}` }], _render() { this.rendered = true; } }] };
let saved = 0; fake.on('fipa:redacted', () => saved++);
const dryR = fake.redactFipa([CASE, ENC], { dry: true });
ok(dryR.conversations === 1 && dryR.queued === 1 && dryR.chat === 1 && !saved && msg.content.includes(CASE), 'live dry run: counts, no change, no save (shared message counted once)');
const liveR = fake.redactFipa([CASE, ENC]);
ok(liveR.saved && saved === 1 && msg.content === 'Fall [REDACTED]', 'live apply redacts and triggers a save');
ok(fake.messageQueues.get('claude-1')[0].content === 'queued [REDACTED]' && fake.session.getAllAgents, 'inbox queue redacted');

// Socket method needs role:redactor.
const replies = [];
fake._sendResult = (s, id, r) => replies.push({ id, r });
fake._sendError = (s, id, code, e) => replies.push({ id, e });
fake._handleRequest(null, {}, { id: 1, method: 'redact', params: { values: [CASE] } });
ok(/role:redactor/.test(replies.at(-1).e || ''), 'redact refused without role:redactor');
fake._handleRequest(null, { redactor: true }, { id: 2, method: 'redact', params: { values: [CASE], dry: true } });
ok(replies.at(-1).r && 'conversations' in replies.at(-1).r, 'redact answered for role:redactor');

// CLI over a fake HOME, no live instances: values never printed.
const home = path.join(dir, 'home');
const sess = path.join(home, '.config', 'bukowski', 'sessions');
const proj = path.join(home, '.claude', 'projects', '-x');
fs.mkdirSync(sess, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
fs.mkdirSync(path.join(home, '.bukowski', 'gateway'), { recursive: true });
fs.writeFileSync(path.join(sess, 'a.json'), JSON.stringify({ conversations: [{ messages: [{ content: CASE }] }] }, null, 2));
fs.writeFileSync(path.join(proj, 'b.jsonl'), JSON.stringify({ text: `x\n${ENC}` }) + '\n');
fs.writeFileSync(path.join(home, '.bukowski', 'gateway', 'log.jsonl'), JSON.stringify({ text: `id ${CASE}` }) + '\n');
const vf = path.join(dir, 'vals.txt');
fs.writeFileSync(vf, `# test\n${CASE}\n${ENC}\n`, { mode: 0o600 });
const cli = (extra) => execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'ops', 'fipa-redact.js'), '--values', vf, '--no-live', ...extra],
  { env: { ...process.env, HOME: home }, encoding: 'utf8' });
const dryOut = cli([]);
ok(/DRY RUN/.test(dryOut) && /3 file\(s\) would change/.test(dryOut) && fs.readFileSync(path.join(sess, 'a.json'), 'utf8').includes(CASE), 'CLI dry run lists 3 files, writes nothing');
const out = cli(['--apply']);
let left = [];
try { left = execFileSync('grep', ['-rlF', '-f', vf, home], { encoding: 'utf8' }).trim().split('\n').filter(Boolean); } catch (e) { if (e.status !== 1) throw e; }
ok(/3 file\(s\) changed/.test(out) && left.length === 0, 'CLI apply: session, transcript, gateway log clean');
ok(/restart bukowski-gateway/.test(out), 'CLI flags the gateway restart');
ok(!dryOut.includes(CASE) && !dryOut.includes(ENC) && !out.includes(CASE) && !out.includes(ENC), 'values never printed');

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : '\nall ok');
process.exit(failed ? 1 : 0);
