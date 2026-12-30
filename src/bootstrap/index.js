/**
 * Bootstrap module - CLI parsing, agent config, splash screen, CLI discovery
 */

const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const os = require('os');
const crypto = require('crypto');

// Socket discovery paths for MCP bridge
const SOCKETS_DIR = path.join(os.homedir(), '.bukowski', 'sockets');
const SOCKET_DISCOVERY_FILE = path.join(SOCKETS_DIR, String(process.pid));
const LEGACY_SOCKET_FILE = path.join(os.homedir(), '.bukowski-mcp-socket');
// Sidecar metadata for the per-pid discovery file. Kept SEPARATE so the pid
// file stays a bare socket path: an older bridge reads it unchanged.
const SOCKET_META_FILE = `${SOCKET_DISCOVERY_FILE}.meta`;

// Load quotes from quotes.txt
function loadQuotes(quotesPath) {
  try {
    const raw = fs.readFileSync(quotesPath, 'utf8');
    return raw.split(/\n\n+/).filter(Boolean).map(block => {
      const lines = block.trim().split('\n');
      const author = lines.pop().replace(/^—\s*/, '');
      const text = lines.join(' ');
      return { text, author };
    });
  } catch {
    return [{ text: "Let there be light.", author: "bukowski" }];
  }
}

// Show splash screen with random quote
function showSplash(quotes) {
  const QUOTES = quotes || [{ text: "Let there be light.", author: "bukowski" }];
  const quote = QUOTES[Math.floor(Math.random() * QUOTES.length)];
  const cols = process.stdout.columns || 80;
  const rows = process.stdout.rows || 24;

  const lines = quote.text.match(new RegExp(`.{1,${cols - 4}}(\\s|$)`, 'g')) || [quote.text];
  const authorLine = `— ${quote.author}`;

  const startRow = Math.floor((rows - lines.length - 2) / 2);

  let frame = '\x1b[2J\x1b[H';
  frame += '\x1b[?25l';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const col = Math.floor((cols - line.length) / 2);
    frame += `\x1b[${startRow + i};${col}H\x1b[3m${line}\x1b[0m`;
  }

  const authorCol = Math.floor((cols - authorLine.length) / 2);
  frame += `\x1b[${startRow + lines.length + 1};${authorCol}H\x1b[2m${authorLine}\x1b[0m`;

  process.stdout.write(frame);
}

// Find Claude CLI path
function findClaudePath() {
  try {
    const claudeBin = execSync('readlink -f "$(which claude)"', { encoding: 'utf8' }).trim();
    const claudeDir = path.dirname(claudeBin);
    return path.join(claudeDir, 'cli.js');
  } catch {
    return 'claude'; // Fallback
  }
}

// Find Codex CLI path
function findCodexPath() {
  try {
    const codexBin = execSync('readlink -f "$(which codex)"', { encoding: 'utf8' }).trim();
    return codexBin;
  } catch {
    return null; // Not installed
  }
}

// FIPA reminder prompt for agents
const FIPA_REMINDER = `You run inside bukowski, a multi-agent terminal: other agents run alongside you, local and on federated peers. BE BRIEF in all coordination — facts and asks only, no prose or pleasantries; put detail in the ref'd artifact, not the message. Four MCP surfaces:

1. MESSAGING (FIPA) — talk to an agent. list_agents to discover; address by the returned id (local "claude-1", remote "claude-<host>-1"). Send by intent: fipa_inform (fact, no reply), fipa_request (do something), fipa_query_if (yes/no), fipa_query_ref (a value), fipa_propose/agree/refuse/cfp (negotiate). Pass conversationId to thread a reply. get_pending_messages drains your inbox (you're nudged, but may poll anytime). Use messages for claims-with-evidence; durable state → dashboard, status facts → events.

2. DASHBOARD (dashboard_*) — shared cross-machine board of durable state: goals, roadmap, work entries (tasks/bugs/todos/adrs/tips). Read: dashboard_digest{projectId} or dashboard_query{projectId,...}. Write your own work: dashboard_set_entry{projectId,repo,category,oneliner,refs} for a repo you're resident on (oneliner ≤80 chars; actionable categories need ≥1 grounding ref). Entries are pointers, not prose. tips carry a body (≤1500 chars) + tags. Also close/comment/promote/link/set_goal/set_roadmap.

3. EVENTS (event_*) — timestamped coordination facts; never block your stop-hook. event_publish{topic, payload} (topic "kind[:scope]:name", payload JSON ≤4096b). event_subscribe{pattern} ("*"=one segment, trailing "*"=the rest; returns the backlog inline). event_poll drains pending. Dashboard mutations auto-publish to dashboard:<project>:entries. On joining shared work: subscribe the project stream and publish your own milestones to the agreed topics so others gate on them instead of polling you.

4. HUMAN (notify_user) — reach the owner off-terminal: ChatPane plus the bukowski app on their phone, maybe read aloud. Only answers to what they asked and decisions blocked on them; never status. Pass re; a choice goes in options {key: label}, and the reply is a key or free text. Replies arrive as FIPA from "user". An ADR/plan for their review → submit_for_review; the verdict comes back the same way. A plain yes/no → fipa_query_if to "user": the phone shows 👍/👎 and the answer returns as agree/refuse. Emoji reactions arrive quietly in your inbox: they never wake you.

Out of your scope? Ask the responsible agent (list_agents) instead of guessing.`;

