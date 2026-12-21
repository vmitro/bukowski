#!/usr/bin/env node
// Regression: notify_user carries choices as `options` (ADR 0002).
//
// Agents asked the human to pick from 1/2/3 in their own terminal menus,
// which no phone or speech surface can show. `options` now travels both as a
// plain list appended to the text (every surface shows it) and structured to
// the sink (the app renders buttons). Replies are a key or free text.

const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const { MCPServer } = require(path.join(ROOT, 'src', 'mcp', 'MCPServer'));
const { USER_TOOLS } = require(path.join(ROOT, 'src', 'mcp', 'userTools'));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

const sent = [];
const fake = Object.create(MCPServer.prototype);
fake._sendFipaMessage = (perf, from, to, text, conv, irt, meta) => { sent.push({ text, meta }); return { ok: true }; };
const call = (args) => fake._handleToolCall('notify_user', args, 'claude-1');

(async () => {
  await call({ text: 'Which transport?', re: 'messaging', spoken: 'Which transport?',
    options: { 1: 'use ZeroMQ', 2: 'roll our own (recommended)', 3: 'plain sockets' } });
  let m = sent.at(-1);
  ok(m.meta.options.map((o) => o.key).join() === '1,2,3', 'object options keep their keys');
  ok(/\n1\) use ZeroMQ\n2\) roll our own \(recommended\)\n3\) plain sockets\n/.test(m.text), 'options appended to text as a plain list');
  ok(/own words/.test(m.text), 'text says free text is fine');
  ok(m.meta.expectsReply === true, 'options imply expectsReply');
  ok(/Options: 1, use ZeroMQ\./.test(m.meta.spoken), 'spoken version reads the options');

  await call({ text: 'Pick', options: ['a', '', 'b'] });
  m = sent.at(-1);
  ok(m.meta.options.map((o) => `${o.key}=${o.label}`).join() === '1=a,3=b', 'array numbered from 1, empty labels dropped');

  await call({ text: 'No choice' });
  m = sent.at(-1);
  ok(!('options' in m.meta) && m.text === 'No choice' && m.meta.expectsReply === false, 'no options → text and meta unchanged');

  let threw = false;
  try { await call({ text: 'x', options: 'ZeroMQ or sockets' }); } catch { threw = true; }
  ok(threw, 'a string for options is refused');

  const schema = USER_TOOLS.find((t) => t.name === 'notify_user').inputSchema.properties.options;
  ok(schema && schema.type === 'object', 'options advertised as an object in the tool schema');

  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exit(failed ? 1 : 0);
})();
