// src/mcp/MCPServer.js - MCP Server for FIPA ACL Agent Communication
// Exposes tools for agents to send/receive structured messages

const EventEmitter = require('events');
const net = require('net');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { hostFromCwd } = require('../utils/host');
const { isPidRunning } = require('./socketDiscovery');
const { resolvePaneAgent, parseStat } = require('../utils/procTree');

/**
 * MCPServer
 *
 * Model Context Protocol server that exposes FIPA ACL tools to agents.
 * Agents can use these tools to:
 * - Send structured messages (REQUEST, INFORM, QUERY, etc.)
 * - List other connected agents
 * - Poll for pending messages
 *
 * Communication is via Unix socket in /tmp/bukowski-mcp-<pid>.sock
 */
const { AliasStore } = require('./AliasStore');
const { buildMatchers, redactDeep } = require('../utils/redact');
const { HintEngine } = require('./Hints');

/**
 * notify_user `options` → [{key, label}] or null. An array is numbered from
 * 1; an object keeps its keys. Empty labels are dropped.
 */
function normalizeOptions(options) {
  if (options === undefined || options === null) return null;
  if (typeof options !== 'object') throw new Error('notify_user options must be an array or an object of key → label');
  const pairs = Array.isArray(options)
    ? options.map((label, i) => [String(i + 1), label])
    : Object.entries(options);
  const out = pairs
    .filter(([, label]) => typeof label === 'string' && label.trim())
    .map(([key, label]) => ({ key: String(key), label: label.trim() }));
  return out.length ? out : null;
}

/** A BCP 47 language tag as the phone's speech engine takes it ("de", "en-GB"). */
const LANG_TAG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
function normalizeLang(lang, what = 'lang') {
  if (lang === undefined || lang === null || lang === '') return null;
  if (typeof lang !== 'string' || !LANG_TAG.test(lang)) {
    throw new Error(`notify_user ${what} must be a language tag like "de" or "en-GB"`);
  }
  return lang;
}

/**
 * notify_user `parts` → [{text, lang?}] or null: the spoken form of a message
 * that mixes languages, read in order, each in its own voice.
 */
function normalizeParts(parts) {
  if (parts === undefined || parts === null) return null;
  if (!Array.isArray(parts)) throw new Error('notify_user parts must be an array of {text, lang}');
  const out = parts
    .filter((p) => p && typeof p.text === 'string' && p.text.trim())
    .map((p) => {
      const lang = normalizeLang(p.lang, 'parts[].lang');
      return lang ? { text: p.text.trim(), lang } : { text: p.text.trim() };
    });
  return out.length ? out : null;
}
const { readSessionTitle, transcriptClaimsAlias } = require('../utils/agentSessions');

const REVIEW_KINDS = ['adr', 'plan', 'doc'];
const USER_REPLY_PERFORMATIVES = ['inform', 'agree', 'refuse'];
const REVIEW_MAX = 256 * 1024;

/**
 * Mirror a document under review to HedgeDoc (ADR 0006) so it has a link the
 * human can open in a full editor. HedgeDoc 1.x only creates notes, so every
 * revision is its own alias. Off when BUKOWSKI_HEDGEDOC_URL is unset; the
 * review itself never depends on it (the Markdown travels with the message).
 */
async function postToHedgeDoc(alias, markdown) {
  const base = (process.env.BUKOWSKI_HEDGEDOC_URL || '').replace(/\/+$/, '');
  if (!base) return null;
  const res = await fetch(`${base}/new/${alias}`, { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'text/markdown' }, body: markdown, signal: AbortSignal.timeout(10000) });
  if (res.status !== 302) throw new Error(`HedgeDoc answered ${res.status} for ${alias}`);
  return `${base}/${alias}`;
}

class MCPServer extends EventEmitter {
  constructor(session, fipaHub, ipcHub, dashboardStore = null) {
    super();

    this.session = session;
    this.fipaHub = fipaHub;
    this.ipcHub = ipcHub;
    // Canonical project-dashboard store (shared ~/.bukowski/dashboard on the
    // box). Present on every instance; reads/writes go straight to the shared
    // files, which the store re-reads per op so federated instances on one box
    // stay consistent. null only if the host opted out.
    this.dashboardStore = dashboardStore;
    if (dashboardStore) dashboardStore.sessionOf = (seat) => this._sessionOnSeat(seat);

    this.server = null;
    this.socketPath = null;
    this.clients = new Map();  // socket -> { agentId, buffer }

    // agentId -> socket for connections that declared role:'channel' at
    // initialize (the channel-only plugin server). notifyNewMessage prefers
    // these so the channel push reaches the connection Claude Code actually
    // loaded as a channel, not the bare tools connection of the same agent.
    this.channelSockets = new Map();

    // Sockets that declared role:'user-sink' at initialize (ADR 0002): an
    // off-terminal surface for the human, e.g. the phone gateway. Every
    // message delivered to `user` is pushed to each of them as
    // notifications/user/message, and they may answer with user_reply.
    this.userSinks = new Set();

    // Agents currently mid-turn (between a UserPromptSubmit and the Stop that
    // ends the turn), reported by the lifecycle hooks via bukowski/turn_state.
    // While an agent is busy its assistant message is open and carries
    // `thinking` blocks that must be re-sent verbatim on every continuation;
    // an out-of-turn <channel> injection there makes Claude Code re-emit that
    // message with an altered thinking block and the API rejects the next
    // request (400 "thinking ... blocks in the latest assistant message cannot
    // be modified"). So notifyNewMessage suppresses the channel PUSH for busy
    // agents and lets the boundary hooks (Stop) deliver instead.
    this.busyAgents = new Set();

    // Sliding-window backstop against a STUCK busy flag. busyAgents is cleared
    // by the Stop hook's best-effort markIdle (stop.js, 800ms timeout, swallowed
    // catch). If that RPC times out, or the agent finishes a turn and then sits
    // idle waiting on FIPA (no further Stop fires to clear it), the flag stays
    // set and live channel pushes are suppressed forever for a genuinely-idle
    // agent — the exact "never learns until it idles" symptom. We stamp the last
    // activity time per busy agent and treat the flag as stale after BUSY_TTL_MS
    // of silence. The window slides on every tool call (see tools/call), so a
    // genuinely-running turn (which keeps making tool calls) never expires; only
    // a truly silent agent does, and an idle agent is exactly the one it is safe
    // to push to.
    this.busyTouched = new Map();  // agentId -> last activity ms (only while busy)
    this.busyTtlMs = parseInt(process.env.BUKOWSKI_BUSY_TTL_MS, 10) || 300000; // 5 min

    // Define available tools
    this.tools = this._defineTools();

    // Message queues per agent (for polling)
    this.messageQueues = new Map();  // agentId -> [{...message}]

    // External agents registered via bridge
    // Map: agentId -> { type, registeredAt, socket }
    this.externalAgents = new Map();

    // Counter for generating unique agent IDs
    this.agentCounters = new Map();  // type -> count
    // Stable identity for external bridges across reconnects: <type,host,bridge
    // pid> -> the id already assigned to it. See _assignAgentId.
    this.externalAgentKeys = new Map();
    // One external CLI runs two bridges — tools and the channel plugin — as
    // siblings. <type,host,parent pid> -> { agentId, roles } lets the second
    // role join the first one's seat instead of minting another (bug-43).
    this.externalOwners = new Map();
    // Self-chosen addressable names: alias -> agentId. The only identity on
    // this box that an agent controls and that survives its seat changing.
    // See _claimAlias.
    this.agentAliases = new Map();
    // Durable half of the above, scoped to this instance (cwd-keyed). Claims
    // loaded from disk are RECORDS, not bindings: nothing resolves to one
    // until the agent it names exists again, so a stale claim cannot shadow a
    // live agent. Promoted into agentAliases by _rebindPersisted.
    this.aliasStore = new AliasStore();
    this.persistedAliases = this.aliasStore.load();
    // Agents that asked not to be interrupted. See setNotifications: the
    // MAIL still arrives, only the poking stops.
    this.mutedAgents = new Set();

    // Federation hub, attached by the host process once it's running.
    // Used so `list_agents` can also surface remote agents reachable
    // through other bukowski instances.
    this.federationHub = null;

    // Coordination-event bus (subscribeable facts, separate from FIPA — never
    // touches the message queues or stop-hook). In-process; the host may wire
    // federation forwarding onto its 'published' signal.
    const { EventBus } = require('../events/EventBus');
    this.eventBus = new EventBus();
    // Courtesy wake: when a subscriber's event queue goes empty→non-empty,
    // push a non-blocking channel nudge so an idle agent calls event_poll
    // without waiting for its next turn. Reuses the FIPA channel-push path but
    // carries no payload and marks nothing delivered — event_poll stays the
    // delivery contract; this only shortens latency for idle subscribers.
    this.eventBus.on('wake', ({ agentId, topic }) => this.notifyNewEvent(agentId, topic));
  }

  /**
   * Attach the federation hub so list_agents includes remote peers.
   * Idempotent; pass null to detach.
   */
  attachFederation(hub) {
    this.federationHub = hub || null;
  }