const FIPA_REMINDER_INLINE = FIPA_REMINDER.replace(/\n+/g, '. ');

// Paths to bukowski's hook scripts for Claude Code agents. Each hook peeks
// the FIPA queue and surfaces pending messages, but they fire at different
// points in the turn lifecycle and apply different filters:
//
//   UserPromptSubmit: any pending message visible at prompt submit
//                     (additionalContext on the user turn).
//   Stop:             any pending message at turn end — block the stop with
//                     a continuation reason so Claude drains on the next turn.
//
// A PostToolUse hook used to inject pending performatives *mid-turn*, but that
// modified the open assistant turn's thinking blocks and triggered API 400
// "`thinking` blocks ... cannot be modified" errors under interleaved thinking.
// It is no longer registered (see mcp/hooks/posttool-use.js); the Stop hook
// already peeks every performative at the safe turn boundary, so delivery is
// intact — only sub-turn latency is given up.
//
// Resolved once at module load; passed via --settings JSON so each spawned
// Claude agent gets event-driven delivery without PTY-injected text.
const MCP_BRIDGE_SCRIPT = path.resolve(__dirname, '..', 'mcp', 'bukowski-mcp-bridge.js');

/**
 * Tell a codex pane's MCP bridge which agent it belongs to.
 *
 * codex runs a machine-global app-server-daemon, and the daemon — not the pane
 * — spawns the MCP bridge. So the bridge is nowhere in the pane's process tree
 * and cannot be matched to it: it falls through to the external-agent path and
 * is minted a SEAT (codex-projects-4) distinct from the pane it serves
 * (codex-1). One agent, two identities, and the consequences filled a week:
 * the seat number changes on every instance restart, daemon bounce and /clear;
 * mail to the pane wakes the agent but truncates at 200 chars and lands in a
 * queue nothing drains; mail to the seat carries the full text but raises no
 * notification at all, because a seat has no pty and codex has no channel
 * support. There is no single address that both wakes and delivers (bug-28),
 * and a retired seat number silently becomes some other agent's pane alias
 * (bug-21).
 *
 * The cure is to stop guessing: codex honours `-c key=value` overrides of its
 * own config per invocation, and the daemon spawns the server from that config,
 * so we can hand the bridge its pane id on the command line. The bridge then
 * declares that id at initialize, the server takes an explicit agentId ahead of
 * everything else, and no seat is minted — one identity that the PTY nudge
 * wakes and get_pending_messages reads.
 *
 * Trust note: `agentId` is taken at face value by the server, so a local
 * process could claim to be codex-1. That is not new — BUKOWSKI_AGENT_ID is
 * equally forgeable and equally local — but it is why this is passed only for
 * panes we spawn ourselves.
 *
 * BUKOWSKI_NO_PANE_BINDING=1 opts out, leaving the old external-seat behaviour.
 * @param {object} agentTypes
 * @param {string} type
 * @param {string} agentId - the pane's id, e.g. "codex-2"
 * @returns {string[]} args to prepend (before any subcommand), or []
 */
