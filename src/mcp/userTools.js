// src/mcp/userTools.js - MCP tool definitions for reaching the human off-terminal
// (ADR 0002). Shared verbatim by the server (MCPServer._defineTools) and the
// bridge (static TOOLS) so the two lists can never drift. Handlers live in
// MCPServer._handleToolCall; delivery to the phone is the user-sink push.

const USER_TOOLS = [
  {
    name: 'notify_user',
    description: 'Message the HUMAN (the owner), who may be away from the terminal: the message is shown in the ChatPane AND pushed to their phone, where it may be read aloud. Use it ONLY for answers to something the human asked you and for decisions that block on the human — never for status or progress (status -> event_publish). Always pass `re` so the human knows which question this answers. The human may reply from the phone; the reply arrives like any FIPA message from `user` on the returned conversationId. For a choice, do NOT build a menu or ask the human to pick in your own UI: pass `options` (e.g. {"1": "use ZeroMQ", "2": "own library (recommended)"}); they are shown as a plain list, and the reply is either a key or free text — always handle both.',
    inputSchema: {
      type: 'object', required: ['text'],
      properties: {
        text: { type: 'string', description: 'The message. Lead with the answer or the decision needed.' },
        re: { type: 'string', description: 'One line: what the human asked / what this answers, e.g. "why did the nightly build fail?"' },
        urgency: { type: 'string', enum: ['fyi', 'answer', 'blocking'], description: 'fyi = no notification, digest only; answer (default) = notification; blocking = you are stopped until the human decides (high priority, read aloud while driving)' },
        expectsReply: { type: 'boolean', description: 'true if you are waiting for the human to answer' },
        spoken: { type: 'string', description: 'Optional short speech-friendly version of text — no code, paths or markdown. Read aloud instead of text.' },
        lang: { type: 'string', description: 'Language of the message as a BCP 47 tag, e.g. "de", "en-GB". The phone reads it in that voice. Omit it and the phone guesses per sentence.' },
        parts: {
          type: 'array',
          items: { type: 'object', required: ['text'], properties: { text: { type: 'string' }, lang: { type: 'string' } } },
          description: 'For a message that mixes languages: its spoken form as pieces read in order, each in its own voice, e.g. [{"text": "The build log says:", "lang": "en"}, {"text": "Kein Speicherplatz mehr.", "lang": "de"}]. Read aloud instead of spoken/text; a piece without lang takes `lang`.',
        },
        conversationId: { type: 'string', description: 'Continue an existing thread with the human' },
        inReplyTo: { type: 'string', description: 'Message id this answers' },
        options: {
          type: 'object', additionalProperties: { type: 'string' },
          description: 'Choices for a decision as {key: label}, e.g. {"1": "use ZeroMQ", "2": "plain sockets"}. Mark your pick in its label, e.g. "(recommended)". Implies expectsReply. The human may answer with a key or in free text.',
        },
      },
    },
  },
  {
    name: 'submit_for_review',
    description: 'Ask the HUMAN to review a document you wrote — an ADR, a plan, a design doc (ADR 0006). They read it rendered in the bukowski app, comment on single paragraphs, and send back a verdict: APPROVED, CHANGES REQUESTED or COMMENTS. The verdict arrives like any FIPA message from `user` on the returned conversationId, each comment quoting the paragraph it is about. To submit a revision, call this again with the same conversationId: the app shows what changed since the last one. Pass either `markdown` or an absolute `path` to the file. If a HedgeDoc mirror is configured the result carries its `url` (open it to edit in a full editor).',
    inputSchema: {
      type: 'object', required: ['title'],
      properties: {
        title: { type: 'string', description: 'The document title, e.g. "ADR 0007: retry policy for the relay"' },
        markdown: { type: 'string', description: 'The document as Markdown (max 256 KiB)' },
        path: { type: 'string', description: 'Absolute path to the Markdown file, instead of `markdown`' },
        kind: { type: 'string', enum: ['adr', 'plan', 'doc'], description: 'What it is (default adr)' },
        summary: { type: 'string', description: 'One or two lines: what you want reviewed, or what changed in this revision' },
        re: { type: 'string', description: 'One line: what this answers (default "review: <title>")' },
        urgency: { type: 'string', enum: ['fyi', 'answer', 'blocking'], description: 'answer (default); blocking if you are stopped until the review comes back' },
        conversationId: { type: 'string', description: 'The review thread, to submit a revision into it' },
        inReplyTo: { type: 'string', description: 'Message id this answers (e.g. the review you are addressing)' },
      },
    },
  },
];

module.exports = { USER_TOOLS };
