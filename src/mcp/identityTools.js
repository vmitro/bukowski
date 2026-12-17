// src/mcp/identityTools.js - MCP tool definition for an agent asking who it is
// (bug-44). Shared verbatim by the server (MCPServer._defineTools) and the
// bridge (static TOOLS) so the two lists can never drift. Handler lives in
// MCPServer._handleToolCall.

const IDENTITY_TOOLS = [
  {
    name: 'whoami',
    description: 'Report who YOU are, as the server routes you — not what your memory or an earlier message says. Returns your seat id, your federated id (the name peers on other boxes use), every name that routes to you, any name of yours that reaches a different agent, your CLI session id and title, and the bukowski instance you run in (host, session, cwd, pid). Seat ids change on restart and after a session is rebuilt by hand; call this after any restart before you tell anyone who you are, and believe it over anything you remember.',
    inputSchema: { type: 'object', properties: {} },
  },
];

module.exports = { IDENTITY_TOOLS };
