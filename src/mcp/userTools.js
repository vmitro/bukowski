// src/mcp/userTools.js - MCP tool definitions for reaching the human off-terminal
// (ADR 0002). Shared verbatim by the server (MCPServer._defineTools) and the
// bridge (static TOOLS) so the two lists can never drift. Handlers live in
// MCPServer._handleToolCall; delivery to the phone is the user-sink push.

const USER_TOOLS = [
  {
    name: 'notify_user',
    description: 'Message the HUMAN (the owner), who may be away from the terminal: the message is shown in the ChatPane AND pushed to their phone, where it may be read aloud. Use it ONLY for answers to something the human asked you and for decisions that block on the human — never for status or progress (status -> event_publish). Always pass `re` so the human knows which question this answers. The human may reply from the phone; the reply arrives like any FIPA message from `user` on the returned conversationId.',
    inputSchema: {
      type: 'object', required: ['text'],
      properties: {
        text: { type: 'string', description: 'The message. Lead with the answer or the decision needed.' },
        re: { type: 'string', description: 'One line: what the human asked / what this answers, e.g. "why did the nightly build fail?"' },
        urgency: { type: 'string', enum: ['fyi', 'answer', 'blocking'], description: 'fyi = no notification, digest only; answer (default) = notification; blocking = you are stopped until the human decides (high priority, read aloud while driving)' },
        expectsReply: { type: 'boolean', description: 'true if you are waiting for the human to answer' },
        spoken: { type: 'string', description: 'Optional short speech-friendly version of text — no code, paths or markdown. Read aloud instead of text.' },
        conversationId: { type: 'string', description: 'Continue an existing thread with the human' },
        inReplyTo: { type: 'string', description: 'Message id this answers' },
      },
    },
  },
];

module.exports = { USER_TOOLS };
