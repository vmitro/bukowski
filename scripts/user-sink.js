#!/usr/bin/env node
/**
 * Minimal user-sink (ADR 0002 Phase 0): attach to one bukowski instance as
 * role:'user-sink', print every message delivered to `user`, and send replies
 * typed on stdin back as the human.
 *
 *   node scripts/user-sink.js            # list live instances
 *   node scripts/user-sink.js <pid|sock> # attach
 *
 * stdin:  <to> <conversationId> <text...>   reply on a thread
 *         . <text...>                       reply to the last message received
 */

const net = require('net');
const readline = require('readline');
const path = require('path');
const { liveInstances } = require(path.join(__dirname, '..', 'src', 'mcp', 'socketDiscovery'));

const arg = process.argv[2];
if (!arg) {
  for (const i of liveInstances()) console.log(`${i.pid}\t${i.cwd}\t${i.socket}`);
  process.exit(0);
}
const sockPath = /^\d+$/.test(arg) ? `/tmp/bukowski-mcp-${arg}.sock` : arg;

let nextId = 1;
let last = null;
const sock = net.createConnection(sockPath);
const send = (method, params) => sock.write(JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }) + '\n');

sock.on('connect', () => send('initialize', { role: 'user-sink' }));
sock.on('error', (e) => { console.error(`sink: ${e.message}`); process.exit(1); });
sock.on('close', () => { console.error('sink: instance closed the connection'); process.exit(0); });

let buf = '';
sock.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let f;
    try { f = JSON.parse(line); } catch { continue; }
    if (f.method === 'notifications/user/message') {
      const p = f.params;
      last = p;
      const where = p.instance?.sessionName || p.instance?.host || '?';
      const tag = [p.urgency, p.expectsReply ? 'expects-reply' : null].filter(Boolean).join(', ');
      console.log(`\n── ${p.from}${p.agentName ? ` (${p.agentName})` : ''} @ ${where}${tag ? ` [${tag}]` : ''}`);
      if (p.re) console.log(`   re: ${p.re}`);
      console.log(p.text);
      if (p.spoken) console.log(`   spoken: ${p.spoken}`);
      console.log(`   reply: ${p.from} ${p.conversationId} <text>   (or: . <text>)`);
    } else if (f.error) {
      console.error(`sink: error ${f.error.message}`);
    } else if (f.id === 1) {
      console.error(`sink: attached to ${sockPath}`);
    } else if (f.result?.conversationId) {
      console.error(`sink: sent on ${f.result.conversationId}`);
    }
  }
});

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  if (t.startsWith('. ')) {
    if (!last) return console.error('sink: nothing received yet');
    return send('user_reply', { to: last.from, conversationId: last.conversationId,
      inReplyTo: last.messageId, text: t.slice(2), via: 'cli' });
  }
  const m = t.match(/^(\S+)\s+(\S+)\s+(.+)$/);
  if (!m) return console.error('sink: <to> <conversationId> <text>  |  . <text>');
  send('user_reply', { to: m[1], conversationId: m[2], text: m[3], via: 'cli' });
});