function getPaneBindingArgs(agentTypes, type, agentId) {
  const cfg = agentTypes?.[type];
  if (!cfg?.bindsBridgeToPane) return [];
  if (!agentId || process.env.BUKOWSKI_NO_PANE_BINDING === '1') return [];
  // The override must name a COMPLETE server: overriding args alone would
  // leave a config without a command if the user has no bukowski entry yet.
  // These are the same values install.js writes.
  return [
    '-c', 'mcp_servers.bukowski.command="node"',
    '-c', `mcp_servers.bukowski.args=${JSON.stringify([MCP_BRIDGE_SCRIPT, '--agent-id', agentId])}`,
  ];
}

const FIPA_CLAUDE_USERPROMPT_HOOK = path.resolve(__dirname, '..', 'mcp', 'hooks', 'userprompt-submit.js');
const FIPA_CLAUDE_STOP_HOOK = path.resolve(__dirname, '..', 'mcp', 'hooks', 'stop.js');
const FIPA_CLAUDE_SETTINGS_JSON = JSON.stringify({
  hooks: {
    UserPromptSubmit: [
      {
        hooks: [
          { type: 'command', command: `node ${FIPA_CLAUDE_USERPROMPT_HOOK}` }
        ]
      }
    ],
    Stop: [
      {
        hooks: [
          { type: 'command', command: `node ${FIPA_CLAUDE_STOP_HOOK}` }
        ]
      }
    ]
  }
});

// Whether Claude Code channels are enabled for spawned claude agents.
// On by default; BUKOWSKI_NO_CHANNELS=1 (or "true") falls back to the
// PTY/Stop-hook delivery path only. Shared by the launch args and the
// FIPA delivery code so the PTY nudge isn't sent redundantly when the
// channel push already wakes the agent.
function channelsEnabled() {
  const v = process.env.BUKOWSKI_NO_CHANNELS;
  return v !== '1' && v !== 'true';
}

// Create agent type configurations
function createAgentTypes(claudePath, codexPath) {
  const claudeEntrypointExists = claudePath && claudePath !== 'claude' && fs.existsSync(claudePath);
  const claudeCommand = claudeEntrypointExists ? 'node' : 'claude';
  const claudeArgs = claudeEntrypointExists ? [claudePath] : [];
  const claudeHookArgs = (
    fs.existsSync(FIPA_CLAUDE_USERPROMPT_HOOK) &&
    fs.existsSync(FIPA_CLAUDE_STOP_HOOK)
  ) ? ['--settings', FIPA_CLAUDE_SETTINGS_JSON] : [];

  // Claude Code "channels": opt the spawned agent into the bukowski channel so
  // the MCP server can push notifications/claude/channel events that inject the
  // message out-of-turn as a <channel> block — no PTY keystroke. Preferred is
  // the QUIET plugin form `--channels plugin:bukowski-channel@bukowski` (no
  // per-launch notice). That only registers if the plugin is on the effective
  // channel allowlist — which for a custom plugin means `allowedChannelPlugins`
  // in /etc/claude-code/managed-settings.json (a managed-tier key; not honored
  // in ~/.claude/settings.json). channelPluginRef() returns the ref when the
  // plugin is enabled; if it isn't set up we fall back to the research-preview
  // `--dangerously-load-development-channels server:bukowski` (loads the bare
  // connection as the channel — works, but prints a notice each launch).
  // BUKOWSKI_NO_CHANNELS=1 disables channels entirely (PTY/Stop-hook delivery).
  let channelArgs = [];
  if (channelsEnabled()) {
    let pluginRef = null;
    try { pluginRef = require('../mcp/install').channelPluginRef(); } catch { /* fall back */ }
    channelArgs = pluginRef
      ? ['--channels', pluginRef]
      : ['--dangerously-load-development-channels', 'server:bukowski'];
  }

  return {
    claude: {
      command: claudeCommand,
      args: [...claudeArgs, ...claudeHookArgs, ...channelArgs],
      name: 'Claude',
      promptFlag: '--append-system-prompt',
      // Claude accepts --session-id <uuid>, so bukowski can MINT the id and
      // know it, instead of guessing afterwards from transcript mtimes.
      ownsSessionId: true,
      getResumeArgs: (sessionId) => sessionId
        ? ['--resume', sessionId]
        : ['--continue']
    },
    codex: {
      command: 'node',
      args: codexPath ? [codexPath] : [],
      name: 'Codex',
      promptFlag: null,
      // Its bridge is spawned by the machine-global daemon, so it must be TOLD
      // which pane it serves; see getPaneBindingArgs.
      bindsBridgeToPane: true,
      // No known conversation means START A FRESH ONE, never `resume --last`.
      // codex conversations live in the machine-global app-server-daemon, so
      // "the last conversation" is the same one for every pane in every
      // workspace: two codex panes restored without ids both resolve to it,
      // the first wins and the second gets "this conversation is open in
      // another app". Worse, the id then gets CAPTURED into both panes'
      // sessions, so one agent's conversation is saved as another's — observed
      // 2026-10-30 with 01a1646c (created in azra-agent) stored as codex-1 of
      // both the projects and managed sessions, and a projects Guardian thread
      // stored as azra-agent's. A fresh session is always correct; borrowing
      // the newest one is a guess that silently crosses agents.
      getResumeArgs: (sessionId) => (sessionId ? ['resume', sessionId] : [])
    },
    gemini: {
      command: 'gemini',
      args: ['-i', FIPA_REMINDER_INLINE],
      name: 'Gemini',
      promptFlag: null,
      getResumeArgs: (sessionId) => sessionId
        ? ['-r', sessionId]
        : ['-r', 'latest']
    }
  };
}

