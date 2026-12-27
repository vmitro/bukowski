#!/usr/bin/env node
// submit_for_review (ADR 0006): a document goes to the human with its Markdown
// in meta.review, mirrored to HedgeDoc when BUKOWSKI_HEDGEDOC_URL is set, and
// the review still goes out when HedgeDoc is down or not configured.

const http = require('http');
const fs = require('fs');
const os = require('os');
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
fake._sendFipaMessage = (perf, from, to, text, conv, irt, meta) => {
  sent.push({ perf, to, text, conv, meta });
  return { success: true, conversationId: conv || 'c-new' };
};
const call = (args) => fake._handleToolCall('submit_for_review', args, 'claude-1');
const refused = async (args) => { try { await call(args); return false; } catch { return true; } };

(async () => {
  const notes = new Map();
  const hd = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const alias = req.url.replace('/new/', '');
      if (notes.has(alias)) { res.writeHead(409); return res.end(); }
      notes.set(alias, { body, type: req.headers['content-type'] });
      res.writeHead(302, { location: `/${alias}` }); res.end();
    });
  });
  await new Promise((r) => hd.listen(0, '127.0.0.1', r));
  process.env.BUKOWSKI_HEDGEDOC_URL = `http://127.0.0.1:${hd.address().port}/`;

  const md = '# ADR 0007: Retry\n\n## Context\n\nThe relay drops.\n';
  const r = await call({ title: 'ADR 0007: Retry policy', markdown: md, summary: 'first cut' });
  const m = sent.at(-1);
  ok(m.perf === 'inform' && m.to === 'user', 'goes to the user as an inform');
  ok(m.meta.review.markdown === md && m.meta.review.kind === 'adr', 'Markdown and kind ride in meta.review');
  ok(/^adr-0007-retry-policy-[a-z0-9]+$/.test(m.meta.review.alias), `alias is kind-slug-stamp (${m.meta.review.alias})`);
  ok(notes.get(m.meta.review.alias)?.body === md && notes.get(m.meta.review.alias).type === 'text/markdown', 'mirrored to HedgeDoc as Markdown');
  ok(r.url === `http://127.0.0.1:${hd.address().port}/${m.meta.review.alias}` && m.meta.review.url === r.url, 'url returned and carried, no double slash');
  ok(m.meta.expectsReply === true && m.meta.re === 'review: ADR 0007: Retry policy', 'expects a reply, re defaults to the title');
  ok(/Review requested \(ADR\): ADR 0007: Retry policy\nfirst cut\nhttp/.test(m.text), 'text names it, the summary and the link');

  // A revision from a file, into the same thread.
  const f = path.join(os.tmpdir(), `review-smoke-${process.pid}.md`);
  fs.writeFileSync(f, md + '\n## Decision\n\nBack off.\n');
  await call({ title: 'ADR 0007: Retry policy', path: f, kind: 'adr', conversationId: 'c-1' });
  ok(sent.at(-1).conv === 'c-1' && /Back off/.test(sent.at(-1).meta.review.markdown), 'path read, revision threads on conversationId');
  fs.unlinkSync(f);

  // HedgeDoc down: the review still goes, without a link.
  hd.close();
  await call({ title: 'Plan', markdown: 'x', kind: 'plan' });
  ok(sent.at(-1).meta.review.url === null && sent.at(-1).meta.review.alias === null, 'HedgeDoc down → sent without a mirror');
  delete process.env.BUKOWSKI_HEDGEDOC_URL;
  await call({ title: 'Doc', markdown: 'y', kind: 'doc' });
  ok(sent.at(-1).meta.review.url === null, 'no HedgeDoc configured → sent without a mirror');

  ok(await refused({ markdown: 'x' }), 'title required');
  ok(await refused({ title: 't' }), 'markdown or path required');
  ok(await refused({ title: 't', path: 'rel.md' }), 'relative path refused');
  ok(await refused({ title: 't', markdown: 'x', kind: 'essay' }), 'unknown kind refused');
  ok(await refused({ title: 't', markdown: 'x'.repeat(256 * 1024 + 1) }), 'over 256 KiB refused');

  const tool = USER_TOOLS.find((t) => t.name === 'submit_for_review');
  ok(tool && tool.inputSchema.required.join() === 'title', 'advertised to bridge and server');

  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exit(failed ? 1 : 0);
})();