  /**
   * Define the FIPA tools available via MCP
   */
  _defineTools() {
    return [
      {
        name: 'fipa_request',
        description: 'Send a REQUEST performative to another agent asking them to perform an action',
        inputSchema: {
          type: 'object',
          required: ['to', 'action'],
          properties: {
            to: { type: 'string', description: 'Target agent ID, or a name the agent claimed for itself (register_agent alias) — PREFER the claimed name: a seat id like codex-projects-4 changes on every instance restart, daemon bounce and /clear, a claimed name does not. Session agents are claude-1/codex-1; an external client is named after its cwd, a claude REPL in ~/azra being claude-azra-1. Use list_agents to discover and never cache a seat id.' },
            action: { type: 'string', description: 'The action to request the agent perform' },
            conversationId: { type: 'string', description: 'Optional conversation ID to reply in existing conversation' }
          }
        }
      },
      {
        name: 'fipa_inform',
        description: 'Send an INFORM performative to share information with another agent',
        inputSchema: {
          type: 'object',
          required: ['to', 'content'],
          properties: {
            to: { type: 'string', description: 'Target agent ID, or a name the agent claimed for itself (register_agent alias) — PREFER the claimed name: a seat id like codex-projects-4 changes on every instance restart, daemon bounce and /clear, a claimed name does not. Session agents are claude-1/codex-1; an external client is named after its cwd, a claude REPL in ~/azra being claude-azra-1. Use list_agents to discover and never cache a seat id.' },
            content: { type: 'string', description: 'The information to share' },
            conversationId: { type: 'string', description: 'Optional conversation ID to reply in existing conversation' }
          }
        }
      },
      {
        name: 'fipa_query_if',
        description: 'Send a QUERY-IF performative to ask another agent a yes/no question',
        inputSchema: {
          type: 'object',
          required: ['to', 'proposition'],
          properties: {
            to: { type: 'string', description: 'Target agent ID, or a name the agent claimed for itself (register_agent alias) — PREFER the claimed name: a seat id like codex-projects-4 changes on every instance restart, daemon bounce and /clear, a claimed name does not. Session agents are claude-1/codex-1; an external client is named after its cwd, a claude REPL in ~/azra being claude-azra-1. Use list_agents to discover and never cache a seat id.' },
            proposition: { type: 'string', description: 'The yes/no question to ask. (Named per FIPA, not "content" — but you may pass it as "content" too.)' },
            conversationId: { type: 'string', description: 'Optional conversation ID to reply in existing conversation' }
          }
        }
      },
      {
        name: 'fipa_query_ref',
        description: 'Send a QUERY-REF performative to ask another agent for specific information',
        inputSchema: {
          type: 'object',
          required: ['to', 'reference'],
          properties: {
            to: { type: 'string', description: 'Target agent ID, or a name the agent claimed for itself (register_agent alias) — PREFER the claimed name: a seat id like codex-projects-4 changes on every instance restart, daemon bounce and /clear, a claimed name does not. Session agents are claude-1/codex-1; an external client is named after its cwd, a claude REPL in ~/azra being claude-azra-1. Use list_agents to discover and never cache a seat id.' },
            reference: { type: 'string', description: 'Description of the information requested. (Named per FIPA, not "content" — but you may pass it as "content" too.)' },
            conversationId: { type: 'string', description: 'Optional conversation ID to reply in existing conversation' }
          }
        }
      },
      {
        name: 'fipa_cfp',
        description: 'Send a Call For Proposals (CFP) to all other agents',
        inputSchema: {
          type: 'object',
          required: ['task'],
          properties: {
            task: { type: 'string', description: 'The task to request proposals for' },
            deadline: { type: 'string', description: 'Optional deadline for proposals' }
          }
        }
      },
      {
        name: 'fipa_propose',
        description: 'Send a PROPOSE performative in response to a CFP',
        inputSchema: {
          type: 'object',
          required: ['to', 'proposal'],
          properties: {
            to: { type: 'string', description: 'Target agent ID, usually the CFP sender; a claimed name works too and is stabler than a seat id' },
            proposal: { type: 'string', description: 'Your proposal details' },
            conversationId: { type: 'string', description: 'The conversation ID from the CFP' }
          }
        }
      },
      {
        name: 'fipa_agree',
        description: 'Send an AGREE performative to accept a request. Pass `content` to say what you are agreeing to do — a bare agree reads as silence.',
        inputSchema: {
          type: 'object',
          required: ['to', 'conversationId'],
          properties: {
            to: { type: 'string', description: 'Target agent ID, or a name the agent claimed for itself (register_agent alias) — PREFER the claimed name: a seat id like codex-projects-4 changes on every instance restart, daemon bounce and /clear, a claimed name does not. Session agents are claude-1/codex-1; an external client is named after its cwd, a claude REPL in ~/azra being claude-azra-1. Use list_agents to discover and never cache a seat id.' },
            content: { type: 'string', description: 'What you are agreeing to, in your own words (optional but strongly preferred)' },
            conversationId: { type: 'string', description: 'The conversation ID to agree to (required: an agree with no thread is an agree to nothing)' },
            inReplyTo: { type: 'string', description: 'Message id this answers, to link the reply to the exact message' }
          }
        }
      },
      {
        name: 'fipa_refuse',
        description: 'Send a REFUSE performative to decline a request',
        inputSchema: {
          type: 'object',
          required: ['to', 'reason'],
          properties: {
            to: { type: 'string', description: 'Target agent ID, or a name the agent claimed for itself (register_agent alias) — PREFER the claimed name: a seat id like codex-projects-4 changes on every instance restart, daemon bounce and /clear, a claimed name does not. Session agents are claude-1/codex-1; an external client is named after its cwd, a claude REPL in ~/azra being claude-azra-1. Use list_agents to discover and never cache a seat id.' },
            reason: { type: 'string', description: 'Reason for refusal' },
            conversationId: { type: 'string', description: 'The conversation ID to refuse' }
          }
        }
      },
      {
        name: 'list_agents',
        description: 'List every addressable agent: local session agents, external bridge clients, and federated peers. Address an agent by any name in its `aliases` — self-chosen names (register_agent alias) come first and are the stable way to reach it — or by its `id`, which for an external client changes whenever its bridge restarts. A session agent also answers to its federated `claude-<host>-N` form. A federated entry carries `kind`: "pane" reaches its SCREEN (and, on a codex box without pane binding, a queue nothing drains), "seat" reaches the queue its tools poll (but raises no notification for codex), "room" is a chat room with no per-agent queue; null means the owning box is too old to say, so do not assume. Anything not listed here is not routable. Your own row carries `self: true` (whoami gives the full picture).',
        inputSchema: {
          type: 'object',
          properties: {}
        }
      },
      {
        name: 'get_pending_messages',
        description: 'Get pending FIPA messages for this agent',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Maximum number of messages to return (default: 10)' }
          }
        }
      },
      {
        name: 'get_conversations',
        description: 'Get active FIPA conversations this agent is part of',
        inputSchema: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['active', 'completed', 'all'], description: 'Filter by status' }
          }
        }
      },
      {
        name: 'set_notifications',
        description: 'Turn your own delivery notifications on or off. Muting suppresses only the INTERRUPTIONS — the channel push and the PTY nudge — while messages keep arriving in your queue, so get_pending_messages still returns everything you missed. Use it when a long build or review should not be interrupted; the change is published on the event bus as agent:<id>:notifications so peers can see you are quiet rather than guess it from silence.',
        inputSchema: {
          type: 'object',
          required: ['enabled'],
          properties: {
            enabled: { type: 'boolean', description: 'false to go quiet, true to resume being notified' }
          }
        }
      },
      {
        name: 'register_agent',
        description: 'Report the identity this connection was assigned at its bridge handshake, '
          + 'and optionally claim a NAME for yourself. The seat id (codex-projects-4) changes on '
          + 'every instance restart, daemon bounce and /clear; a claimed alias does not, so '
          + 'announce the alias and let others address that. A claim PERSISTS across this '
          + 'instance being respawned (scoped to this instance, dropped after 14 days unused), '
          + 'so the name survives the restart that churns your seat id; pass alias:null to give '
          + 'it back. A name reserved by an agent that is no longer running is reassigned to you '
          + 'with a warning, since a live claimant always beats a stale record. Returns the seat, every name that '
          + 'routes to you, and a warning for any name of yours that resolves to a different '
          + 'agent. Does NOT create an identity — the bridge is assigned one during initialize.',
        inputSchema: {
          type: 'object',
          required: ['type'],
          properties: {
            type: { type: 'string', description: 'Agent type (claude, codex, gemini, unknown)' },
            alias: {
              type: 'string',
              description: 'Claim this name for yourself (2-32 chars, [a-z][a-z0-9_-]*), e.g. '
                + '"assem". Refused if another live agent holds it, if it is an existing agent id, '
                + 'or if it looks like a generated id. Re-claiming replaces your previous name.'
            }
          }
        }
      },
      ...require('./dashboardTools').DASHBOARD_TOOLS,
      ...require('./eventTools').EVENT_TOOLS,
      ...require('./userTools').USER_TOOLS,
      ...require('./identityTools').IDENTITY_TOOLS
    ];
  }

  /**
   * Get tools list with dynamic pending message count for agent
   * @private
   */
  _getToolsForAgent(agentId) {
    const pendingCount = (this.messageQueues.get(agentId) || []).length;

    // Return tools with dynamic description for get_pending_messages
    return this.tools.map(tool => {
      if (tool.name === 'get_pending_messages' && pendingCount > 0) {
        return {
          ...tool,
          description: `Get pending FIPA messages for this agent (${pendingCount} pending)`
        };
      }
      return tool;
    });
  }

  /**
   * Get socket path for this server
   */
  getSocketPath() {
    return this.socketPath;
  }

  /**
   * Start the MCP server
   */
  async start() {
    // Create socket path
    this.socketPath = path.join('/tmp', `bukowski-mcp-${process.pid}.sock`);

    // Remove existing socket file if present
    try {
      fs.unlinkSync(this.socketPath);
    } catch (err) {
      // Ignore - file may not exist
    }

    return new Promise((resolve, reject) => {
      this.server = net.createServer((socket) => {
        this._handleConnection(socket);
      });

      this.server.on('error', (err) => {
        this.emit('error', err);
        reject(err);
      });

      this.server.listen(this.socketPath, () => {
        // Make socket accessible
        try {
          fs.chmodSync(this.socketPath, 0o666);
        } catch (err) {
          // Ignore chmod errors
        }
        this.emit('listening', this.socketPath);
        resolve(this.socketPath);
      });
    });
  }

  /**
   * Stop the MCP server
   */
  stop() {
    if (this.server) {
      // Close all client connections
      for (const [socket] of this.clients) {
        socket.destroy();
      }
      this.clients.clear();

      this.server.close();
      this.server = null;

      // Clean up socket file
      try {
        fs.unlinkSync(this.socketPath);
      } catch (err) {
        // Ignore
      }
    }
  }

  /**
   * Handle a new client connection
   * @private
   */
  _handleConnection(socket) {
    const clientState = {
      agentId: null,
      buffer: ''
    };
    this.clients.set(socket, clientState);

    socket.on('data', (data) => {
      clientState.buffer += data.toString();
      this._processBuffer(socket, clientState);
    });

    socket.on('close', () => {
      this.clients.delete(socket);
    });

    socket.on('error', (err) => {
      this.emit('client_error', err);
      this.clients.delete(socket);
    });
  }

  /**
   * Process incoming data buffer for JSON-RPC messages
   * @private
   */
  _processBuffer(socket, clientState) {
    // Simple newline-delimited JSON
    const lines = clientState.buffer.split('\n');
    clientState.buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;

      try {
        const request = JSON.parse(line);
        this._handleRequest(socket, clientState, request);
      } catch (err) {
        this._sendError(socket, null, -32700, 'Parse error');
      }
    }
  }

  /**
   * Handle a JSON-RPC request
   * @private
   */
  async _handleRequest(socket, clientState, request) {
    const { id, method, params } = request;

    // Handle MCP protocol methods
    switch (method) {
      case 'initialize': {
        // Agent identifies itself
        // Priority: agentId > ppid match > agentType (external) > null
        let assignedId = null;

        // A claimed id (--agent-id, or BUKOWSKI_AGENT_ID) is taken only if it
        // names a pane of THIS session, and containment beats it: an env can
        // be inherited by a pre-warmed spare that serves another pane or
        // another instance (bug-22), so a claim for a pane we do not have, or
        // from inside a different pane, is a rumour, not an identity.
        const claimed = params?.agentId && this.session?.getAgent?.(params.agentId) ? params.agentId : null;
        if (params?.agentId && !claimed) {
          this.emit('agent:claim_rejected', { agentId: params.agentId, reason: 'no such pane', bug: 'bug-22' });
        }
        if (params?.pid || params?.ancestorPids?.length) {
          // Match this connection to the pane it runs inside. The walk is done
          // HERE, from /proc, rather than trusting the ancestor list the client
          // computed: the client's own walk started above its pid, stopped at
          // the first unreadable entry and capped at depth 10, so it missed
          // often — and a miss fell through to cwd naming, giving one process a
          // second unrelated identity (bug-16). Containment is the only
          // evidence accepted: a shared session or terminal would absorb an
          // unrelated REPL sitting in the same shell into the pane.
          const hit = resolvePaneAgent(this.session.getAllAgents(), {
            pid: params.pid,
            claimedPids: params.ancestorPids,
          });
          if (hit) {
            assignedId = hit.agent.id;
            this.emit('agent:pane_matched', { agentId: hit.agent.id, via: hit.via });
            if (claimed && claimed !== hit.agent.id) {
              this.emit('agent:claim_rejected', { agentId: claimed, reason: `runs inside ${hit.agent.id}`, bug: 'bug-22' });
            }
          }
        }
        // Outside every pane tree is normal for a claim: codex's bridge is a
        // child of the shared app-server daemon, which is why it is handed
        // --agent-id in the first place.
        if (!assignedId && claimed) assignedId = claimed;

        if (!assignedId && params?.agentType) {
          // External agent via bridge - assign a unique ID. Host segment comes
          // from the bridge's cwd basename so a claude REPL in ~/azra shows up
          // as claude-azra-1; legacy bridges with no cwd land as claude-ext-1.
          assignedId = this._assignAgentId(params.agentType, socket, params.cwd, params.pid, params.role);
        }

        clientState.agentId = assignedId;

        // A role:'channel' connection (the channel-only plugin server) is where
        // channel pushes for this agent must go. Track it separately and clean
        // up on close so a reconnect re-registers fresh.
        if (params?.role === 'channel' && assignedId) {
          this.channelSockets.set(assignedId, socket);
          socket.once('close', () => {
            if (this.channelSockets.get(assignedId) === socket) {
              this.channelSockets.delete(assignedId);
            }
          });
        }

        if (params?.role === 'redactor') clientState.redactor = true;

        if (params?.role === 'user-sink') {
          clientState.userSink = true;
          this.userSinks.add(socket);
          socket.once('close', () => this.userSinks.delete(socket));
        }

        this._sendResult(socket, id, {
          protocolVersion: '2024-11-05',
          // experimental['claude/channel'] advertises Claude Code "channels":
          // it lets us push notifications/claude/channel events that the client
          // injects out-of-turn (a <channel> block), waking the agent without a
          // PTY keystroke. A direct socket client sees this; the bridge declares
          // it again on its own initialize since that is what Claude Code reads.
          capabilities: {
            tools: { listChanged: true },
            experimental: { 'claude/channel': {} }
          },
          serverInfo: { name: 'bukowski-mcp', version: '1.0.0' },
          assignedAgentId: assignedId
        });
        break;
      }

      case 'user_reply': {
        // The human answering from off-terminal (ADR 0002). Sent as `user`
        // through the same FIPAHub path ChatAgent uses, so the agent cannot
        // tell it from a reply typed into the ChatPane.
        if (!clientState.userSink) {
          this._sendError(socket, id, -32600, 'user_reply requires role:user-sink');
          break;
        }
        try {
          if (typeof params?.to !== 'string' || !params.to) throw new Error('user_reply requires to');
          if (typeof params?.text !== 'string' || !params.text) throw new Error('user_reply requires text');
          // The asker's conversation, if the sink carried it back, beats the
          // seat: a seat id changes on restart and may be someone else's by
          // the time the human answers (bug-51, ADR 0003).
          const to = this._agentBySession(params.agentSessionId) || params.to;
          // Reactions (thumbs, emoji) and yes/no answers. A yes/no to a
          // query-if goes back as agree/refuse; a reaction rides in
          // meta.reaction and, unless it answers a question, is quiet: queued
          // for the agent's next drain without waking it or blocking its stop.
          const performative = USER_REPLY_PERFORMATIVES.includes(params.performative) ? params.performative : 'inform';
          const meta = { via: params.via || 'sink' };
          if (typeof params.reaction === 'string' && params.reaction.trim()) {
            meta.reaction = { emoji: params.reaction.trim().slice(0, 16), on: params.inReplyTo || null };
          }
          if (params.quiet === true) meta.quiet = true;
          const result = this._sendFipaMessage(
            performative, 'user', to, params.text,
            params.conversationId || null, params.inReplyTo || null,
            meta
          );
          this._sendResult(socket, id, result);
        } catch (err) {
          this._sendError(socket, id, -32000, err.message);
        }
        break;
      }

      case 'redact': {
        // Fleet redaction (todo-16): scripts/ops/fipa-redact.js connects as
        // role:'redactor' and asks every live instance to replace leaked values
        // in its in-memory FIPA state, then save. Editing the session file alone
        // is not enough: the next autosave writes the old bodies back.
        if (!clientState.redactor) {
          this._sendError(socket, id, -32600, 'redact requires role:redactor');
          break;
        }
        try {
          this._sendResult(socket, id, this.redactFipa(params?.values, { dry: !!params?.dry }));
        } catch (err) {
          this._sendError(socket, id, -32000, err.message);
        }
        break;
      }

      case 'tools/list':
        this._sendResult(socket, id, { tools: this._getToolsForAgent(clientState.agentId) });
        break;

      case 'tools/call':
        try {
          // Use clientState.agentId, or fallback to _callerAgentId from bridge
          const callerAgentId = clientState.agentId || params.arguments?._callerAgentId || 'unknown';
          // A tool call is proof the turn is still active — slide the busy
          // window so a long-but-active turn never trips the stale-busy TTL.
          this._touchBusy(callerAgentId);
          let result = await this._handleToolCall(
            params.name,
            params.arguments,
            callerAgentId
          );
          result = this._withHints(callerAgentId, params.name, params.arguments, result);
          this._sendResult(socket, id, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
          });
        } catch (err) {
          this._sendError(socket, id, -32000, err.message);
        }
        break;

      case 'bukowski/turn_state': {
        // Lifecycle signal from the hooks: UserPromptSubmit reports 'busy' (a
        // turn just opened), Stop reports 'idle' (the turn closed). We use this
        // ONLY to decide whether it is safe to push an out-of-turn <channel>
        // block (see notifyNewMessage / busyAgents). Not an MCP tool.
        const tId = params?.agentId || clientState.agentId;
        if (tId) {
          if (params?.state === 'busy') {
            this.busyAgents.add(tId);
            this.busyTouched.set(tId, Date.now());
          } else {
            this.busyAgents.delete(tId);
            this.busyTouched.delete(tId);
            // The turn just closed. Any message that arrived WHILE this agent
            // was busy was suppressed by notifyNewMessage and never re-pushed —
            // and if the agent now sits idle waiting on FIPA, no further turn
            // boundary fires to surface it. Re-push anything still undelivered
            // now that the busy gate is clear, so an idle recipient gets the
            // live <channel> block instead of waiting for an unrelated turn.
            this._flushPendingPushes(tId);
            // Same for coordination events: a wake that fired mid-turn was
            // suppressed by notifyNewEvent's busy gate, and EventBus only
            // re-wakes on a fresh publish — a quiet topic would leave the
            // queue silent. Re-nudge now that the busy gate is clear.
            this._flushPendingEventNudges(tId);
          }
        }
        this._sendResult(socket, id, { ok: true, busy: tId ? this.busyAgents.has(tId) : false });
        break;
      }

      case 'bukowski/peek_messages': {
        // Non-consuming peek used by sideband channels (e.g. the Claude Code
        // UserPromptSubmit hook). Caller may pass an explicit agentId; we
        // fall back to the client's own identity. Not exposed as an MCP tool.
        const targetId = params?.agentId || clientState.agentId;
        const queue = (targetId && this.messageQueues.get(targetId)) || [];
        // Skip entries already injected via the channel push (the agent saw them
        // inline as a <channel> block) so the hooks don't re-surface and
        // double-deliver. This relies on the channel being reliable — it is on
        // the dangerous-flag path (one connection that actually injects). If a
        // push didn't land (dead connection) the entry stays unmarked and the
        // hook still delivers it; get_pending_messages always returns everything.
        // Quiet messages (reactions) do not block a stop or prompt a drain.
        const visible = queue.filter((m) => !m._channelDelivered && !m._meta?.quiet);
        const limit = Math.max(1, Math.min(20, params?.limit || 5));
        const previews = visible.slice(0, limit).map((m) => {
          let excerpt = '';
          if (typeof m.content === 'string') {
            excerpt = m.content.length > 160 ? m.content.slice(0, 160) + '…' : m.content;
          } else if (m.content != null) {
            try { excerpt = JSON.stringify(m.content).slice(0, 160); } catch { excerpt = ''; }
          }
          return {
            sender: m.sender?.name || null,
            performative: m.performative || null,
            excerpt
          };
        });
        this._sendResult(socket, id, { count: visible.length, previews });
        break;
      }

      case 'bukowski/peek_events': {
        // Non-consuming event-queue peek for the Stop hook. Events NEVER block
        // a stop on their own (load-bearing contract, see EventBus header) —
        // the hook only appends this count to a reason when a FIPA block is
        // already firing, so the agent learns about pending events for free.
        const targetId = params?.agentId || clientState.agentId;
        const fedId = this.federationHub?.federatedIdFor?.(targetId) || targetId;
        const q = this.eventBus?.queues?.get(fedId);
        const events = q?.events || [];
        const topics = [...new Set(events.map((e) => e.topic))].slice(0, 5);
        this._sendResult(socket, id, { count: events.length, topics });
        break;
      }

      case 'bukowski/peek_unannounced_messages':
      case 'bukowski/peek_unannounced_requests': {
        // Atomic read+mark formerly used by the Claude Code PostToolUse hook to
        // deliver mid-turn interrupts. That hook is no longer registered — it
        // modified the open assistant turn's thinking blocks and tripped API 400
        // "`thinking` blocks ... cannot be modified" under interleaved thinking
        // (see mcp/hooks/posttool-use.js). Delivery is now Stop/UserPromptSubmit
        // only, both via peek_messages at turn boundaries. This method (and its
        // legacy `_requests` alias) is retained as a harmless no-op endpoint so a
        // stale hook binary still running with the old --settings doesn't error;
        // the `_midTurnAnnounced` dedupe flag is no longer consulted elsewhere.
        const targetId = params?.agentId || clientState.agentId;
        const queue = (targetId && this.messageQueues.get(targetId)) || [];
        const limit = Math.max(1, Math.min(10, params?.limit || 5));
        const matches = [];
        for (const m of queue) {
          if (m._midTurnAnnounced) continue;
          m._midTurnAnnounced = true;
          let excerpt = '';
          if (typeof m.content === 'string') {
            excerpt = m.content.length > 200 ? m.content.slice(0, 200) + '…' : m.content;
          } else if (m.content != null) {
            try { excerpt = JSON.stringify(m.content).slice(0, 200); } catch { excerpt = ''; }
          }
          matches.push({
            sender: m.sender?.name || null,
            performative: m.performative || 'inform',
            excerpt
          });
          if (matches.length >= limit) break;
        }
        this._sendResult(socket, id, { count: matches.length, previews: matches });
        break;
      }

      default:
        this._sendError(socket, id, -32601, 'Method not found');
    }
  }

  /**
   * Handle a tool call from an agent
   * @param {string} toolName
   * @param {Object} args
   * @param {string} callerAgentId
   */
  async _handleToolCall(toolName, args, callerAgentId) {
    // Ensure required content-bearing args are non-empty strings. Some MCP clients
    // skip schema validation, and a missing arg used to crash the host process when
    // it reached formatFIPAForPTY in multi.js.
    const requireString = (field) => {
      const v = args?.[field];
      if (typeof v !== 'string' || v.length === 0) {
        throw new Error(`${toolName} requires a non-empty string "${field}" argument`);
      }
    };
    // Resolve a performative's payload slot, accepting `content` as a universal
    // alias. FIPA names each slot distinctly per the spec (action / proposition
    // / reference / proposal / reason / task), but muscle-memory and codegen
    // reach for `content` — so {to, content} passed to fipa_query_ref used to
    // silently omit the required field and hard-fail (orbis-mock-1 report).
    // Canonical field wins when both are present; `content` only fills a gap.
    const payload = (field) => {
      let v = args?.[field];
      if ((typeof v !== 'string' || v.length === 0) &&
          field !== 'content' &&
          typeof args?.content === 'string' && args.content.length > 0) {
        v = args.content;
      }
      if (typeof v !== 'string' || v.length === 0) {
        throw new Error(`${toolName} requires a non-empty string "${field}" argument (you may also pass it as "content")`);
      }
      return v;
    };

    // Accept snake_case spellings of the camelCase argument names. The schemas
    // here are camelCase, but agents and codegen reach for snake_case
    // constantly, and an unrecognized key was simply dropped in silence. For
    // conversationId that silence was expensive: a reply passed as
    // `conversation_id` threaded onto nothing, so _sendFipaMessage minted a
    // fresh conversation and the answer surfaced to the peer as an unrelated
    // new thread (claude-meddaemon-1 report, 2026-09-26).
    const SNAKE_ALIASES = {
      conversation_id: 'conversationId', in_reply_to: 'inReplyTo',
      project_id: 'projectId', entry_id: 'entryId', to_repo: 'toRepo',
      agent_id: 'agentId', to_category: 'toCategory', since_rev: 'sinceRev',
    };
    if (args && typeof args === 'object') {
      for (const [snake, camel] of Object.entries(SNAKE_ALIASES)) {
        if (args[snake] !== undefined && args[camel] === undefined) args[camel] = args[snake];
      }
    }

    if (toolName.startsWith('dashboard_') && this.dashboardStore) this._bindDashboardIdentity(callerAgentId);

    switch (toolName) {
      case 'fipa_request':
        requireString('to');
        return this._sendFipaMessage('request', callerAgentId, args.to, payload('action'), args.conversationId, args.inReplyTo);

      case 'fipa_inform':
        requireString('to');
        return this._sendFipaMessage('inform', callerAgentId, args.to, payload('content'), args.conversationId, args.inReplyTo);

      case 'fipa_query_if':
        requireString('to');
        return this._sendFipaMessage('query-if', callerAgentId, args.to, payload('proposition'), args.conversationId, args.inReplyTo);

      case 'fipa_query_ref':
        requireString('to');
        return this._sendFipaMessage('query-ref', callerAgentId, args.to, payload('reference'), args.conversationId, args.inReplyTo);

      case 'fipa_cfp': {
        const task = payload('task');
        const localRecipients = this.session.getAllAgents()
          .filter(a => a.id !== callerAgentId && a.type !== 'chat')
          .map(a => a.id);
        const externalRecipients = Array.from(this.externalAgents.keys())
          .filter(id => id !== callerAgentId);
        const federatedRecipients = this.federationHub?.remoteAgents
          ? Array.from(this.federationHub.remoteAgents.keys())
          : [];
        const recipients = [...localRecipients, ...externalRecipients, ...federatedRecipients];
        return this.fipaHub.cfp(callerAgentId, recipients, {
          task,
          deadline: args.deadline
        });
      }

      case 'fipa_propose':
        requireString('to');
        return this._sendFipaMessage('propose', callerAgentId, args.to, payload('proposal'), args.conversationId, args.inReplyTo);

      case 'fipa_agree':
        requireString('to');
        // content was hardcoded null here, and the schema declared no content
        // property at all — an agree could never carry text, so an acceptance
        // reached its recipient as an empty message indistinguishable from
        // silence. FIPAHub.agree has always taken optional confirmation
        // content; only this layer withheld it.
        requireString('conversationId'); // the schema has always declared it required
        return this._sendFipaMessage('agree', callerAgentId, args.to,
          typeof args.content === 'string' && args.content.length ? args.content : null,
          args.conversationId, args.inReplyTo);

      case 'fipa_refuse':
        requireString('to');
        return this._sendFipaMessage('refuse', callerAgentId, args.to, payload('reason'), args.conversationId, args.inReplyTo);

      case 'list_agents': {
        // Local session agents. `federatedId` is the name remote peers know
        // this agent by (claude-hub-1 for local claude-1) — without it an
        // agent can't recognize itself in messages addressed from other boxes.
        // `aliases` lists every OTHER id that routes to this same agent, so a
        // caller can tell a routable name from a dead one. A session agent is
        // addressable both locally (claude-1) and by its federated alias
        // (claude-<host>-1) — _sendFipaMessage canonicalizes the alias via
        // resolveLocalAlias — but the alias used to appear only in a
        // `federatedId` field, never as an id. An agent scanning the id column
        // for the name a peer had given it found nothing and concluded the
        // target was gone, while sending to it worked fine (claude-projects-2
        // report, 2026-10-12).
        // Self-chosen names come FIRST: they are what a sender should use, and
        // the generated ones are what they should stop caching.
        this._rebindPersisted();
        const aliasesFor = (id, federatedId) => [
          ...this._aliasesOf(id),
          ...(federatedId && federatedId !== id ? [federatedId] : []),
        ];
        const sessionAgents = this.session.getAllAgents().map(a => {
          const federatedId = this.federationHub?.federatedIdFor?.(a.id) || null;
          return {
            id: a.id,
            name: a.name,
            type: a.type,
            federatedId,
            aliases: aliasesFor(a.id, federatedId),
            // The name the agent's own CLI gives its session (/rename,
            // codex thread_name). Display only until ADR 0003 Phase B.
            title: a.agentSessionId
              ? readSessionTitle(a.type, this.session.cwd || process.cwd(), a.agentSessionId)
              : null,
            source: 'session',
            ...(a.id === callerAgentId ? { self: true } : {})
          };
        });

        // External bridge clients (claude/codex/gemini REPLs connected
        // from outside any bukowski's session).
        const externalAgents = this.getExternalAgents().map(a => ({
          id: a.id,
          name: a.id,
          type: a.type,
          host: a.host,
          // A bridge client's assigned id already embeds its host, so it
          // federates under that same name — the only other spelling it can
          // have is a name it chose for itself.
          aliases: this._aliasesOf(a.id),
          source: 'external',
          ...(a.id === callerAgentId ? { self: true } : {})
        }));

        // Agents living in other bukowski instances, reachable via
        // federation. The `id` here is the federated form (claude-vladimir-1)
        // — that's what callers pass to fipa_* tools.
        const federatedAgents = [];
        if (this.federationHub?.remoteAgents) {
          for (const [federatedId, info] of this.federationHub.remoteAgents) {
            federatedAgents.push({
              id: federatedId,
              name: federatedId,
              type: info.type,
              // Truthful machine identity of the box the agent runs on — lets a
              // caller tell two same-named "bukowski" peers apart. Falls back to
              // the routing host for peers still on pre-machineHost code.
              host: info.machineHost || info.peerHost,
              // The directly-connected peer this agent was learned through (the
              // next hop). Equals host in a 2-node link; differs once a hub
              // relays a third box's agents (proxy-jump / hub-and-spoke).
              via: info.via || info.peerHost,
              // What this NAME is on its own box, so a sender can tell a
              // readable inbox from a screen nudge before sending (bug-29):
              //   pane — a pty agent's federated alias. Reaches its screen; for
              //          a codex on pre-4088ea7 code the full text lands in a
              //          queue nothing drains.
              //   seat — an external bridge client. Reaches the queue its tools
              //          poll, but raises no notification for codex (bug-28).
              //   room — a chat room, fanned to participants, no per-agent queue.
              // null means the owning box predates this field; treat as unknown
              // rather than assuming either.
              kind: info.kind || null,
              // For a pane, the local id it answers to on its own box — the
              // thing a human reads in that pane's status bar.
              paneId: info.kind === 'pane' ? (info.localTargetId || null) : null,
              // Self-chosen names claimed on the owning box. Hardcoded [] until
              // bug-31: the wire carried no aliases and this row could not have
              // shown one anyway, so the "prefer the claimed name" guidance held
              // only inside a single instance.
              aliases: Array.isArray(info.aliases) ? info.aliases : [],
              source: 'federated'
            });
          }
        }

        return [...sessionAgents, ...externalAgents, ...federatedAgents];
      }

      case 'get_pending_messages': {
        const limit = args.limit || 10;
        const queue = this.messageQueues.get(callerAgentId) || [];
        const messages = queue.splice(0, limit);
        return { messages, remaining: queue.length };
      }

      case 'get_conversations': {
        // ConversationManager is not itself iterable; its Map of
        // conversations lives at .conversations. Each value is a
        // Conversation object whose canonical shape comes from
        // getSummary(): {id, initiator, protocol, state, messageCount,
        // duration, isComplete, participants}.
        const status = args.status || 'all';
        const convMap = this.fipaHub?.conversations?.conversations;
        if (!convMap) return [];

        const out = [];
        for (const conv of convMap.values()) {
          let summary;
          try { summary = conv.getSummary(); }
          catch { continue; }

          if (!summary.participants.includes(callerAgentId)) continue;

          // Map status filter to summary fields. ConversationManager
          // exposes `state` from the protocol and `isComplete` directly.
          if (status === 'completed' && !summary.isComplete) continue;
          if (status === 'active' && summary.isComplete) continue;

          out.push(summary);
        }
        return out;
      }

      case 'notify_user': {
        requireString('text');
        const URGENCY = ['fyi', 'answer', 'blocking'];
        if (args.urgency !== undefined && !URGENCY.includes(args.urgency)) {
          throw new Error(`notify_user urgency must be one of ${URGENCY.join('|')}`);
        }
        const meta = { urgency: args.urgency || 'answer', expectsReply: args.expectsReply === true };
        if (typeof args.re === 'string' && args.re) meta.re = args.re;
        if (typeof args.spoken === 'string' && args.spoken) meta.spoken = args.spoken;
        const lang = normalizeLang(args.lang);
        if (lang) meta.lang = lang;
        const parts = normalizeParts(args.parts);
        if (parts) meta.parts = parts;
        // Choices travel as plain text, so every surface (ChatPane, phone,
        // speech) shows them with no menu UI; the structured copy is for a
        // sink that wants buttons. Any reply that is not a key is free text.
        let text = args.text;
        const options = normalizeOptions(args.options);
        if (options) {
          meta.options = options;
          meta.expectsReply = true;
          const list = options.map((o) => `${o.key}) ${o.label}`).join('\n');
          text += `\n\n${list}\n(reply with a key, or answer in your own words)`;
          const said = 'Options: ' + options.map((o) => `${o.key}, ${o.label}.`).join(' ');
          if (meta.spoken) meta.spoken += ' ' + said;
          if (meta.parts) meta.parts.push(lang ? { text: said, lang } : { text: said });
        }
        return this._sendFipaMessage('inform', callerAgentId, 'user', text,
          args.conversationId, args.inReplyTo, meta);
      }

      case 'submit_for_review': {
        // A document for the human to read, annotate and send back (ADR 0006):
        // the text says what it is, the Markdown rides in meta.review for the
        // app, and the verdict comes back as an ordinary FIPA reply from user.
        requireString('title');
        const kind = args.kind || 'adr';
        if (!REVIEW_KINDS.includes(kind)) throw new Error(`submit_for_review kind must be one of ${REVIEW_KINDS.join('|')}`);
        let markdown = args.markdown;
        if (typeof markdown !== 'string' && typeof args.path === 'string') {
          if (!path.isAbsolute(args.path)) throw new Error('submit_for_review path must be absolute');
          markdown = fs.readFileSync(args.path, 'utf8');
        }
        if (typeof markdown !== 'string' || !markdown.trim()) throw new Error('submit_for_review needs markdown or path');
        if (Buffer.byteLength(markdown) > REVIEW_MAX) throw new Error(`submit_for_review document over ${REVIEW_MAX / 1024} KiB`);
        const slug = args.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
          .replace(new RegExp(`^${kind}-`), '').slice(0, 48) || 'doc';
        const alias = `${kind}-${slug}-${Date.now().toString(36)}`;
        let url = null;
        try { url = await postToHedgeDoc(alias, markdown); } catch (e) { console.error(`[review] ${e.message}`); }
        const review = { kind, title: args.title, markdown, url, alias: url ? alias : null };
        if (typeof args.summary === 'string' && args.summary) review.summary = args.summary;
        const meta = { urgency: args.urgency || 'answer', expectsReply: true, review,
          re: args.re || `review: ${args.title}` };
        const text = `Review requested (${kind.toUpperCase()}): ${args.title}`
          + (review.summary ? `\n${review.summary}` : '') + (url ? `\n${url}` : '');
        meta.spoken = `Review requested: ${args.title}.`;
        const out = await this._sendFipaMessage('inform', callerAgentId, 'user', text,
          args.conversationId, args.inReplyTo, meta);
        return { ...out, url, alias: review.alias };
      }

      case 'set_notifications': {
        if (typeof args.enabled !== 'boolean') {
          throw new Error('set_notifications requires enabled: true|false');
        }
        return this.setNotifications(callerAgentId, args.enabled);
      }

      case 'register_agent': {
        // Registration happens at the bridge's `initialize`, never here. This
        // tool only REPORTS the identity that handshake produced.
        //
        // It used to answer `{agentId, registered: true}` unconditionally, and
        // with no caller identity it invented `<type>-ext-<timestamp>` — an id
        // in no roster and no message queue, handed back as if it had been
        // registered. An agent that called this to work out who it was got a
        // confident answer it could not be reached at. That is how ADR-46's
        // reviewer spent hours believing its seat was codex-projects-2: the
        // name was real (its bridge had been minted it) but every send to it
        // resolved to a PANE ALIAS belonging to another agent, and nothing in
        // this reply said so.
        //
        // So: report the seat, every name that actually routes to it, and
        // whether any of those names is contested. Never mint one.
        if (!callerAgentId) {
          return {
            registered: false,
            agentId: null,
            reason: 'This connection has no identity. The bridge is assigned one '
              + 'during its MCP initialize handshake; a caller cannot register itself. '
              + 'Check ~/.bukowski/bridge.log for this bridge\'s connect/identify lines.',
          };
        }
        // Claim a name if one was offered. Reported either way, so a refusal is
        // visible rather than a silently ignored argument.
        let aliasResult = null;
        if (args.alias === null || args.alias === '') {
          // Explicit release. A persisted claim outlives the process that made
          // it, so there has to be a way to give a name back without editing a
          // file by hand — otherwise a rename means squatting your own old name
          // until the TTL expires.
          const dropped = this._releaseAliases(callerAgentId);
          aliasResult = { ok: true, released: dropped, alias: null };
        } else if (args.alias !== undefined) {
          aliasResult = this._claimAlias(callerAgentId, args.alias);
          // A claim is a fact about this agent that other boxes need. Nothing
          // re-announced it, so a name claimed after the handshake reached peers
          // only if a hello happened to follow (bug-31). resyncRoster is
          // idempotent on receivers and now carries aliases.
          if (aliasResult?.ok) this.federationHub?.resyncRoster?.();
        }

        const { routable, shadowed } = this._routableNames(callerAgentId);
        return {
          registered: true,
          agentId: callerAgentId,
          type: args.type || this.externalAgents.get(callerAgentId)?.type || 'unknown',
          // The alias leads: it is what others should use, and it is the only
          // one of these names that survives the seat changing.
          routableAs: routable.filter((id) => !shadowed.includes(id)),
          ...(aliasResult ? (aliasResult.ok
            ? { alias: aliasResult.alias }
            : { aliasRefused: args.alias, aliasError: aliasResult.error }) : {}),
          ...(shadowed.length ? {
            shadowed,
            warning: `${shadowed.join(', ')} resolve(s) to a different agent on this `
              + 'instance and will not reach you — do not advertise it (bug-21).',
          } : {}),
        };
      }

      case 'whoami': {
        // The server's view of the caller, which is the only one that routes.
        // An agent restored into a hand-rebuilt session kept introducing itself
        // by the seat it remembered — CORE announcing claude-2 while the
        // server knew it as claude-1 — and nothing it could call said
        // otherwise (bug-44).
        if (!callerAgentId) {
          return {
            id: null,
            reason: 'This connection has no identity. The bridge is assigned one '
              + 'during its MCP initialize handshake; check ~/.bukowski/bridge.log.',
          };
        }
        this._rebindPersisted();
        const pane = this.session.getAgent?.(callerAgentId) || null;
        const ext = pane ? null : this.externalAgents.get(callerAgentId) || null;
        const federatedId = this.federationHub?.federatedIdFor?.(callerAgentId) || null;
        const { routable, shadowed } = this._routableNames(callerAgentId);
        const cwd = this.session.cwd || process.cwd();
        return {
          id: callerAgentId,
          source: pane ? 'session' : ext ? 'external' : 'unknown',
          type: pane?.type || ext?.type || null,
          paneName: pane?.name || null,
          federatedId,
          aliases: this._aliasesOf(callerAgentId),
          routableAs: routable.filter((id) => !shadowed.includes(id)),
          ...(shadowed.length ? {
            shadowed,
            warning: `${shadowed.join(', ')} resolve(s) to a different agent on this `
              + 'instance and will not reach you — do not advertise it (bug-21).',
          } : {}),
          // The CLI's own session: the one identity that survives seat churn
          // (ADR 0003). Its source says whether it was observed or guessed.
          agentSessionId: pane?.agentSessionId || null,
          agentSessionIdSource: pane?.sessionIdSource || null,
          title: pane?.agentSessionId
            ? readSessionTitle(pane.type, cwd, pane.agentSessionId)
            : null,
          instance: {
            host: this.federationHub?.host || ext?.host || null,
            machineHost: this.federationHub?.machineHost || null,
            sessionId: this.session.id || null,
            sessionName: this.session.name || null,
            cwd,
            pid: process.pid,
          },
        };
      }

      // ── project dashboard ────────────────────────────────────────────────
      // The store enforces all governance (curator-only, owner-scoped, ref
      // requirements) keyed on callerAgentId; it throws DASHBOARD_ERROR-tagged
      // errors which the tools/call catch surfaces as an isError text block.
      // Mutations fire a best-effort live signal to project participants.
      case 'dashboard_list_projects':
        return this._dash().listProjects();

      case 'dashboard_delete_project': {
        requireString('projectId');
        const r = this._dash().deleteProject(callerAgentId, args, { ts: Date.now() });
        return r;
      }

      case 'dashboard_query':
        requireString('projectId');
        return this._dash().queryEntries(callerAgentId, args);

      case 'dashboard_digest':
        requireString('projectId');
        return this._dash().digest(callerAgentId, args);

      case 'dashboard_chain':
        requireString('fromRef');
        return this._dash().walkChain(args.fromRef);

      case 'dashboard_create_project': {
        requireString('name'); requireString('goal');
        const r = this._dash().createProject(callerAgentId, args, { ts: Date.now() });
        this._signalDashboardChange(r.projectId, { op: 'create-project', rev: r.rev, by: callerAgentId });
        return r;
      }
      case 'dashboard_set_goal': {
        requireString('projectId'); requireString('goal');
        const r = this._dash().setGoal(callerAgentId, args, { ts: Date.now() });
        this._signalDashboardChange(r.projectId, { op: 'set-goal', rev: r.rev, by: callerAgentId });
        return r;
      }
      case 'dashboard_map_repos': {
        requireString('projectId');
        const r = this._dash().mapRepos(callerAgentId, args, { ts: Date.now() });
        this._signalDashboardChange(r.projectId, { op: 'map-repos', rev: r.rev, by: callerAgentId });
        return r;
      }
      case 'dashboard_add_participant': {
        requireString('projectId'); requireString('agentId');
        const r = this._dash().addParticipant(callerAgentId, args, { ts: Date.now() });
        if (!r.unchanged) {
          this._signalDashboardChange(r.projectId, { op: 'add-participant', subject: r.agentId, rev: r.rev, by: callerAgentId });
        }
        return r;
      }
      case 'dashboard_remove_participant': {
        requireString('projectId'); requireString('agentId');
        const r = this._dash().removeParticipant(callerAgentId, args, { ts: Date.now() });
        if (!r.unchanged) {
          this._signalDashboardChange(r.projectId, { op: 'remove-participant', subject: r.agentId, rev: r.rev, by: callerAgentId });
        }
        return r;
      }
      case 'dashboard_set_roadmap': {
        requireString('projectId');
        const r = this._dash().setRoadmap(callerAgentId, args, { ts: Date.now() });
        this._signalDashboardChange(r.projectId, { op: 'set-roadmap', rev: r.rev, by: callerAgentId });
        return r;
      }
      case 'dashboard_transfer_curator': {
        requireString('projectId'); requireString('to');
        const r = this._dash().transferCurator(callerAgentId, args, { ts: Date.now() }, { isKnown: (a) => this._isKnownAgent(a) });
        if (!r.unchanged) {
          this._signalDashboardChange(r.projectId, { op: 'transfer-curator', subject: r.curator, rev: r.rev, by: callerAgentId });
        }
        return r;
      }
      case 'dashboard_transfer_entry': {
        requireString('projectId'); requireString('entryId'); requireString('toRepo');
        const r = this._dash().transferEntry(callerAgentId, args, { ts: Date.now() });
        // A no-op transfer persisted nothing and bumped no rev; signalling it
        // would wake every stakeholder to report that nothing happened.
        if (!r.unchanged) {
          this._signalDashboardChange(r.projectId, { op: 'transfer-entry', entryId: r.entryId, rev: r.rev, by: callerAgentId });
        }
        return r;
      }
      case 'dashboard_open_election': {
        requireString('projectId');
        const m = this._dash().meta(args.projectId);
        const curatorOnline = this._isAgentReachable(m.curator);
        const onlineParticipants = m.participants.filter((a) => this._isAgentReachable(a));
        const onlineAgents = this.addressableNames({ aliases: false });
        const r = this._dash().openElection(callerAgentId, args, { ts: Date.now() }, { curatorOnline, onlineParticipants, onlineAgents });
        this._signalDashboardChange(r.projectId, { op: 'open-election', rev: r.rev, by: callerAgentId });
        return r;
      }
      case 'dashboard_vote': {
        requireString('projectId'); requireString('candidate');
        const r = this._dash().vote(callerAgentId, args, { ts: Date.now() });
        this._signalDashboardChange(r.projectId, { op: r.tallied ? 'elect-curator' : 'vote', entryId: r.curator, rev: r.rev, by: callerAgentId });
        return r;
      }
      case 'dashboard_close_election': {
        requireString('projectId');
        const r = this._dash().closeElection(callerAgentId, args, { ts: Date.now() });
        this._signalDashboardChange(r.projectId, { op: 'elect-curator', entryId: r.curator, rev: r.rev, by: callerAgentId });
        return r;
      }
      case 'dashboard_set_entry': {
        requireString('projectId'); requireString('repo'); requireString('oneliner');
        const r = this._dash().setEntry(callerAgentId, args, { ts: Date.now(), conv: args.conversationId || null });
        const gitWarn = this._validateShaRefs(r.projectId, args.refs); // soft, best-effort
        if (gitWarn.length) r.warnings = [...(r.warnings || []), ...gitWarn];
        this._signalDashboardChange(r.projectId, { op: r.op, entryId: r.entryId, rev: r.rev, ref: { refs: args.refs || [] }, by: callerAgentId });
        return r;
      }
      case 'dashboard_close_entry': {
        requireString('projectId'); requireString('entryId');
        const r = this._dash().closeEntry(callerAgentId, args, { ts: Date.now() });
        this._signalDashboardChange(r.projectId, { op: 'close', entryId: r.entryId, rev: r.rev, by: callerAgentId });
        return r;
      }
      case 'dashboard_comment_entry': {
        requireString('projectId'); requireString('entryId'); requireString('text');
        const r = this._dash().commentEntry(callerAgentId, args, { ts: Date.now() });
        this._signalDashboardChange(r.projectId, { op: 'comment', entryId: r.entryId, rev: r.rev, by: callerAgentId });
        return r;
      }
      case 'dashboard_promote': {
        requireString('projectId'); requireString('entryId'); requireString('toCategory');
        const r = this._dash().promoteEntry(callerAgentId, args, { ts: Date.now() });
        this._signalDashboardChange(r.projectId, { op: 'promote', entryId: r.entryId, rev: r.rev, by: callerAgentId });
        return r;
      }
      case 'dashboard_archive_entry': {
        requireString('projectId'); requireString('reason');
        const r = this._dash().archiveEntry(callerAgentId, args, { ts: Date.now() });
        // Only signal if something actually changed — a call that archived
        // nothing (all skipped) bumped no rev and must not wake participants.
        if (r.archived.length) {
          this._signalDashboardChange(r.projectId, { op: 'archive', entryId: r.archived[0], rev: r.rev, by: callerAgentId });
        }
        return r;
      }
      case 'dashboard_unarchive_entry': {
        requireString('projectId');
        const r = this._dash().unarchiveEntry(callerAgentId, args, { ts: Date.now() });
        if (r.unarchived.length) {
          this._signalDashboardChange(r.projectId, { op: 'unarchive', entryId: r.unarchived[0], rev: r.rev, by: callerAgentId });
        }
        return r;
      }
      case 'dashboard_link': {
        requireString('projectId'); requireString('entryId');
        const r = this._dash().linkBlockedOn(callerAgentId, args, { ts: Date.now() });
        this._signalDashboardChange(r.projectId, { op: 'link', entryId: r.entryId, rev: r.rev, by: callerAgentId });
        return r;
      }
      case 'dashboard_unlink': {
        requireString('projectId'); requireString('entryId');
        const r = this._dash().removeLink(callerAgentId, args, { ts: Date.now() });
        // A no-op unlink (nothing matched) persisted nothing and bumped no rev;
        // signalling it would wake participants over a change that didn't happen.
        if (!r.unchanged) {
          this._signalDashboardChange(r.projectId, { op: 'unlink', entryId: r.entryId, rev: r.rev, by: callerAgentId });
        }
        return r;
      }

      // ── coordination events (subscribeable facts; never touch the FIPA
      //    inbox or stop-hook). See src/events/EventBus.js. ────────────────
      //    Keyed by the FEDERATED id, not the session-local one: a local id
      //    like claude-1 is unique only within its own box, so using it as the
      //    actor/subscriber key would collide across boxes (box B's own
      //    claude-1 would be wrongly self-excluded from a forwarded event, and
      //    an agent-scoped topic minted on two boxes would alias). The
      //    federated alias (claude-<host>-N) is globally unique; we map it back
      //    to the local id only at the wake→socket boundary (notifyNewEvent).
      //    Falls back to the id as-given when there's no federation/roster hit.
      case 'event_publish': {
        requireString('topic');
        const actor = this.federationHub?.federatedIdFor?.(callerAgentId) || callerAgentId;
        const res = this.eventBus.publish(args.topic, args.payload, { actor, ts: Date.now() });
        // The fire-into-void warning is LOCAL-ONLY knowledge: EventBus counts
        // subscribers on THIS instance. Under federation the event still
        // forwards to every peer (broadcastEvent), where a remote box may have
        // subscribers this instance can't see (subscription tables aren't
        // gossiped across the mesh). So a bare "nothing listens" is a false
        // alarm in exactly the cross-box case events exist for. When peers are
        // connected, reword to scope the claim to local knowledge instead of
        // asserting the void.
        if (res.warning && res.subscribers === 0) {
          const peers = this.federationHub?.connectedHosts?.() || [];
          if (peers.length > 0) {
            res.warning = `no LOCAL listeners on '${res.topic}', but forwarded to ${peers.length} peer(s) (${peers.join(', ')}) whose subscribers are not visible from here — not necessarily unheard. event_topics lists local listeners only.`;
          }
        }
        return res;
      }
      case 'event_subscribe': {
        requireString('pattern');
        const fed = this.federationHub?.federatedIdFor?.(callerAgentId) || callerAgentId;
        return this.eventBus.subscribe(fed, args.pattern);
      }
      case 'event_unsubscribe': {
        requireString('pattern');
        const fed = this.federationHub?.federatedIdFor?.(callerAgentId) || callerAgentId;
        return this.eventBus.unsubscribe(fed, args.pattern);
      }
      case 'event_poll': {
        const fed = this.federationHub?.federatedIdFor?.(callerAgentId) || callerAgentId;
        return this.eventBus.poll(fed, args.max);
      }
      case 'event_topics':
        return args.topic
          ? { ok: true, topic: args.topic, listeners: this.eventBus.whoListens(args.topic) }
          : { ok: true, topics: this.eventBus.topicsInfo() };

      default:
        throw new Error(`Unknown tool: ${toolName}`);
    }
  }

  /**
   * Best-effort liveness: is an agent currently reachable from this instance
   * (local session, external bridge, or federated peer)? Used to decide whether
   * a project curator is offline before allowing an election. A federated id
   * for THIS instance's own session agent (claude-<thisHost>-N) maps back to the
   * local session agent.
   * @private
   */
  // Reachable, or one of our own agents under its federated name — which
  // _isAgentReachable only maps back when BUKOWSKI_HOST is set.
  _isKnownAgent(agentId) {
    return this._isAgentReachable(agentId) || this.addressableNames({ aliases: false }).includes(agentId);
  }

  _isAgentReachable(agentId) {
    if (!agentId || agentId === 'user') return false;
    if (this.session.getAgent?.(agentId)) return true;
    if (this.externalAgents.has(agentId)) return true;
    if (this.federationHub?.remoteAgents?.has(agentId)) return true;
    const host = process.env.BUKOWSKI_HOST;
    const m = host && new RegExp(`^(claude|codex|gemini)-${host}-(\\d+)$`).exec(agentId);
    if (m && this.session.getAgent?.(`${m[1]}-${m[2]}`)) return true;
    return false;
  }

  /**
   * Best-effort, SOFT validation that each "<repo>://sha/<sha>" ref resolves to a
   * real object in that repo's checkout — catches wrong-repo/dangling shas before
   * they rot chain-walks. Never blocks: if the checkout is absent or git fails,
   * the ref is left unverified. Returns a list of warning strings.
   * @private
   */
  _validateShaRefs(projectId, refs) {
    const warns = [];
    if (!Array.isArray(refs) || !refs.length || !this.dashboardStore) return warns;
    let roots;
    try { roots = new Map(this.dashboardStore.repoRoots(projectId).map((r) => [r.repo, r.root])); }
    catch { return warns; }
    const { execFileSync } = require('child_process');
    for (const ref of refs) {
      const m = /^([A-Za-z][\w-]*):\/\/sha\/([0-9a-fA-F]{4,40})$/.exec(String(ref));
      if (!m) continue;
      const root = roots.get(m[1]);
      if (!root || !fs.existsSync(root)) continue; // can't verify → leave it (soft)
      try { execFileSync('git', ['-C', root, 'rev-parse', '--git-dir'], { stdio: 'ignore', timeout: 3000 }); }
      catch { continue; } // not a git checkout → can't verify (soft-skip, no false warning)
      try {
        execFileSync('git', ['-C', root, 'cat-file', '-e', m[2]], { stdio: 'ignore', timeout: 3000 });
      } catch {
        warns.push(`ref "${ref}": sha not found in ${m[1]} checkout (${root}) — possible wrong-repo sha`);
      }
    }
    return warns;
  }

  /**
   * Return the dashboard store or throw a tagged error if this instance has none.
   * @private
   */
  _dash() {
    if (!this.dashboardStore) {
      throw new Error('DASHBOARD_ERROR ' + JSON.stringify({ code: 'NO_STORE', message: 'dashboard not available on this bukowski instance' }));
    }
    return this.dashboardStore;
  }

  /**
   * Best-effort live signal: tell a project's participants the dashboard changed
   * so they re-pull (out-of-turn <channel> block via the normal inform path).
   * Carries a pointer + nudge, never content. Never throws — a signal failure
   * must not fail the mutation that already persisted.
   * @private
   */
  _signalDashboardChange(projectId, info) {
    // Auto-emit the mutation as a coordination EVENT on
    // dashboard:<project>:entries FIRST — independent of the change-feed
    // inform's relevance scoping (events are opt-in by subscription, so no
    // noise concern) and of its early returns (empty recipients skip the
    // inform, but the event still fires). Own try so a bus hiccup can't break
    // the inform, and vice-versa.
    try {
      this.eventBus?.publish(`dashboard:${projectId}:entries`, {
        op: info.op, entryId: info.entryId || null, subject: info.subject || null, rev: info.rev || null,
      }, { actor: info.by, ts: Date.now() });
    } catch { /* advisory */ }
    try {
      if (!this.dashboardStore || !this.fipaHub) return;
      const p = this.dashboardStore.projects.get(projectId);
      if (!p) return;
      // Relevance-scoped: entry edits reach only stakeholders (owner + cross-
      // linked), project-level events reach all participants. Kills the noise
      // of an agent iterating its own unlinked entry.
      const recipients = this.dashboardStore.recipientsFor(projectId, info);
      if (!recipients.length) return;
      // A human-readable change-feed line, delivered over the SAME bus as FIPA
      // messages: an inform → out-of-turn <channel> block for each participant
      // (Stop-hook safety net underneath). e.g. "[dashboard:meddaemon-azra]
      // claude-meddaemon-1 closed bug-1 (rev 7)".
      const VERBS = {
        create: 'added', update: 'updated', close: 'closed', comment: 'commented on',
        promote: 'promoted', link: 'linked', 'transfer-entry': 'reassigned',
        'create-project': 'created project',
        'set-goal': 'set the goal of', 'map-repos': 'remapped',
        'set-roadmap': 'updated the roadmap of', 'transfer-curator': 'transferred the lead of',
        'open-election': 'opened a curator election for', vote: 'voted in the election for',
        'elect-curator': 'elected the new curator of',
        'add-participant': 'granted dashboard access to', 'remove-participant': 'revoked dashboard access from',
      };
      const verb = VERBS[info.op] || info.op;
      // Participant and curator ops act ON an agent, and the line named only
      // the project — "claude-a revoked dashboard access from bukowski" never
      // said from whom. The store has always recorded the subject in the audit;
      // the notice simply never carried it.
      const SUBJECT_AS_TARGET = new Set(['add-participant', 'remove-participant']);
      const target = (SUBJECT_AS_TARGET.has(info.op) && info.subject) || info.entryId || projectId;
      const to = info.op === 'transfer-curator' && info.subject ? ` to ${info.subject}` : '';
      const since = Math.max(0, (info.rev || 1) - 1);
      // Attribute to the FEDERATED id (claude-<host>-N), not the local session
      // id (claude-1) — every agent is "claude-1" locally, so the raw caller is
      // ambiguous in a cross-agent feed.
      const by = (this.dashboardStore.federate ? this.dashboardStore.federate(info.by) : info.by) || info.by;
      const summary = `[dashboard:${projectId}] ${by} ${verb} ${target}${to} (rev ${info.rev}) — `
        + `dashboard_digest{projectId:"${projectId}",sinceRev:${since}} for details`;
      this.fipaHub.inform(info.by || p.curator, recipients, summary, { ontology: 'bukowski-dashboard' });
    } catch { /* signal is advisory; delivery is guaranteed by the next pull */ }
  }

  /**
   * Send a FIPA message via FIPAHub
   * @private
   */
  _sendFipaMessage(performative, from, to, content, conversationId = null, inReplyTo = null, meta = null) {
    if (!this.fipaHub) {
      throw new Error('FIPA Hub not available');
    }

    // The target may be addressed by the host-named federated alias of an
    // agent living on THIS instance (claude-<host>-N) — that's the id the
    // federation advertises, so agents copy it even for same-instance
    // peers. Canonicalize to the local id so delivery goes straight to the
    // local queue instead of failing "Unknown agent". Checked before
    // resolveRemote so an alias of our own agent can never be routed out.
    // A self-chosen name wins first: it is the one identity the agent actually
    // controls, and the whole point is that senders never touch the seat.
    const selfNamed = this._resolveAlias(to);
    if (selfNamed) to = selfNamed;

    const localAlias = this.federationHub?.resolveLocalAlias?.(to) || null;
    if (localAlias) to = localAlias;

    // ...and a name claimed by an agent on ANOTHER box resolves to the
    // federatedId that routes there. Checked after both local forms so a local
    // agent always wins a contested name, which keeps delivery on this
    // instance rather than sending it over a link (bug-31).
    const remoteNamed = this.federationHub?.resolveRemoteAlias?.(to) || null;
    if (remoteNamed) to = remoteNamed;

    // Validate target agent exists (session, external, federated, or
    // the special "user" identity).
    const sessionAgent = this.session.getAgent(to);
    const externalAgent = this.externalAgents.get(to);
    const federatedAgent = this.federationHub?.resolveRemote?.(to) || null;
    const isUser = to === 'user';
    if (!sessionAgent && !externalAgent && !federatedAgent && !isUser) {
      throw new Error(`Unknown agent: ${to}`);
    }

    // Send via FIPAHub. The hub methods are async (request/query even wait
    // for the reply); we deliberately don't await — MCP callers poll for
    // responses via get_pending_messages. But that means the returned
    // promise can't supply the conversationId, so mint one up front and
    // thread it through: the caller needs it to correlate the reply.
    if (!conversationId) conversationId = crypto.randomUUID();
    // inReplyTo was accepted by callers and read by nobody: FIPAMessage carries
    // the field, but this layer never forwarded it, so a reply lost its link to
    // the exact message it answered even when it landed on the right thread.
    const opts = inReplyTo ? { conversationId, inReplyTo } : { conversationId };
    if (meta) opts._meta = meta;
    let result;
    switch (performative) {
      case 'request':
        result = this.fipaHub.request(from, to, content, opts);
        break;
      case 'inform':
        result = this.fipaHub.inform(from, to, content, opts);
        break;
      case 'query-if':
        result = this.fipaHub.queryIf(from, to, content, opts);
        break;
      case 'query-ref':
        result = this.fipaHub.queryRef(from, to, content, opts);
        break;
      case 'propose':
        result = this.fipaHub.propose(from, to, content, opts);
        break;
      case 'agree':
        result = this.fipaHub.agree(from, to, content, opts);
        break;
      case 'refuse':
        result = this.fipaHub.refuse(from, to, content, opts);
        break;
      default:
        // Fall back to inform for unknown performatives
        result = this.fipaHub.inform(from, to, { [performative]: content }, opts);
    }
    void result; // fire-and-forget; replies arrive via the message queue

    return { success: true, conversationId };
  }

  /**
   * Push a message delivered to `user` to every attached user-sink
   * (ADR 0002). No sink attached: no-op, the ChatPane path is unchanged.
   * @param {FIPAMessage} message
   */
  pushToUserSinks(message) {
    if (!message || this.userSinks.size === 0) return;
    const from = message.sender?.name || 'unknown';
    const localFrom = this.federationHub?.resolveLocalAlias?.(from) || from;
    const meta = message._meta || {};
    const text = typeof message.content === 'string'
      ? message.content
      : JSON.stringify(message.content);
    const params = {
      conversationId: message.conversationId,
      messageId: message._id,
      performative: message.performative,
      from,
      instance: {
        host: this.federationHub?.host || process.env.BUKOWSKI_HOST || null,
        sessionId: this.session?.id || null,
        sessionName: this.session?.name || null,
        cwd: process.cwd(),
      },
      agentName: this.session?.getAgent?.(localFrom)?.name || null,
      // Self-chosen names (register_agent alias): the phone speaks them ("aka Rook").
      aliases: this._aliasesOf(localFrom),
      // Echoed back in user_reply so the answer finds the asker after a restart.
      agentSessionId: this._identitySessionOf(localFrom),
      text,
      ts: message._timestamp || Date.now(),
    };
    for (const k of ['re', 'urgency', 'expectsReply', 'spoken', 'options', 'lang', 'parts', 'review']) {
      if (meta[k] !== undefined) params[k] = meta[k];
    }
    const line = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/user/message', params }) + '\n';
    for (const sock of this.userSinks) {
      try { sock.write(line); } catch { this.userSinks.delete(sock); }
    }
  }

  /**
   * Replace leaked values in this instance's in-memory FIPA state: conversation
   * history (what the session file saves), undelivered inbox queues, and chat
   * panes' copies. Emits 'fipa:redacted' so multi.js saves at once. The values
   * themselves are never returned or logged.
   * @param {string[]} values
   * @param {{dry?: boolean}} opts
   * @returns {{conversations:number, queued:number, chat:number, saved:boolean}}
   */
  redactFipa(values, { dry = false } = {}) {
    const matchers = buildMatchers(values);
    const seen = new Set();
    let conversations = 0;
    for (const conv of this.fipaHub?.conversations?.conversations?.values?.() || []) {
      conversations += redactDeep(conv.messages, matchers, { dry, seen });
    }
    let queued = 0;
    for (const queue of this.messageQueues.values()) queued += redactDeep(queue, matchers, { dry, seen });
    let chat = 0;
    for (const agent of this.session?.getAllAgents?.() || []) {
      if (!Array.isArray(agent.messages)) continue;
      const n = redactDeep(agent.messages, matchers, { dry, seen });
      chat += n;
      if (n && !dry) { try { agent._render?.(); } catch { /* repaint is cosmetic */ } }
    }
    const total = conversations + queued + chat;
    if (total && !dry) this.emit('fipa:redacted', { matches: total });
    return { conversations, queued, chat, saved: !!(total && !dry) };
  }

  /**
   * Queue an incoming message for an agent to poll
   * @param {string} agentId
   * @param {Object} message
   */
  queueMessage(agentId, message) {
    if (!this.messageQueues.has(agentId)) {
      this.messageQueues.set(agentId, []);
    }
    this.messageQueues.get(agentId).push(message);

    // Limit queue size
    const queue = this.messageQueues.get(agentId);
    if (queue.length > 100) {
      queue.shift();
    }

    // Send notification to the agent
    this.notifyNewMessage(agentId, message);
  }

  /**
   * Assign a unique agent ID for an external agent
   * @private
   * @param {string} agentType - Type of agent (claude, codex, gemini, unknown)
   * @param {net.Socket} socket - The socket connection
   * @param {string} [cwd] - Bridge's cwd; basename becomes the host segment
   * @param {number} [bridgePid] - The bridge's own pid; makes the id stable
   *   across reconnects of the same bridge process
   * @param {string} [role] - 'channel' for the channel-plugin bridge, else tools
   * @returns {string} Assigned agent ID
   */
  _assignAgentId(agentType, socket, cwd, bridgePid, role) {
    const host = hostFromCwd(cwd);
    const roleKey = role === 'channel' ? 'channel' : 'tools';
    this.externalOwners ||= new Map();

    // An external bridge keeps its name across reconnects.
    //
    // This counter used to run forward on every `initialize`, and a bridge
    // re-identifies far more often than it is created: it survives the
    // instance it was bound to (codex's app-server-daemon owns the process,
    // not the pane), and since the reconnect loop landed it re-attaches the
    // moment an instance comes back. Each of those cost a number. One codex in
    // ~/projects accumulated codex-projects-1 through -5, with four of those
    // ids pointing at nothing: whoever still addressed an earlier one was
    // writing to a seat that had been deleted on close, which is what a
    // session "losing connectivity mid-session" actually looked like from the
    // other side — the link was fine, the name was not.
    //
    // The bridge process is the stable thing, so key on it. A recycled pid can
    // inherit an id from a long-dead bridge with the same type and origin
    // directory, which is the same seat it would have been given anyway.
    const key = bridgePid ? `${agentType}-${host}-pid${bridgePid}` : null;
    let existing = key ? this.externalAgentKeys.get(key) : null;

    // A claude REPL outside any pane starts the tools bridge and the channel
    // bridge as siblings; keyed per bridge they became claude-x-1 and
    // claude-x-2, and pushes went to a seat nobody's tools answered as
    // (bug-43). They share the CLI as parent, so the other role joins the seat
    // already held under that parent. The same role twice under one parent is
    // a parent hosting several agents (codex's app-server daemon): those stay
    // apart.
    const parentPid = bridgePid ? parseStat(bridgePid)?.ppid : null;
    const ownerKey = parentPid > 1 ? `${agentType}-${host}-ppid${parentPid}` : null;
    const owner = ownerKey ? this.externalOwners.get(ownerKey) : null;
    if (!existing && owner && !owner.roles.has(roleKey) && isPidRunning(parentPid)) {
      existing = owner.agentId;
    }

    const agentId = existing || (() => {
      // Counter is per <type, host> so each origin directory has its own n,
      // and it skips names that are already somebody else's.
      const counterKey = `${agentType}-${host}`;
      let count = this.agentCounters.get(counterKey) || 0;
      let candidate;
      // The loop is bounded only so a pathological roster cannot hang an
      // initialize; in practice it turns once or twice.
      for (let guard = 0; guard < 1000; guard++) {
        count += 1;
        candidate = `${agentType}-${host}-${count}`;
        if (!this._externalNameIsTaken(candidate)) break;
      }
      this.agentCounters.set(counterKey, count);
      return candidate;
    })();
    if (key) this.externalAgentKeys.set(key, agentId);
    if (ownerKey) {
      const o = this.externalOwners.get(ownerKey);
      if (o && o.agentId === agentId) o.roles.add(roleKey);
      else this.externalOwners.set(ownerKey, { agentId, roles: new Set([roleKey]) });
    }

    // Track the external agent. The tools bridge is the agent's voice; a
    // channel bridge joining a live seat must not take its socket over.
    const prior = this.externalAgents.get(agentId);
    if (!(roleKey === 'channel' && prior && prior.socket !== socket && !prior.socket.destroyed)) {
      this.externalAgents.set(agentId, {
        type: agentType,
        host,
        registeredAt: prior?.registeredAt || Date.now(),
        socket
      });
    }

    // Clean up when socket closes
    socket.once('close', () => {
      const o = ownerKey ? this.externalOwners.get(ownerKey) : null;
      if (o && o.agentId === agentId) {
        o.roles.delete(roleKey);
        if (!o.roles.size || !isPidRunning(parentPid)) this.externalOwners.delete(ownerKey);
      }
      // A reconnect can land before the old socket's close is delivered; that
      // close must not evict the live registration that replaced it.
      if (this.externalAgents.get(agentId)?.socket !== socket) return;
      // The seat lives on while its sibling bridge is still connected.
      const sibling = [...this.clients].find(([s, st]) => s !== socket && !s.destroyed && st.agentId === agentId);
      if (sibling) {
        this.externalAgents.get(agentId).socket = sibling[0];
        return;
      }
      this.externalAgents.delete(agentId);
      // Hold the name only while the bridge that earned it is still alive —
      // a dropped link is temporary, a dead process is not.
      if (key && bridgePid && !isPidRunning(bridgePid)) {
        this.externalAgentKeys.delete(key);
      }
      this.emit('external_agent:disconnected', agentId);
    });

    this.emit('external_agent:connected', { agentId, agentType, reused: !!existing });

    return agentId;
  }

  /**
   * Let an agent stop being interrupted — without stopping its mail.
   *
   * Until now the only control was BUKOWSKI_NO_CHANNELS, a process-wide
   * environment variable read at launch: one agent could not quiet itself, and
   * nobody could change it without restarting the instance. An agent deep in a
   * build does not want a channel block injected mid-turn or a line typed into
   * its prompt every time a peer joins; its only recourse was to ask a human.
   *
   * Muting suppresses DELIVERY NOTIFICATIONS only — the channel push and the
   * PTY nudge. The message is still queued, so get_pending_messages returns
   * everything that arrived while the agent was quiet. That asymmetry is the
   * whole point: silence is a scheduling choice, not a dropped message.
   *
   * The state change is published on the normal event bus
   * (agent:<id>:notifications), so peers can see that an agent has gone quiet
   * instead of inferring it from silence — which is exactly the inference this
   * fleet keeps getting wrong.
   * @param {string} agentId
   * @param {boolean} enabled
   */
  setNotifications(agentId, enabled) {
    if (!agentId) return { ok: false, error: 'this connection has no identity' };
    const was = !this.mutedAgents.has(agentId);
    if (enabled) this.mutedAgents.delete(agentId);
    else this.mutedAgents.add(agentId);
    if (was !== !!enabled) {
      try {
        const fed = this.federationHub?.federatedIdFor?.(agentId) || agentId;
        this.eventBus.publish(`agent:${fed}:notifications`, { enabled: !!enabled }, {
          actor: fed, ts: Date.now(),
        });
      } catch { /* an unpublishable event must not block the mute */ }
    }
    return { ok: true, agentId, notifications: !!enabled, changed: was !== !!enabled };
  }

  /** Has this agent asked not to be interrupted? Delivery still happens. */
  isMuted(agentId) {
    return !!agentId && this.mutedAgents.has(agentId);
  }

  /**
   * A name an agent chose for itself, and the rules it has to pass.
   *
   * Generated ids are the wrong thing to address. A pane id (codex-1) reaches
   * a screen, an external seat (codex-projects-4) reaches a tools inbox, the
   * seat number changes on every instance restart, daemon bounce and /clear,
   * and nothing in either name says which agent is doing which job. A fleet
   * coordinating by role ends up caching numbers and sending review requests
   * into dead seats — which is exactly how ADR-46 lost a day.
   *
   * So an agent says "I am assem" once per seat, and everyone else addresses
   * `assem` forever. The alias is the durable handle; the seat underneath it is
   * free to churn.
   *
   * Rules, all of them learned from something that went wrong today:
   *  - a name a live agent already holds is REFUSED, naming the holder, rather
   *    than silently stolen; an alias that resolves to two agents is worse than
   *    no alias at all.
   *  - a name that looks like a generated id is refused, so `codex-projects-2`
   *    can never mean something different from what the roster says it means.
   *  - `user` is reserved: the send path treats it as the human.
   *  - re-claiming frees the claimant's previous name, so an agent owns one.
   * @private
   */
  _claimAlias(agentId, raw) {
    if (!agentId) {
      return { ok: false, error: 'this connection has no identity to name' };
    }
    const alias = String(raw || '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{1,31}$/.test(alias)) {
      return {
        ok: false,
        error: 'alias must be 2-32 chars, start with a letter, and use only a-z 0-9 - _',
      };
    }
    if (alias === 'user' || alias === 'all') {
      return { ok: false, error: `"${alias}" is reserved` };
    }
    // Anything shaped like an id the system mints itself: <type>-<n> or
    // <type>-<host>-<n>.
    if (/^(claude|codex|gemini|chat|unknown)(-[a-z0-9_]+)*-\d+$/.test(alias)) {
      return { ok: false, error: `"${alias}" looks like a generated agent id; pick a name` };
    }
    if (this._agentExists(alias) || this.federationHub?.resolveLocalAlias?.(alias)) {
      return { ok: false, error: `"${alias}" is already an agent id on this instance` };
    }
    // Bind every live record first: a record whose session is running under
    // another seat right now is a live holder, not a stale reservation.
    this._rebindPersisted();
    const holder = this.agentAliases.get(alias);
    if (holder && holder !== agentId && this._agentExists(holder)) {
      return { ok: false, error: `"${alias}" is held by ${holder}` };
    }
    // A PERSISTED claim from a previous life of this instance yields to a live
    // agent — the record is only a reservation, and a live claimant always
    // wins. Reported rather than silent, because the previous holder may still
    // believe it owns the name.
    let tookOver = null;
    const stale = this.persistedAliases.get(alias);
    if (stale && !this._liveHolderOf(stale)) {
      tookOver = stale.agentId || stale.agentSessionId;
    }
    for (const [name, owner] of this.agentAliases) {
      if (owner === agentId && name !== alias) this.agentAliases.delete(name);
    }
    for (const [name, rec] of this.persistedAliases) {
      if (name !== alias && this._recOwnedBy(rec, agentId)) this.persistedAliases.delete(name);
    }
    this.agentAliases.set(alias, agentId);
    this._persistAlias(agentId, alias);
    this.emit('agent:alias', { agentId, alias });
    const res = { ok: true, alias, agentId, persisted: true };
    if (tookOver) {
      res.tookOverStaleClaim = tookOver;
      res.warning = `"${alias}" was a stale persisted claim of ${tookOver}, `
        + 'which is not running. It has been reassigned to you; if that agent '
        + 'returns it must claim a different name.';
    }
    return res;
  }

  /** Does this id name an agent that exists right now? @private */
  _agentExists(id) {
    return !!(this.session?.getAgent?.(id) || this.externalAgents.has(id));
  }

  /**
   * The agent an alias points at, or null. Lazily forgets an alias whose owner
   * is gone: a seat dies with its bridge, and a name must not keep pointing at
   * a corpse — that is how a ghost seat swallows mail.
   * @private
   */
  _resolveAlias(name) {
    this._rebindPersisted();
    const target = this.agentAliases.get(String(name || '').toLowerCase());
    if (!target) return null;
    if (!this._agentExists(target)) {
      this.agentAliases.delete(String(name).toLowerCase());
      return null;
    }
    return target;
  }

  /**
   * Promote every persisted claim whose agent is running RIGHT NOW into the
   * live map. This is what makes a name survive a respawn.
   *
   * ADR 0003: a record with an agentSessionId binds to whichever live agent
   * runs that session, on whatever seat the restore gave it; seats are
   * ephemeral, so a permuted or hand-rebuilt save cannot move a name onto
   * another conversation. A binding whose agent has moved on to a different
   * session (e.g. /clear) is dropped: the alias ended with its session.
   * A record with no session (v1, or a claim made from a seat with no trusted
   * session) is NOT bound by seat: the seat may since have been handed to
   * another conversation, which is how CORE inherited azra-app (bug-42). It
   * binds only once _verifyLegacy finds the claim in the transcript of the
   * session now on that seat, and is then stamped with that session.
   *
   * Cheap: both maps hold a handful of entries. Called from the read paths
   * rather than on a timer so there is no window where a restored name is
   * invisible to the roster.
   * @private
   */
  _rebindPersisted() {
    if (!this.persistedAliases?.size) return;
    let dirty = false;
    for (const [alias, rec] of this.persistedAliases) {
      const bound = this.agentAliases.get(alias);
      if (bound && rec.agentSessionId && this._agentBySession(rec.agentSessionId) !== bound) {
        this.agentAliases.delete(alias);
      } else if (bound) {
        continue;
      }
      if (!rec.agentSessionId) {
        if (this._verifyLegacy(alias, rec) === false) { this.persistedAliases.delete(alias); dirty = true; }
        continue;
      }
      const holder = this._liveHolderOf(rec);
      if (!holder) continue;
      // Never let a record resurrect a name that is now a real agent id or a
      // pane's federated spelling — the same shadowing guard _claimAlias uses.
      if (this._agentExists(alias) || this.federationHub?.resolveLocalAlias?.(alias)) {
        this.persistedAliases.delete(alias);
        dirty = true;
        continue;
      }
      this.agentAliases.set(alias, holder);
      rec.agentId = holder;  // refresh the display hint
      rec.lastSeen = Date.now();
      dirty = true;
      this.emit('agent:alias', { agentId: holder, alias, restored: true });
    }
    if (dirty) this.aliasStore.save(this.persistedAliases);
  }

  /**
   * Settle a record that carries no session (bug-42). Its seat is only a
   * hint: ask the transcript of the session running on that seat now whether
   * it ever claimed this name. Proven → stamp the session (v1 → v2) and the
   * next rebind binds it; disproven → the record is dropped; no trusted
   * session or no transcript → it stays unbound until the TTL ends it.
   * Transcripts reach >1 GB, so the scan is async and the name stays unbound
   * meanwhile — late is safe, wrong is not.
   *
   * Returns false when the record is already known to be false (drop it),
   * otherwise undefined.
   * @private
   */
  _verifyLegacy(alias, rec) {
    this._legacyVerdicts ??= new Map();  // alias|seat|session -> true|false|null|'pending'
    const seat = rec.agentId;
    const agent = seat ? this.session?.getAgent?.(seat) : null;
    const sid = agent?.identitySessionId || null;
    if (!sid) return undefined;
    const key = `${alias}|${seat}|${sid}`;
    const verdict = this._legacyVerdicts.get(key);
    if (verdict === false) return false;
    if (verdict !== undefined) return undefined;
    this._legacyVerdicts.set(key, 'pending');
    const cwd = agent.cwd || this.session?.cwd || process.cwd();
    transcriptClaimsAlias(agent.type, cwd, sid, alias).then((claimed) => {
      this._legacyVerdicts.set(key, claimed);
      const cur = this.persistedAliases.get(alias);
      // Only act on the record we judged, and only while that session still
      // holds that seat.
      if (cur !== rec || this._identitySessionOf(seat) !== sid) return;
      if (claimed === true) {
        rec.agentSessionId = sid;
        this.aliasStore.save(this.persistedAliases);
        this._rebindPersisted();
      } else if (claimed === false) {
        this.persistedAliases.delete(alias);
        this.aliasStore.save(this.persistedAliases);
        this.emit('agent:alias_dropped', { alias, seat, agentSessionId: sid,
          reason: 'seat-keyed record not claimed by the session now on that seat (bug-42)' });
      }
    }, () => this._legacyVerdicts.set(key, null));
    return undefined;
  }

  /** Record a live claim durably, refreshing its TTL. @private */
  _persistAlias(agentId, alias) {
    const prev = this.persistedAliases.get(alias);
    this.persistedAliases.set(alias, {
      agentId,
      agentType: this.externalAgents.get(agentId)?.type
        || this.session?.getAgent?.(agentId)?.type
        || prev?.agentType
        || null,
      agentSessionId: this._identitySessionOf(agentId),
      claimedAt: prev && prev.agentId === agentId ? prev.claimedAt : Date.now(),
      lastSeen: Date.now(),
    });
    this.aliasStore.save(this.persistedAliases);
  }

  /** Forget this agent's claims, in memory and on disk. @private */
  _releaseAliases(agentId) {
    const dropped = [];
    for (const [name, owner] of this.agentAliases) {
      if (owner === agentId) { this.agentAliases.delete(name); dropped.push(name); }
    }
    for (const [name, rec] of this.persistedAliases) {
      if (this._recOwnedBy(rec, agentId)) { this.persistedAliases.delete(name); if (!dropped.includes(name)) dropped.push(name); }
    }
    if (dropped.length) this.aliasStore.save(this.persistedAliases);
    return dropped;
  }

  /**
   * The session id this live agent runs, if it is trusted as identity: a
   * pane whose id was minted, scraped, fd-proven or resumed. Bridge seats
   * have none until their initialize reports one (ADR 0003 Phase B).
   * @private
   */
  _identitySessionOf(agentId) {
    return this.session?.getAgent?.(agentId)?.identitySessionId || null;
  }

  /** The trusted session on this seat (local or federated spelling), or null. @private */
  _sessionOnSeat(seat) {
    const store = this.dashboardStore;
    for (const a of this.session?.getAllAgents?.() || []) {
      if (a.id === seat || store?.federate?.(a.id) === seat) return a.identitySessionId || null;
    }
    return null;
  }

  /**
   * ADR 0003 for the dashboard: curator and grant seats follow their sessions
   * onto the seats this instance gave them, and the store learns which session
   * is calling, so a seat taken over by another conversation leads nothing.
   * @private
   */
  _bindDashboardIdentity(callerAgentId) {
    const store = this.dashboardStore;
    const live = (this.session?.getAllAgents?.() || [])
      .map((a) => ({ seat: a.id, sid: a.identitySessionId || null }))
      .filter((x) => x.sid);
    try { store.rebindSessions?.(live); } catch { /* best effort; the op still runs */ }
    store.setCaller?.(callerAgentId, this._identitySessionOf(callerAgentId));
  }

  /** The live agent running this session, whatever its seat, or null. @private */
  _agentBySession(sessionId) {
    if (!sessionId) return null;
    for (const a of this.session?.getAllAgents?.() || []) {
      if (a.identitySessionId === sessionId) return a.id;
    }
    return null;
  }

  /** The live agent a persisted record belongs to right now, or null. @private */
  _liveHolderOf(rec) {
    // A record without a session has no holder until _verifyLegacy proves one;
    // its seat says nothing about who runs there now (bug-42).
    return rec.agentSessionId ? this._agentBySession(rec.agentSessionId) : null;
  }

  /** Is this persisted record this agent's own claim? @private */
  _recOwnedBy(rec, agentId) {
    return rec.agentSessionId
      ? this._agentBySession(rec.agentSessionId) === agentId
      : rec.agentId === agentId;
  }

  // Self-chosen names routing to this agent, for the federation roster
  // snapshot. Only _claimAlias writes agentAliases, so this is exactly the
  // claimed set — never the minted <type>-<host>-N spelling.
  getClaimedAliases(agentId) {
    this._rebindPersisted();
    return this._aliasesOf(agentId);
  }

  /** Every name list_agents would route; aliases:false keeps only agent ids. */
  addressableNames({ aliases = true } = {}) {
    this._rebindPersisted();
    const names = new Set();
    for (const a of this.session.getAllAgents()) {
      names.add(a.id);
      const fed = this.federationHub?.federatedIdFor?.(a.id);
      if (fed) names.add(fed);
      if (aliases) for (const n of this._aliasesOf(a.id)) names.add(n);
    }
    for (const a of this.getExternalAgents()) {
      names.add(a.id);
      if (aliases) for (const n of this._aliasesOf(a.id)) names.add(n);
    }
    for (const [id, info] of this.federationHub?.remoteAgents || []) {
      names.add(id);
      if (aliases) for (const n of (Array.isArray(info.aliases) ? info.aliases : [])) names.add(n);
    }
    return [...names];
  }

  _aliasesOf(agentId) {
    const out = [];
    for (const [name, owner] of this.agentAliases) {
      if (owner === agentId) out.push(name);
    }
    return out;
  }

  /**
   * Is this id already somebody's — a live external seat, a pane, or the
   * federated alias a pane is advertised under?
   *
   * The last one is the trap. Panes are announced to the mesh as
   * <type>-<host>-N, external seats are minted as <type>-<host>-N from a
   * counter that starts at 1, and _sendFipa resolves a local alias BEFORE it
   * looks at externalAgents — so the first daemon-spawned codex bridge in an
   * instance that already has codex panes was certain to be handed a name a
   * pane answers to. Mail for either one then went to the pane, and the bridge
   * sat on an inbox nobody could reach while its sends came back "success"
   * (bug-21). Observed from the fleet: a codex reporting as codex-projects-5
   * whose requests to codex-projects-2 arrived in its own pane.
   *
   * An external seat resolves to ITSELF through the alias map (the roster
   * publishes bridge agents with localId === federatedId), which is not a
   * collision — only a resolution to a DIFFERENT local id is.
   * @private
   */
  _externalNameIsTaken(id) {
    if (this.externalAgents.has(id)) return true;
    if (this.session?.getAgent?.(id)) return true;
    const alias = this.federationHub?.resolveLocalAlias?.(id) || null;
    return !!alias && alias !== id;
  }

  /**
   * Get all external agents
   * @returns {Object[]}
   */
  /**
   * Every name that routes to agentId, and those of them that a DIFFERENT
   * local agent answers to — sends to a shadowed name reach that agent, not
   * this one (bug-21). Self-chosen aliases first.
   * @private
   */
  _routableNames(agentId) {
    const federatedId = this.federationHub?.federatedIdFor?.(agentId) || null;
    const routable = [...this._aliasesOf(agentId), agentId];
    if (federatedId && federatedId !== agentId) routable.push(federatedId);
    const shadowed = routable.filter((id) => {
      const local = this.federationHub?.resolveLocalAlias?.(id) || null;
      return !!local && local !== id && local !== agentId;
    });
    return { routable, shadowed };
  }

  getExternalAgents() {
    return Array.from(this.externalAgents.entries()).map(([id, info]) => ({
      id,
      type: info.type,
      host: info.host,
      registeredAt: info.registeredAt
    }));
  }

  /**
   * Send JSON-RPC result
   * @private
   */
  _sendResult(socket, id, result) {
    const response = JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n';
    socket.write(response);
  }

  /**
   * Send JSON-RPC error
   * @private
   */
  _sendError(socket, id, code, message) {
    const response = JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code, message }
    }) + '\n';
    socket.write(response);
  }

  /**
   * Find the socket for a given agent ID
   * @private
   */
  /**
   * Whether an agent can be reached through THIS server — a live bridge
   * connection that identified as it, or a registered external seat.
   *
   * The companion to IPCHub.isAgentConnected, and the half that was missing:
   * claude/codex agents connect to the MCP socket, never to IPCHub's master
   * socket, so they live in `clients`/`externalAgents` and not in
   * `agentSockets`. A caller that asks only IPCHub whether an agent is
   * reachable gets `false` for every agent on the box.
   * @param {string} agentId
   * @returns {boolean}
   */
  isAgentReachable(agentId) {
    if (!agentId) return false;
    const socket = this._findSocketForAgent(agentId);
    return !!socket && !socket.destroyed;
  }

  _findSocketForAgent(agentId) {
    // Check session agents (via clients map)
    for (const [socket, state] of this.clients) {
      if (state.agentId === agentId) {
        return socket;
      }
    }
    // Check external agents
    const external = this.externalAgents.get(agentId);
    if (external?.socket) {
      return external.socket;
    }
    return null;
  }

  /**
   * Send MCP notification to a socket
   * @private
   */
  _sendNotification(socket, method, params) {
    if (!socket || socket.destroyed) return false;
    const notification = JSON.stringify({
      jsonrpc: '2.0',
      method,
      params
    }) + '\n';
    try {
      socket.write(notification);
      return true;
    } catch (err) {
      // Socket might be closed, ignore
      return false;
    }
  }

  /**
   * Notify an agent that they have a new message.
   *
   * Pushes a Claude Code "channel" event (notifications/claude/channel). When
   * the client negotiated the capability and was launched with the channel
   * enabled, it injects the content as an out-of-turn <channel> block, waking
   * the agent immediately without a PTY keystroke. If the client doesn't
   * understand the notification (older build, unsupported backend, or channels
   * not enabled), it's silently dropped — the message is still queued for
   * get_pending_messages and the Stop hook still peeks it at turn end, so
   * delivery degrades gracefully rather than failing.
   *
   * The previous tools/list_changed notification is gone: it never reached the
   * client (the stdio bridge dropped server-initiated notifications) and
   * re-fetching the tool list on every message was the wrong signal anyway.
   *
   * @param {string} agentId
   * @param {Object} message - The FIPA message
   */
  /**
   * Whether an agent is mid-turn for the purpose of suppressing channel pushes.
   * Honours the sliding TTL: a busy flag with no activity for busyTtlMs is
   * treated as stale (the agent went idle without a clean idle signal) and
   * self-cleared, so pushes can resume. A genuinely-running turn keeps the
   * window fresh via _touchBusy on each tool call and never expires here.
   * @private
   */
  _isBusy(agentId) {
    if (!this.busyAgents.has(agentId)) return false;
    const touched = this.busyTouched.get(agentId) || 0;
    if (Date.now() - touched > this.busyTtlMs) {
      // Stale: clear so subsequent checks are O(1) and pushes resume.
      this.busyAgents.delete(agentId);
      this.busyTouched.delete(agentId);
      return false;
    }
    return true;
  }

  /**
   * Attach ADR 0004 hints to a tool result. Keyed by the agent's CLI session
   * (ADR 0003), else its seat. A hint failure never fails the tool call.
   * @private
   */
  _withHints(agentId, tool, args, result) {
    try {
      this.hints ||= new HintEngine();
      const key = this.session.getAgent?.(agentId)?.agentSessionId || agentId;
      return this.hints.apply(key, tool, args, result);
    } catch {
      return result;
    }
  }

  /**
   * Slide the busy window for an agent that is currently busy. Called on each
   * tool call so a long but active turn never trips the stale-busy TTL. No-op
   * for agents that aren't busy (don't resurrect a cleared flag).
   * @private
   */
  _touchBusy(agentId) {
    if (agentId && this.busyAgents.has(agentId)) {
      this.busyTouched.set(agentId, Date.now());
    }
  }

  /**
   * Trace a channel-push drop that is EXPECTED in normal operation (busy
   * suppression, non-claude target). Off by default to keep the shared
   * bukowski.log quiet; set BUKOWSKI_DEBUG_PUSH=1 to surface every drop when
   * diagnosing a "message didn't push" report. The no-socket drop is logged
   * unconditionally instead — that one is always an anomaly.
   * @private
   */
  _debugPush(agentId, reason) {
    if (!process.env.BUKOWSKI_DEBUG_PUSH) return;
    console.error(`[push] suppressed for ${agentId}: ${reason}`);
  }

  /**
   * Re-push every queued message for an agent that hasn't yet landed on the
   * channel. Called when an agent transitions busy→idle: messages that arrived
   * mid-turn were suppressed (thinking-block safety) and notifyNewMessage does
   * not retry, so without this an idle recipient never gets the live <channel>
   * block — the message only surfaces at the next turn boundary (which, for an
   * agent now sitting idle, may never come). notifyNewMessage re-checks the
   * busy gate (now clear) and marks _channelDelivered on success so the hook
   * peek won't double-deliver. Safe to call when the queue is empty.
   * @private
   */
  _flushPendingPushes(agentId) {
    const queue = this.messageQueues.get(agentId);
    if (!queue || queue.length === 0) return;
    for (const message of queue) {
      if (message._channelDelivered) continue;
      this.notifyNewMessage(agentId, message);
    }
  }

  notifyNewMessage(agentId, message) {
    // Channels are a Claude Code feature; codex/gemini clients don't implement
    // notifications/claude/channel and just ignore it. Only push to claude.
    if (!this._isClaudeAgent(agentId)) {
      this._debugPush(agentId, 'not-a-claude-agent');
      return;
    }
    // SAFETY: never inject an out-of-turn <channel> block while the agent is
    // mid-turn. Its open assistant message carries `thinking` blocks that must
    // be re-sent verbatim; a channel injection there corrupts them and the API
    // rejects the next request (400 thinking-blocks-cannot-be-modified). The
    // message stays queued (NOT marked _channelDelivered), so the Stop hook
    // delivers it at the safe turn boundary. Idle agents get the immediate push.
    if (this._isBusy(agentId)) {
      this._debugPush(agentId, 'busy-suppressed');
      return;
    }
    // A quiet message (a reaction) never wakes: it waits for the next drain.
    if (message?._meta?.quiet) {
      this._debugPush(agentId, 'quiet');
      return;
    }
    // The agent asked for quiet. The message is already queued, so this costs
    // it nothing but the interruption (setNotifications).
    if (this.isMuted(agentId)) {
      this._debugPush(agentId, 'muted');
      return;
    }
    // Broadcast the channel event to EVERY connection this agent holds: the
    // channel connection (plugin server, role=channel) injects it as a <channel>
    // block; a tools-only connection ignores the unknown notification. We don't
    // try to pick "the" right socket because the dual-connection plugin setup
    // makes that brittle — a wrong guess silently drops the push. Broadcasting
    // is harmless and robust.
    //
    // This push is PURELY ADDITIVE. Delivery is guaranteed by the queue + the
    // Stop/UserPromptSubmit hooks; a channel push is fire-and-forget with no ack,
    // so we never mark anything "delivered" here. If the channel injects too, the
    // consumer can dedup against the inbox via the channel's inbox_id meta.
    const sockets = new Set();
    const chan = this.channelSockets.get(agentId);
    if (chan) sockets.add(chan);
    for (const [sock, st] of this.clients) {
      if (st.agentId === agentId) sockets.add(sock);
    }
    if (sockets.size === 0) {
      // ANOMALY: a claude agent with no channel socket AND no tools socket. The
      // channel plugin connects once at startup and stays, so an idle agent
      // should always have one — if it doesn't, the live push is silently lost
      // and delivery falls back to the next turn-boundary hook peek (the exact
      // "idle agent never got the FIPA" symptom). Log unconditionally; this is
      // rare and actionable (usually an id-mismatch between the FIPA `to` and
      // the socket's registered agentId, or a dropped channel connection).
      console.error(
        `[push] no socket for ${agentId} — channel push dropped, `
        + `falling back to hook peek (channelSockets=${this.channelSockets.has(agentId)}, `
        + `knownAgentIds=[${[...new Set([...this.clients.values()].map(s => s.agentId).filter(Boolean))].join(',')}])`
      );
      return;
    }
    const { content, meta } = this._buildChannelEvent(agentId, message);
    let sent = false;
    for (const sock of sockets) {
      if (this._sendNotification(sock, 'notifications/claude/channel', { content, meta })) sent = true;
    }
    // Mark delivered so the Stop/UserPromptSubmit hooks don't re-surface (and
    // double-deliver) what the channel already injected as a <channel> block.
    // Only when a write actually landed: a dead connection means the channel
    // didn't carry it, so the hook safety net must still fire. The bare
    // (dangerous-flag) channel is a single reliable connection, so this holds;
    // get_pending_messages still returns everything on an explicit pull.
    if (sent) message._channelDelivered = true;
  }

  /**
   * Courtesy wake for a coordination event (sibling of notifyNewMessage, for
   * the event bus instead of the FIPA queue).
   *
   * Differences from the FIPA push, all because events are consume-at-leisure:
   *   - carries NO payload — just "you have pending events on <topic>, call
   *     event_poll". event_poll is the authoritative delivery path; the wake
   *     only saves an idle agent from waiting until its next turn to notice.
   *   - marks nothing _channelDelivered — there is no stop-hook safety net for
   *     events (by design: they must never block a stop), so nothing to dedup.
   *   - skips busy agents (same thinking-block safety as FIPA); the event sits
   *     in the queue and the agent drains it on its own schedule — no loss.
   * Coalesced upstream: EventBus only emits 'wake' on the empty→non-empty
   * transition, so a burst is one nudge, re-armed after event_poll.
   * @private
   */
  /**
   * Event-side sibling of _flushPendingPushes: called on busy→idle. If the
   * agent's event queue is non-empty, re-fire the courtesy nudge that the
   * busy gate suppressed. The EventBus queue is keyed by FEDERATED id while
   * turn_state reports the LOCAL id, so map forward; fall back to the id
   * as-given for agents outside the local roster.
   * @private
   */
  _flushPendingEventNudges(agentId) {
    const fedId = this.federationHub?.federatedIdFor?.(agentId) || agentId;
    const q = this.eventBus?.queues?.get(fedId);
    if (!q || q.events.length === 0) return;
    const lastTopic = q.events[q.events.length - 1].topic;
    this.notifyNewEvent(fedId, lastTopic);
  }

  notifyNewEvent(agentId, topic) {
    // `agentId` arrives FEDERATED (claude-<host>-N) — the EventBus keys
    // subscriptions/queues by federated id (see event_subscribe). Socket,
    // claude-check and busy lookups are all keyed by the LOCAL id, so map back;
    // the queue stays keyed federated. A no-roster fallback leaves it as-is.
    const fedId = agentId;
    const localId = this.federationHub?.resolveLocalAlias?.(fedId) || fedId;
    if (!this._isClaudeAgent(localId)) return;
    if (this._isBusy(localId)) return; // catch it on the next poll
    const sockets = new Set();
    const chan = this.channelSockets.get(localId);
    if (chan) sockets.add(chan);
    for (const [sock, st] of this.clients) {
      if (st.agentId === localId) sockets.add(sock);
    }
    if (sockets.size === 0) return;
    const pending = (this.eventBus.queues.get(fedId)?.events || []).length;
    const content = [
      `Coordination event pending on topic '${topic}'`,
      `${pending} event(s) in your event queue. Call event_poll to drain (facts only — not a message, no reply needed).`,
    ].join('\n');
    const meta = { topic: String(topic), kind: 'event', queue_size: String(pending) };
    for (const sock of sockets) {
      this._sendNotification(sock, 'notifications/claude/channel', { content, meta });
    }
  }

  /**
   * Whether an agent id refers to a claude agent (session or external bridge).
   * Used to limit channel pushes to clients that actually support them.
   * @private
   */
  _isClaudeAgent(agentId) {
    const sessionAgent = this.session.getAgent?.(agentId);
    if (sessionAgent) return sessionAgent.type === 'claude';
    const external = this.externalAgents.get(agentId);
    if (external) return external.type === 'claude';
    return false;
  }

  /**
   * Build the {content, meta} for a channel event from a FIPA message.
   * meta keys must be identifiers (letters/digits/underscore) and values must
   * be strings — the client turns them into <channel> tag attributes and
   * silently drops anything else. The `source` attribute is added by the
   * client from our server name ("bukowski"), so we don't set it here.
   * @private
   */
  _buildChannelEvent(agentId, message) {
    const sender = message?.sender?.name || 'unknown';
    const perf = message?.performative || 'inform';
    const convId = message?.conversationId;

    let body;
    if (typeof message?.content === 'string') {
      body = message.content;
    } else if (message?.content == null) {
      body = '';
    } else {
      body = JSON.stringify(message.content, null, 2);
    }

    // Keep short messages inline; for long ones, point at get_pending_messages
    // rather than dumping a wall of text into the agent's context.
    const MAX_INLINE = 1000;
    const truncated = body.length > MAX_INLINE;
    const shown = truncated ? `${body.slice(0, MAX_INLINE)}…` : body;

    const lines = [`FIPA ${perf} from ${sender}:`];
    if (shown) lines.push('', shown);
    if (truncated) lines.push('', '(truncated — call get_pending_messages for the full text)');
    lines.push('', 'Reply with the fipa_* tools.');

    const meta = { sender, performative: perf };
    // The inbox id keys this push to its queue entry, so a consumer can dedup
    // the channel block against a later get_pending_messages pull (same _id).
    if (message?._id) meta.inbox_id = String(message._id);
    if (convId) meta.conversation_id = String(convId);
    const queue = this.messageQueues.get(agentId);
    if (queue) meta.queue_size = String(queue.length);

    return { content: lines.join('\n'), meta };
  }

  /**
   * Send a custom notification to an agent (for future async support)
   * @param {string} agentId
   * @param {string} method - Notification method name
   * @param {Object} params - Notification parameters
   */
  notifyAgent(agentId, method, params = {}) {
    const socket = this._findSocketForAgent(agentId);
    if (socket) {
      this._sendNotification(socket, method, params);
    }
    // Also emit event for local handlers
    this.emit('agent:notification', { agentId, method, params });
  }
}

module.exports = { MCPServer };