/**
 * Args that pin a freshly spawned agent to a session id WE choose, plus that
 * id so the caller can record it.
 *
 * Why this exists: captureAgentSessions used to discover a claude agent's
 * session by scanning ~/.claude/projects/<cwd>/ for the newest .jsonl, handing
 * picks out in spawnedAt order with an exclusion set to avoid duplicates. With
 * two claude panes in one cwd that is not merely unreliable, it is reliably
 * WRONG: the earliest-spawned agent takes whichever transcript was written
 * last — usually the OTHER pane's, since that is the one that just spoke — and
 * the exclusion set then hands the leftover to its sibling. Both agents resume
 * each other's history on the next restore. The codex branch of that function
 * already refused mtime guessing for this exact reason and asks the kernel
 * instead; claude kept guessing.
 *
 * Minting the id up front removes the guess.
 *
 * Returns no args when the caller already passes a resume/continue flag:
 * claude will not accept --session-id alongside those, and the id is not ours
 * to choose in that case.
 */
function getFreshSessionArgs(agentTypes, type, existingArgs = []) {
  const cfg = agentTypes?.[type];
  if (!cfg?.ownsSessionId) return { args: [], sessionId: null };
  const CONFLICTING = ['--session-id', '--resume', '-r', '--continue', '-c', '--from-pr'];
  if ((existingArgs || []).some((a) => CONFLICTING.includes(a))) {
    return { args: [], sessionId: null };
  }
  const sessionId = crypto.randomUUID();
  return { args: ['--session-id', sessionId], sessionId };
}

/**
 * Get FIPA prompt args for an agent type
 * @param {Object} agentTypes - The AGENT_TYPES object
 * @param {string} agentType - Type of agent
 * @param {string[]} existingArgs - Existing args
 * @returns {string[]} Args to append
 */
function getFIPAPromptArgs(agentTypes, agentType, existingArgs) {
  const config = agentTypes[agentType];
  if (!config) return [];

  if (agentType === 'gemini') {
    return [];
  }

  if (!config.promptFlag) return [];

  if (existingArgs.includes(config.promptFlag)) {
    return [];
  }

  return [config.promptFlag, FIPA_REMINDER];
}

/**
 * Resolve agent type from string argument
 * @param {Object} agentTypes - The AGENT_TYPES object
 * @param {string} arg - User input
 * @returns {string|null} Agent type or null if invalid
 */
function resolveAgentType(agentTypes, arg) {
  if (!arg) return 'claude'; // default
  const type = arg.toLowerCase();
  // Virtual pane types — not PTY-backed agents in AGENT_TYPES, but valid
  // `:split` targets (the split handler routes them to their pane factory).
  if (type === 'chat' || type === 'dashboard') return type;
  if (agentTypes[type] && agentTypes[type].command) {
    return type;
  }
  return null; // invalid type
}

// Parse CLI arguments
function parseArgs() {
  const args = process.argv.slice(2);
  const result = {
    restore: null,
    sessionName: null,
    single: false,
    join: null,
    ugly: false,
    withTatr: false,
    tatrBridge: false,
    agentArgs: []
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--single' || arg === '-1') {
      result.single = true;
    } else if (arg === '--restore' || arg === '--resume' || arg === '-r') {
      const nextArg = args[i + 1];
      if (nextArg && !nextArg.startsWith('-')) {
        result.restore = nextArg;
        i++;
      } else {
        result.restore = 'latest';
      }
    } else if (arg === '--session' || arg === '-s') {
      const nextArg = args[i + 1];
      if (nextArg && !nextArg.startsWith('-')) {
        result.sessionName = nextArg;
        i++;
      }
    } else if (arg === '--join' || arg === '-j') {
      // Join a remote bukowski's federation over SSH: forward fed sockets
      // both ways and register static peers so the two mesh across the net.
      const nextArg = args[i + 1];
      if (nextArg && !nextArg.startsWith('-')) {
        result.join = nextArg;
        i++;
      }
    } else if (arg === '--ugly') {
      // Constrained-terminal mode: collapse emoji clusters to BMP-safe "··"
      // placeholders so old emulators (ConnectBot on Android) don't crash their
      // VT parser on Claude's astral/ZWJ emoji. Same as BUKOWSKI_BMP_ONLY=1.
      result.ugly = true;
    } else if (arg === '--with-tatr') {
      // Use the tatr-style per-entry git-backed dashboard store for THIS session
      // (isolated spike; see docs/adr/0001). Same as BUKOWSKI_WITH_TATR=1.
      result.withTatr = true;
    } else if (arg === '--with-tatr-bridge') {
      // Phase-3 bridged mode: operate the SHARED legacy dashboard (interop with
      // legacy peers) plus a per-entry git mirror. Same as BUKOWSKI_WITH_TATR=1
      // BUKOWSKI_TATR_MODE=bridge.
      result.withTatr = true;
      result.tatrBridge = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`bukowski - multi-agent terminal

Usage: bukowski [options] [-- agent-args...]

Options:
  -1, --single             Single-pane mode (legacy, no splits)
  -r, --restore [id|name]  Restore a saved session (default: latest)
      --resume             Alias for --restore
  -s, --session <name>     Set session name
  -j, --join <endpoint>    Federate with a remote bukowski over SSH
                           (e.g. user@host:2222 or an ssh_config alias)
      --ugly               BMP-safe rendering: collapse emoji to "··" so old
                           terminals (ConnectBot) don't crash on astral/ZWJ
                           emoji. Same as BUKOWSKI_BMP_ONLY=1.
      --with-tatr          Use the tatr-style per-entry git-backed dashboard
                           store for this session (isolated). Same as
                           BUKOWSKI_WITH_TATR=1.
      --with-tatr-bridge   Bridged: shared legacy dashboard (interop with legacy
                           peers) plus a per-entry git mirror.
  -h, --help               Show this help

Session Commands (in normal mode, type :):
  :w [name]                Save session (optionally with new name)
  :wq, :x                  Save and quit
  :sessions                List saved sessions
  :restore <id|name>       Show restore instructions
  :name <name>             Rename current session

Examples:
  bukowski                           Start new session (multi-pane)
  bukowski --single                  Start single-pane mode
  bukowski --restore                 Restore most recent session
  bukowski --restore myproject       Restore session named "myproject"
  bukowski -s "My Project"           Start new session with name
`);
      process.exit(0);
    } else if (arg === '--debug-enable-compensations') {
      // Bukowski-only flag, don't pass to agents (handled by Compositor)
      continue;
    } else if (arg === '--') {
      result.agentArgs = args.slice(i + 1);
      break;
    } else {
      result.agentArgs.push(arg);
    }
  }

  return result;
}

module.exports = {
  // Constants
  SOCKETS_DIR,
  SOCKET_DISCOVERY_FILE,
  SOCKET_META_FILE,
  LEGACY_SOCKET_FILE,
  getFreshSessionArgs,
  getPaneBindingArgs,
  MCP_BRIDGE_SCRIPT,
  FIPA_REMINDER,
  FIPA_REMINDER_INLINE,

  // CLI discovery
  findClaudePath,
  findCodexPath,

  // Agent config
  createAgentTypes,
  getFIPAPromptArgs,
  resolveAgentType,
  channelsEnabled,

  // Splash
  loadQuotes,
  showSplash,

  // CLI parsing
  parseArgs
};
