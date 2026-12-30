#!/usr/bin/env node
// bukowski multi-agent terminal - v1.1

const path = require('path');
const fs = require('fs');

// Bootstrap module
const {
  SOCKETS_DIR,
  SOCKET_DISCOVERY_FILE,
  SOCKET_META_FILE,
  getFreshSessionArgs,
  getPaneBindingArgs,
  LEGACY_SOCKET_FILE,
  FIPA_REMINDER,
  findClaudePath,
  findCodexPath,
  createAgentTypes,
  getFIPAPromptArgs,
  resolveAgentType,
  channelsEnabled,
  loadQuotes,
  showSplash,
  parseArgs
} = require('./src/bootstrap');
const os = require('os');

const { Session } = require('./src/core/Session');
const { Agent } = require('./src/core/Agent');
const { ChatAgent } = require('./src/core/ChatAgent');
const { DashboardAgent } = require('./src/core/DashboardAgent');
const { LayoutManager } = require('./src/layout/LayoutManager');
const { Compositor } = require('./src/core/Compositor');
const { InputRouter } = require('./src/input/InputRouter');
const { IPCHub } = require('./src/ipc/IPCHub');
const { FIPAHub } = require('./src/acl/FIPAHub');
const { TabBar } = require('./src/ui/TabBar');
const { ChatPane } = require('./src/ui/ChatPane');
const { ConversationList } = require('./src/ui/ConversationList');
const { ConversationPicker } = require('./src/ui/ConversationPicker');
const { LayoutNode } = require('./src/layout/LayoutNode');
const { RegisterManager } = require('./src/input/RegisterManager');
const { findLatestSession, liveClaudeSessions } = require('./src/utils/agentSessions');
const { OverlayManager } = require('./src/ui/OverlayManager');
const { MCPServer } = require('./src/mcp/MCPServer');
const { PeerRegistry } = require('./src/federation/PeerRegistry');
const { FederationHub } = require('./src/federation/FederationHub');
const { createPresence } = require('./src/events/presence');
const { SshJoin } = require('./src/federation/sshJoin');
const { machineHost: resolveMachineHost } = require('./src/utils/host');
const { FIPAMessage: FIPAMessageClass } = require('./src/acl/FIPAMessage');
const {
  extractSelectedText,
  extractLines,
  extractWord,
  extractToEndOfLine,
  extractFromStartOfLine,
  isWordChar,
  moveWordForward,
  moveWordEnd,
  moveWordBackward,
  findCharOnLine
} = require('./src/utils/bufferText');
const {
  cellColFromCharIdx,
  charIdxFromCellCol,
  lineCellCount,
  lastGraphemeCellCol,
  stepGraphemeLeft,
  stepGraphemeRight,
} = require('./src/utils/cellCoord');
const { TerminalManager } = require('./src/core/TerminalManager');
const { CommandExecutor } = require('./src/core/CommandExecutor');
const { ActionDispatcher } = require('./src/handlers');

// Initialize agent types with discovered CLI paths
const claudePath = findClaudePath();
const codexPath = findCodexPath();
const AGENT_TYPES = createAgentTypes(claudePath, codexPath);

// Lazy-initialized UI singletons (set later in startup)
let chatPane = null;
let compositor = null;
let peerRegistry = null;
let federationHub = null;
let sshJoin = null;

// Load quotes for splash screen
const quotesPath = path.join(__dirname, 'quotes.txt');
const QUOTES = loadQuotes(quotesPath);

const cliArgs = parseArgs();

// --ugly is a CLI alias for BUKOWSKI_BMP_ONLY=1: set the env before the
// Compositor reads it, so emoji clusters render as BMP-safe "··" placeholders.
if (cliArgs.ugly) process.env.BUKOWSKI_BMP_ONLY = '1';

// Runtime version stamp + SIGUSR1 poke. A long-lived node process keeps running
// the code it loaded at launch even after a `git pull` (stale-code gotcha), and
// guessing staleness from start-time vs a file mtime is fragile. Instead: stamp
// the git SHA this process launched with, and on SIGUSR1 write {launchSha,
// diskSha, stale} to /tmp/bukowski-runtime-<pid>.json (+ the log). `kill -USR1
// <pid>` then tells you definitively whether that process is running current
// code. (Registering SIGUSR1 also disables node's inspector-on-USR1 — fine for
// a TUI; use --inspect if you need the debugger.)
const _gitSha = (dir) => {
  try {
    return require('child_process')
      .execSync('git rev-parse --short HEAD', { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim();
  } catch { return 'unknown'; }
};
const LAUNCH_SHA = _gitSha(__dirname);
const LAUNCH_TIME = new Date().toISOString();
process.on('SIGUSR1', () => {
  const diskSha = _gitSha(__dirname);
  const info = {
    pid: process.pid, launchSha: LAUNCH_SHA, launchTime: LAUNCH_TIME,
    diskSha, stale: LAUNCH_SHA !== 'unknown' && diskSha !== 'unknown' && LAUNCH_SHA !== diskSha,
  };
  try { fs.writeFileSync(`/tmp/bukowski-runtime-${process.pid}.json`, JSON.stringify(info) + '\n'); } catch { /* ignore */ }
  try { console.log(`[version] SIGUSR1 pid=${info.pid} launch=${info.launchSha} disk=${info.diskSha} stale=${info.stale}`); } catch { /* ignore */ }
});

// SIGUSR2: self-restart with the SAME launch args, in place, onto current code.
// `kill -USR2 <pid>` reloads a stale process without a manual pkill+relaunch.
// A node process can't exec-replace itself, and spawn+exit fights the parent
// shell for the tty — so we use `tmux respawn-pane -k`, which kills this process
// and relaunches the exact command in the same pane (fresh code, same args).
// cwd must be passed explicitly with -c: respawn-pane starts in the PANE's
// directory, not ours, and losing it is not cosmetic — the host name is derived
// from cwd, so every instance restarted this way came back as `<user>*`
// instead of azra-agent/meddaemon/projects, changing every agent's federated id
// and breaking cross-instance addressing fleet-wide. The sidecar then claimed
// cwd=/home/x, which contains every project directory, so the instance
// would capture bridges belonging to all of them.
// Requires running inside tmux ($TMUX_PANE); logs + no-ops otherwise.
process.on('SIGUSR2', () => {
  const pane = process.env.TMUX_PANE;
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const relaunch = [process.execPath, ...process.argv.slice(1)].map(q).join(' ');
  if (!pane) {
    try { console.log(`[restart] SIGUSR2 but not in tmux ($TMUX_PANE unset) — cannot self-restart; relaunch manually: ${relaunch}`); } catch { /* ignore */ }
    return;
  }
  try {
    // Detached so it survives our imminent death; respawn-pane -k does the kill.
    require('child_process')
      .spawn('tmux', ['respawn-pane', '-k', '-c', process.cwd(), '-t', pane, relaunch], { detached: true, stdio: 'ignore' })
      .unref();
    try { console.log(`[restart] SIGUSR2 respawning pane ${pane}: ${relaunch}`); } catch { /* ignore */ }
  } catch (err) {
    try { console.log(`[restart] SIGUSR2 respawn failed: ${err.message}`); } catch { /* ignore */ }
  }
});

// Optional debug logging to a file (captures console logs/errors) without polluting stdout
let logStream = null;
function enableFileLogging() {
  const logFilePath = process.env.BUKOWSKI_LOG_FILE || 'bukowski.log';
  logStream = fs.createWriteStream(path.resolve(logFilePath), { flags: 'a' });
  console.log = (...args) => {
    try {
      logStream.write(`${new Date().toISOString()} [INFO] ${args.join(' ')}\n`);
    } catch { /* ignore logging errors */ }
  };
  console.error = (...args) => {
    try {
      logStream.write(`${new Date().toISOString()} [ERROR] ${args.join(' ')}\n`);
    } catch { /* ignore logging errors */ }
  };
}
// Activate file logging so console.log/error go to bukowski.log instead of stderr
enableFileLogging();

// Boot attribution: append who launched this compositor (parent chain, tty, host,
// argv) to a stable shared log, so a mystery relaunch — e.g. a tmux-resurrect
// restore replaying a saved `--resume` command — can be traced to its trigger.
try {
  let pcomm = '?';
  try { pcomm = fs.readFileSync(`/proc/${process.ppid}/comm`, 'utf8').trim(); } catch { /* non-linux/no-proc */ }
  const bootLine = [
    new Date().toISOString(),
    `pid=${process.pid}`,
    `ppid=${process.ppid}`,
    `pcomm=${pcomm}`,
    `pane=${process.env.TMUX_PANE || '-'}`,
    `host=${process.env.BUKOWSKI_HOST || '-'}`,
    `cwd=${process.cwd()}`,
    `argv=${process.argv.slice(1).join(' ')}`,
  ].join(' ');
  fs.appendFileSync(path.join(os.homedir(), '.bukowski', 'boot.log'), `${bootLine}\n`);
} catch { /* boot log best-effort */ }

// Diagnostic: tap EVERY byte written to the real terminal (frames AND non-frame
// writes like OSC 52, terminal-query forwarding, bells) with timing, so the
// exact last bytes before a client (ConnectBot) drops are captured — the frame
// logger only sees compositor frames and would miss a killer non-frame write.
// BUKOWSKI_LOG_STDOUT=1 → BUKOWSKI_STDOUT_LOG (default ./stdout.log).
if (process.env.BUKOWSKI_LOG_STDOUT === '1') {
  const _fs = require('fs');
  const _sfile = process.env.BUKOWSKI_STDOUT_LOG || 'stdout.log';
  const _origStdoutWrite = process.stdout.write.bind(process.stdout);
  let _wseq = 0;
  process.stdout.write = function (chunk, ...rest) {
    try {
      const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const esc = s.replace(/[\x00-\x1f\x7f-\x9f]/g, (c) =>
        c === '\x1b' ? '\\e' : '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'));
      _fs.appendFileSync(_sfile, `#${++_wseq} t=${Date.now()} len=${s.length} | ${esc}\n`);
    } catch { /* ignore */ }
    return _origStdoutWrite(chunk, ...rest);
  };
}

// Per-agent PTY output logging is OFF by default: it captures the full
// interactive TUI screen (spinners, timers, token counters repaint every frame
// and defeat line-dedup), growing bukowski.log by GB/hundreds-of-MB per session
// and adding disk I/O that starves a RAM-tight box (→ federation HB timeouts).
// Set BUKOWSKI_LOG_PTY=1 to opt in for debugging. Structured [INFO]/[ERROR]
// console logging above is unaffected.
const LOG_PTY = process.env.BUKOWSKI_LOG_PTY === '1';

// Single-pane mode: exec single.js and exit
if (cliArgs.single) {
  const singlePath = path.join(__dirname, 'single.js');
  const { spawnSync } = require('child_process');
  const result = spawnSync(process.execPath, [singlePath, ...cliArgs.agentArgs], {
    stdio: 'inherit',
    cwd: process.cwd(),
    env: process.env
  });
  process.exit(result.status || 0);
}

// Terminal manager - handles setup/cleanup and signal handlers
const terminal = new TerminalManager(SOCKET_DISCOVERY_FILE, LEGACY_SOCKET_FILE);
terminal.registerSignalHandlers();

// Main async startup
(async () => {
  // Enter alt screen
  process.stdout.write('\x1b[?1049h');

  // Show splash
  showSplash(QUOTES);

  const SPLASH_DURATION = parseInt(process.env.BUKOWSKI_SPLASH) || 2000;

  // Wait for splash duration
  await new Promise(resolve => setTimeout(resolve, SPLASH_DURATION));

  // Continue with main initialization
  let session;
  let restoredSession = false;
  let pendingSessionData = null; // Raw session data to restore after FIPAHub is created

  // Try to restore session if requested
  if (cliArgs.restore) {
    try {
      const { LayoutNode } = require('./src/layout/LayoutNode');
      // Load session without conversations (will restore those after FIPAHub exists)
      if (cliArgs.restore === 'latest') {
        session = await Session.loadLatest(Agent, LayoutNode);
      } else {
        session = await Session.loadByIdOrName(cliArgs.restore, Agent, LayoutNode);
      }
      if (session) {
        restoredSession = true;
        // Load raw data to get conversations
        const sessionDir = Session.getSessionDir();
        const filepath = path.join(sessionDir, `${session.id}.json`);
        try {
          pendingSessionData = JSON.parse(fs.readFileSync(filepath, 'utf-8'));
        } catch { /* ignore */ }
      }
    } catch (err) {
      // Failed to restore, will create new session
      // Log to stderr so it doesn't interfere with terminal
      process.stderr.write(`Failed to restore session: ${err.message}\n`);
    }
  }

  // Create new session if not restored
  if (!session) {
    // A named restore (`--restore meddaemon`) that found nothing still carries
    // intent: name the fresh session after the restore target so the next
    // autosave persists it under that name and the NEXT crash-restore matches.
    // Without this a cold `--restore meddaemon` would save as 'Main' and never
    // be found by name again — the fleet manifest's named restores would all
    // decay to 'Main'. 'latest' is a selector, not a name, so it's excluded.
    const restoreName = (typeof cliArgs.restore === 'string' && cliArgs.restore !== 'latest')
      ? cliArgs.restore : null;
    const sessionName = cliArgs.sessionName || restoreName || process.env.BUKOWSKI_SESSION || 'Main';
    session = new Session(sessionName);

    // Create initial Claude agent
    // Inject FIPA reminder if user didn't provide their own prompt
    const claudeConfig = AGENT_TYPES.claude;
    const initialArgs = [...claudeConfig.args, ...cliArgs.agentArgs];
    const fipaArgs = getFIPAPromptArgs(AGENT_TYPES, 'claude', initialArgs);
    const fresh = getFreshSessionArgs(AGENT_TYPES, 'claude', initialArgs);
    const claude = new Agent({
      id: 'claude-1',
      name: claudeConfig.name,
      type: 'claude',
      command: claudeConfig.command,
      args: [...initialArgs, ...fresh.args, ...fipaArgs],
      autostart: true
    });
    // Authoritative: we chose this id, so capture must never re-guess it.
    if (fresh.sessionId) claude.setSessionId(fresh.sessionId, 'minted');

    session.addAgent(claude);
    session.layout = new (require('./src/layout/LayoutNode').Pane)(claude.id);
  }

  // Initialize layout manager
  const layoutManager = new LayoutManager(session);

  // Restore focus or default to first pane
  if (restoredSession && session.focusedPaneId) {
    layoutManager.focusedPaneId = session.focusedPaneId;
  } else {
    const panes = layoutManager.getAllPanes();
    if (panes.length > 0) {
      layoutManager.focusedPaneId = panes[0].id;
    }
  }

  // Re-pane orphan roster agents. A session saved while a pane was zoomed by
  // pre-d8ddecd code persisted only the single zoom pane (savedLayout was never
  // serialized), so the layout holds one pane while the roster still lists every
  // agent. Those orphans never get a pane -> never spawn -> blank. Rebuild a pane
  // for each roster agent the layout dropped so the spawn loop below revives it.
  if (restoredSession && session.layout) {
    const paned = new Set(layoutManager.getAllPanes().map(p => p.agentId));
    const orphans = session.getAllAgents().filter(
      a => a.type !== 'chat' && a.type !== 'dashboard' && !paned.has(a.id)
    );
    if (orphans.length) {
      let orient = 'vertical';
      for (const agent of orphans) {
        const target = layoutManager.getAllPanes()[0];
        if (target) layoutManager.focusedPaneId = target.id;
        layoutManager.split(orient, agent.id);
        orient = orient === 'vertical' ? 'horizontal' : 'vertical';
      }
      layoutManager.equalize();
      // split() moved focus to the last new pane; restore the saved focus.
      if (session.focusedPaneId && layoutManager.findPane(session.focusedPaneId)) {
        layoutManager.focusedPaneId = session.focusedPaneId;
      }
    }
  }

  // Create TabBar
  const tabBar = new TabBar();

  // Start IPC hub
  const ipcHub = new IPCHub(session);
  try {
    await ipcHub.start();
    session.ipcHub = ipcHub;
  } catch (err) {
    // IPC is optional - continue without it
    console.error('Warning: IPC hub failed to start:', err.message);
  }

  // Chat error buffer (needs to exist before FIPAHub init so catch blocks can push)
  const pendingChatErrors = [];
  const maxPendingChatErrors = 200;
  const stripAnsi = (value) => String(value).replace(/\x1b\[[0-9;]*m/g, '');

  // Start FIPA Hub
  const fipaHub = new FIPAHub(ipcHub);
  try {
    // Restore conversations from saved session if available
    if (pendingSessionData?.conversations) {
      fipaHub.conversations.restoreFromJSON(pendingSessionData.conversations);
    }

    // Restore chat agents from saved session (they were skipped during initial load
    // because FIPAHub didn't exist yet)
    if (pendingSessionData?.agents) {
      for (const agentData of pendingSessionData.agents) {
        if (agentData.type === 'chat' && agentData.conversationId) {
          // Check if we don't already have this agent
          if (!session.getAgent(agentData.id)) {
            const chatAgent = ChatAgent.fromJSON(agentData, fipaHub.conversations, fipaHub);
            // Include federated peers so @chat broadcasts reach them too.
            chatAgent.setAvailableAgents(
              (typeof getReachableAgents === 'function')
                ? getReachableAgents()
                : session.getAllAgents().filter(a => a.type !== 'chat')
            );
            session.addAgent(chatAgent);
            flushPendingChatErrors();
          }
        }
      }
    }
  } catch (err) {
    console.error('Warning: FIPA hub failed to initialize:', err.message);
  }

  function getChatAgents() {
    return session.getAllAgents().filter(agent => agent.type === 'chat' && typeof agent.addErrorMessage === 'function');
  }

  function flushPendingChatErrors() {
    if (pendingChatErrors.length === 0) return;
    const chatAgents = getChatAgents();
    if (chatAgents.length === 0) return;
    const lines = pendingChatErrors.splice(0, pendingChatErrors.length);
    for (const line of lines) {
      for (const agent of chatAgents) {
        agent.addErrorMessage(line);
      }
    }
  }

  function broadcastChatError(text) {
    const cleaned = stripAnsi(text || '').replace(/\r/g, '');
    const lines = cleaned.split('\n').map(line => line.trimEnd()).filter(Boolean);
    if (lines.length === 0) return;

    const chatAgents = getChatAgents();
    if (chatAgents.length === 0) {
      pendingChatErrors.push(...lines);
      if (pendingChatErrors.length > maxPendingChatErrors) {
        pendingChatErrors.splice(0, pendingChatErrors.length - maxPendingChatErrors);
      }
      return;
    }

    for (const line of lines) {
      for (const agent of chatAgents) {
        agent.addErrorMessage(line);
      }
    }
  }

  // Broadcast informational/system announcements to all chat surfaces
  function broadcastSystemMessage(text) {
    if (!text) return;

    if (chatPane) {
      chatPane.addSystemMessage(text);
    }

    for (const agent of getChatAgents()) {
      if (typeof agent.addSystemMessage === 'function') {
        agent.addSystemMessage(text);
      }
    }

    if (compositor) {
      compositor.scheduleDraw();
    }
  }

  // Agent output logging to bukowski.log (only active when enableFileLogging() called)
  const agentLogBuffers = new Map();
  const agentLogQueue = [];
  let agentLogScheduled = false;
  const ANSI_CSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
  const ANSI_OSC_RE = /\x1b\][^\x07]*\x07/g;
  const NEWLINE_RE = /\r?\n/;

  // Per-agent dedup state: when a TUI repaints the same line many times in a
  // row (status bars, test progress, "Cooking…" tickers) we collapse the runs
  // into a single trailing "× N" marker emitted on the next distinct line.
  // Without this, bukowski.log grows by GB on long sessions.
  const agentLogLastLine = new Map(); // agentId -> last cleaned line written
  const agentLogRepeats = new Map();  // agentId -> repeat count since last write

  function flushAgentLogQueue() {
    agentLogScheduled = false;
    if (agentLogQueue.length === 0 || !logStream) return;
    const entries = agentLogQueue.splice(0, agentLogQueue.length);
    const timestamp = new Date().toISOString();
    for (const { agentId, line } of entries) {
      try {
        const clean = line.replace(ANSI_CSI_RE, '').replace(ANSI_OSC_RE, '');
        if (!clean.trim()) continue;
        if (agentLogLastLine.get(agentId) === clean) {
          agentLogRepeats.set(agentId, (agentLogRepeats.get(agentId) || 0) + 1);
          continue;
        }
        const repeats = agentLogRepeats.get(agentId) || 0;
        if (repeats > 0) {
          logStream.write(`${timestamp} [AGENT ${agentId}] (× ${repeats + 1})\n`);
          agentLogRepeats.set(agentId, 0);
        }
        logStream.write(`${timestamp} [AGENT ${agentId}] ${clean}\n`);
        agentLogLastLine.set(agentId, clean);
      } catch { /* ignore logging errors */ }
    }
  }

  function logAgentData(agentId, chunk) {
    if (!LOG_PTY || !chunk || !logStream) return;
    const buffer = agentLogBuffers.get(agentId) || '';
    const text = buffer + (typeof chunk === 'string' ? chunk : chunk.toString());
    const parts = text.split(NEWLINE_RE);
    agentLogBuffers.set(agentId, parts.pop() || '');
    for (const line of parts) {
      if (line) agentLogQueue.push({ agentId, line });
    }
    if (!agentLogScheduled && agentLogQueue.length > 0) {
      agentLogScheduled = true;
      setImmediate(flushAgentLogQueue);
    }
  }

  // Respawn an agent once without resume args when a stale session ID causes launch failure.
  function respawnAgentWithoutResume(agent) {
    const pane = layoutManager.findPaneByAgent(agent.id);
    const typeConfig = AGENT_TYPES[agent.type];
    if (!pane || !typeConfig) return false;

    // Build fresh args without resume, plus FIPA prompt
    // Rebuild command too: saved command may be stale (e.g. 'node' from a prior install
    // with a local claude entrypoint, while current install uses 'claude' from PATH)
    const baseArgs = typeConfig.args || [];
    const combinedArgs = [...baseArgs, ...getPaneBindingArgs(AGENT_TYPES, agent.type, agent.id)];
    const fipaArgs = getFIPAPromptArgs(AGENT_TYPES, agent.type, combinedArgs);
    // Mint a new id rather than clearing it. Leaving agentSessionId null sends
    // the next save back to mtime discovery, which is what crossed two panes'
    // histories in the first place.
    const fresh = getFreshSessionArgs(AGENT_TYPES, agent.type, combinedArgs);
    agent.command = typeConfig.command;
    agent.args = [...combinedArgs, ...fresh.args, ...fipaArgs];
    agent.setSessionId(fresh.sessionId, 'minted');
    agent.exitCode = null;
    agent.status = 'stopped';

    agent.spawn(pane.bounds.width, pane.bounds.height);
    setupAgentHandlers(agent);
    agent.terminal?.write('\r\n\x1b[33m[resume failed; respawned fresh without session]\x1b[0m\r\n');
    broadcastChatError(`${agent.id} resume failed; respawned fresh session`);
    return true;
  }

  function handleAgentExit(agent, exitCode) {
    if (exitCode !== 0) {
      // If resume failed due to stale session, retry once without resume args
      if (agent.agentSessionId && !agent._retriedWithoutResume) {
        agent._retriedWithoutResume = true;
        const restarted = respawnAgentWithoutResume(agent);
        if (restarted) {
          compositor.scheduleDraw();
          return;
        }
      }

      // Keep the pane open on errors so the user can see the failure.
      const msg = `\r\n\x1b[31m[process exited with code ${exitCode}]\x1b[0m\r\n`;
      agent.terminal?.write(msg);
      if (!agent._reportedExit) {
        agent._reportedExit = true;
        broadcastChatError(`${agent.id} exited with code ${exitCode}`);
      }
      compositor.scheduleDraw();
      return;
    }

    // Clean exit (code 0). Find the pane for this agent.
    const pane = layoutManager.findPaneByAgent(agent.id);
    if (pane) {
      // getRealPanes, NOT getAllPanes: while a pane is zoomed, this.layout is
      // a detached single-pane view, so getAllPanes() always reports exactly
      // one pane and this read "last pane, quit entirely". Exiting a zoomed
      // agent therefore shut down the whole instance — /exit in a zoomed codex
      // pane killed every sibling agent and left tmux showing a dead pane.
      const allPanes = layoutManager.getRealPanes();
      const isVirtual = agent.type === 'chat' || agent.type === 'dashboard';

      if (allPanes.length === 1) {
        // Last pane, clean exit - quit entirely (unchanged).
        layoutManager.focusPane(pane.id);
        terminal.cleanup();
        if (ipcHub) ipcHub.stop();
        session.destroy();
        process.exit(exitCode);
      } else if (isVirtual) {
        // Virtual panes (chat/dashboard) have no session to relaunch - close as before.
        layoutManager.focusPane(pane.id);
        const paneId = pane.id;
        layoutManager.closePane();
        compositor.cleanupPane(paneId);
        if (agent.type === 'dashboard' && typeof agent.destroy === 'function') {
          agent.destroy();
        }
        session.removeAgent(agent.id);
        handleResize();
      } else {
        // PARK the pane instead of destroying it. A clean agent exit is often
        // accidental (e.g. Escape in claude's own session list quits claude with
        // code 0), and silently closing the pane loses its layout slot with no
        // undo. Keep it open like the crash branch does; the user relaunches the
        // resumed session with 'r' or closes the pane with 'q' (see the
        // parked-pane key handler in the stdin path).
        agent.status = 'exited';
        agent._parked = true;
        agent._reportedExit = true;
        agent.terminal?.write(`\r\n\x1b[33m[${agent.name} exited — r: relaunch (resume) · q: close pane]\x1b[0m\r\n`);
        compositor.scheduleDraw();
      }
    }
  }

  // Relaunch a parked agent in place, re-running its original (resume) command.
  function relaunchParkedAgent(agent) {
    const pane = layoutManager.findPaneByAgent(agent.id);
    if (!pane) return false;
    agent._parked = false;
    agent._reportedExit = false;
    agent._retriedWithoutResume = false;
    agent.exitCode = null;
    agent.status = 'stopped';
    agent.spawn(pane.bounds.width, pane.bounds.height);
    setupAgentHandlers(agent);
    compositor.cleanupPane(pane.id);
    compositor.scheduleDraw();
    return true;
  }

  // Close a parked pane for good (the deferred version of the old clean-exit path).
  function closeParkedPane(agent) {
    const pane = layoutManager.findPaneByAgent(agent.id);
    if (!pane) return;
    layoutManager.focusPane(pane.id);
    // Zoom-safe for the same reason as handleAgentExit: 'q' on a parked pane
    // must not quit the instance just because the pane happened to be zoomed.
    if (layoutManager.getRealPanes().length === 1) {
      terminal.cleanup();
      if (ipcHub) ipcHub.stop();
      session.destroy();
      process.exit(0);
    }
    const paneId = pane.id;
    layoutManager.closePane();
    compositor.cleanupPane(paneId);
    if (agent.type !== 'chat' && agent.type !== 'dashboard') {
      broadcastSystemMessage(`${agent.name} (${agent.id}) left the session`);
    }
    session.removeAgent(agent.id);
    handleResize();
  }

  const stderrWrite = process.stderr.write.bind(process.stderr);
  let stderrBuffer = '';
  process.stderr.write = (chunk, encoding, callback) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString(encoding || 'utf8');
    stderrBuffer += text;
    const parts = stderrBuffer.split(/\r?\n/);
    stderrBuffer = parts.pop() || '';
    for (const line of parts) {
      broadcastChatError(line);
    }
    return stderrWrite(chunk, encoding, callback);
  };

  // Start MCP Server for agent tool communication. The project-dashboard store
  // is shared across instances on this box via ~/.bukowski/dashboard (re-read
  // per op), so every instance gets one unless explicitly disabled.
  let dashboardStore = null;
  if (process.env.BUKOWSKI_NO_DASHBOARD !== '1') {
    try {
      const useTatr = cliArgs.withTatr || process.env.BUKOWSKI_WITH_TATR === '1';
      const bridge = cliArgs.tatrBridge || process.env.BUKOWSKI_TATR_MODE === 'bridge';
      if (useTatr && bridge) {
        // Phase-3 bridged: shared legacy dashboard (interop with legacy peers)
        // + per-entry git mirror. See docs/adr/0001.
        const { BridgedTatrStore } = require('./src/dashboard/TatrStore');
        dashboardStore = new BridgedTatrStore();
        console.error('[dashboard] backend: tatr-bridge (shared legacy + git mirror)');
      } else if (useTatr) {
        // Per-session opt-in: tatr-style per-entry git-backed store (spike,
        // isolated mode). See docs/adr/0001-tatr-backed-dashboard-store.md.
        const { TatrStore } = require('./src/dashboard/TatrStore');
        dashboardStore = new TatrStore();
        console.error('[dashboard] backend: tatr (per-entry, git-backed)');
      } else {
        const { DashboardStore } = require('./src/dashboard/DashboardStore');
        dashboardStore = new DashboardStore();
      }
    } catch (err) {
      console.error('[dashboard] disabled:', err.message);
    }
  }

  // Restore dashboard panes saved in the session (virtual, PTY-less; skipped
  // during the initial agent load because the store didn't exist yet). The
  // layout already holds the pane referencing `dashboard-N`; we just need the
  // agent in the session so getAgent() resolves it.
  if (pendingSessionData?.agents) {
    for (const agentData of pendingSessionData.agents) {
      if (agentData.type === 'dashboard' && !session.getAgent(agentData.id)) {
        session.addAgent(DashboardAgent.fromJSON(agentData, dashboardStore));
      }
    }
  }
  const mcpServer = new MCPServer(session, fipaHub, ipcHub, dashboardStore);
  try {
    const socketPath = await mcpServer.start();

    // Set socket path in process.env so spawned agents inherit it
    // This ensures agents connect to THIS instance's MCP server, not another instance's
    process.env.BUKOWSKI_MCP_SOCKET = socketPath;

    // Auto-register the bukowski MCP entry with whichever CLIs the user
    // actually has (claude/codex/gemini), so a fresh checkout + `node
    // multi.js` boots into a working FIPA setup without a separate
    // `bukowski-mcp install` step. Idempotent — only writes when the
    // entry is missing or its bridge path is stale, so subsequent
    // startups are a cheap config read. Honors BUKOWSKI_NO_AUTO_INSTALL
    // and the ~/.bukowski/.no-auto-install marker dropped by an
    // explicit `bukowski-mcp uninstall`.
    try {
      const { autoInstallIfNeeded } = require('./src/mcp/install');
      autoInstallIfNeeded();
    } catch (err) {
      console.error('mcp auto-install skipped:', err.message);
    }

    // Wire FIPAHub messages to MCP message queue and PTY injection
    const fipaPromptDelayMs = parseInt(process.env.BUKOWSKI_FIPA_PROMPT_DELAY_MS, 10) || 100;
    const fipaSubmitDelayMs = parseInt(process.env.BUKOWSKI_FIPA_SUBMIT_DELAY_MS, 10) || 80; // Legacy fixed delay
    let fipaEchoTimeoutMs = parseInt(process.env.BUKOWSKI_FIPA_ECHO_TIMEOUT_MS, 10) || 1000; // Max wait for echo
    const fipaQuietMs = parseInt(process.env.BUKOWSKI_FIPA_QUIET_MS, 10) || 250; // Required PTY-quiet window before injecting
    const fipaQuietMaxWaitMs = parseInt(process.env.BUKOWSKI_FIPA_QUIET_MAX_WAIT_MS, 10) || 3000; // Max time to wait for quiet
    // Second-chance budget: how long to keep waiting for a quiet window after
    // the short wait above comes up empty. Must comfortably exceed one agent
    // turn — a streaming codex/gemini turn runs for tens of seconds.
    // 60s, not 10 min: the terminal fallback injects anyway, so a long budget
    // buys nothing and stalls the per-agent FIFO — a backlog of five messages
    // took the better part of an hour to drain against a busy codex TUI.
    const fipaQuietRetryTotalMs = parseInt(process.env.BUKOWSKI_FIPA_QUIET_RETRY_TOTAL_MS, 10) || 60000;
    const ANSI_STRIP_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|[\x00-\x08\x0b-\x1f\x7f]/g;

    // Per-agent FIFO to prevent overlapping injections from racing.
    const fipaInjectQueues = new Map(); // agentId -> Promise chain

    // Last time we saw bytes from each agent's PTY; used to detect quiet windows
    // before injecting. Keyed by agent.id; populated via tapPtyForFipaQuiet().
    const lastPtyDataAt = new Map();
    const ptyTapped = new Set();
    function tapPtyForFipaQuiet(agent) {
      if (!agent?.pty) return;
      if (ptyTapped.has(agent.id)) return;
      ptyTapped.add(agent.id);
      lastPtyDataAt.set(agent.id, Date.now());
      agent.pty.onData(() => { lastPtyDataAt.set(agent.id, Date.now()); });
    }

    function awaitPtyQuiet(agent, quietMs, maxWaitMs) {
      return new Promise((resolve) => {
        const start = Date.now();
        const tick = () => {
          const last = lastPtyDataAt.get(agent.id) || 0;
          if (Date.now() - last >= quietMs) return resolve(true);
          if (Date.now() - start >= maxWaitMs) return resolve(false);
          setTimeout(tick, Math.max(20, Math.min(quietMs, 50)));
        };
        tick();
      });
    }

    function enqueueFipaInject(agent, prompt) {
      if (!agent?.pty) return;
      const prev = fipaInjectQueues.get(agent.id) || Promise.resolve();
      const task = () => injectFipaWithEcho(agent, prompt).catch(() => { /* swallow to keep chain alive */ });
      const next = prev.then(task, task);
      fipaInjectQueues.set(agent.id, next);
    }

    // Inject text into an agent PTY: wait for a quiet window (briefly, then
    // with a long second-chance budget — a busy TUI means a turn in flight,
    // not a lost message), write the prompt exactly once, then wait for the
    // echo before sending Enter. On echo timeout, send Enter anyway — TUIs
    // like Claude Code paint the input box
    // with cursor moves so the literal prompt rarely lands as a contiguous
    // run in the PTY data stream, but the bytes themselves did get there.
    // Never write the prompt twice (would duplicate text in the input box).
    async function injectFipaWithEcho(agent, prompt) {
      if (!agent?.pty) return;
      tapPtyForFipaQuiet(agent);
      let quiet = await awaitPtyQuiet(agent, fipaQuietMs, fipaQuietMaxWaitMs);
      if (!quiet) {
        // Don't give up here. This used to `return`, which abandoned the
        // injection outright: the message stayed in the MCP queue with
        // nothing to retry it, and non-claude agents have no second delivery
        // path (claude is woken by the channel push, which never touches the
        // PTY). The 3s budget above was calibrated on Claude's input-box
        // repaint; a codex/gemini turn streams output for tens of seconds, so
        // any message arriving mid-turn exhausted it — and that is exactly
        // when a reply to the agent's own question lands. codex-1 on the
        // projects box lost 74 messages that way, every one of them silently.
        // Wait for the turn to finish instead. Staying inside this FIFO slot
        // keeps ordering intact for the messages queued behind us.
        console.log(`[fipa-autoinject] ${agent.id}: PTY busy after ${fipaQuietMaxWaitMs}ms; waiting up to ${fipaQuietRetryTotalMs}ms for a quiet window`);
        quiet = await awaitPtyQuiet(agent, fipaQuietMs, fipaQuietRetryTotalMs);
      }
      // The pane can die while we wait out a long turn.
      if (!agent?.pty) return;
      if (!quiet) {
        // Last resort after the full budget: write into the busy TUI rather
        // than drop the message. The echo-timeout path below already does
        // this and demonstrably lands (27 times on codex-1 alone); scattered
        // character ghosts in the input box beat silent loss.
        console.log(`[fipa-autoinject] ${agent.id}: PTY never quiet (${fipaQuietRetryTotalMs}ms); injecting anyway`);
        try {
          broadcastSystemMessage(
            `[fipa] ${agent.id} TUI busy ${fipaQuietRetryTotalMs}ms; injecting anyway — ` +
            `input box may show stray characters`
          );
        } catch { /* ignore */ }
      }

      await new Promise((resolve) => {
        let done = false;
        let buffer = '';
        const maxBuffer = Math.max(prompt.length * 4, 1024);
        const settle = (echoed, disposable, timer) => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          if (disposable?.dispose) disposable.dispose();
          if (!echoed) {
            console.log(`[fipa-autoinject] echo timeout for ${agent.id}; sending Enter (TUI may have repainted)`);
          }
          agent.pty.write('\r');
          resolve();
        };
        const timer = setTimeout(() => settle(false, dataListener, timer), fipaEchoTimeoutMs);
        const dataListener = agent.pty.onData((data) => {
          if (done) return;
          buffer += data;
          if (buffer.length > maxBuffer) buffer = buffer.slice(-maxBuffer);
          // Strip ANSI/control bytes from the rolling buffer before substring
          // search — TUIs repaint with cursor moves and color codes that
          // otherwise prevent the prompt from ever appearing contiguous.
          const flat = buffer.replace(ANSI_STRIP_RE, '');
          if (flat.includes(prompt)) settle(true, dataListener, timer);
        });
        agent.pty.write(prompt);
      });
    }

    // A sender name back in LOCAL terms. FIPA senders are stamped federated
    // at send time (FIPAHub.send, bug-32), so "is this message from the agent
    // I'm about to hand it to" can no longer be a string compare against a
    // local id — claude-bukowski-1 !== claude-1 and every self-echo guard
    // would stop firing. Returns the id unchanged for a remote peer or when
    // federation is off, which is what the guards want: not one of ours.
    function localSenderId(name) {
      if (!name) return name;
      return federationHub?.resolveLocalAlias?.(name) || name;
    }

    // Canonical "deliver a FIPA message to a local recipient" path. Used
    // by both the local fipa:sent emitter and the federation `forward`
    // handler. Without the federation branch, messages arriving from
    // peer bukowskis hit IPCHub.injectFederatedMessage which can't reach
    // MCP-bridge-based agents (they live in mcpServer.messageQueues, not
    // ipcHub.agentSockets) — silent drop.
    function deliverFipaToLocal(message, to) {
      if (!to || !message) return;

      // The human is no queue: ChatPane renders `user` mail from
      // ConversationManager, and off-terminal sinks get a push (ADR 0002).
      // Queueing it filled messageQueues['user'] to its cap, never drained.
      if (to === 'user') {
        mcpServer.pushToUserSinks(message);
        return;
      }

      mcpServer.queueMessage(to, message);

      const agent = session.getAgent(to);
      // Visibility for the "queue grew under an id no one will ever pull"
      // case — happens when the sender targets a federated id that lives on
      // another bukowski (we get fipa:sent locally as a side effect; the real
      // delivery is the wire forward) or when the id is just wrong. Without
      // this log a misrouted send looked exactly like success.
      if (!agent && !mcpServer.externalAgents.has(to)) {
        const fed = federationHub?.resolveRemote?.(to);
        if (!fed) {
          console.log(`[fipa] queueMessage(${to}) has no local target and no federation route`);
        }
      }
      // PTY-backed coding agents need an in-pane nudge so they react to
      // the message (Claude has hooks; codex/gemini get the formatted
      // prompt typed into their input). ChatAgents are NOT poked here —
      // they subscribe to ConversationManager.message:received and render
      // the sender's name + content directly. Calling agent.write() on a
      // ChatAgent would shove "[FIPA inform from X]" into the user's
      // input buffer, which is what the previous version did wrong.
      // claude is woken out-of-turn by the notifications/claude/channel push
      // (queueMessage above), which injects the message as a <channel> block —
      // so the primitive PTY keystroke nudge is suppressed for it (that injection
      // is the whole point of channels). codex/gemini have no channel path, so
      // they always get the PTY nudge. (If channels are disabled via
      // BUKOWSKI_NO_CHANNELS, claude falls back to the PTY nudge too.)
      const claudeViaChannel = agent?.type === 'claude' && channelsEnabled();
      // An agent that asked for quiet (set_notifications) keeps receiving mail
      // — it is already queued above — but is not typed at. Checked here as
      // well as in notifyNewMessage so BOTH wake paths honour one switch.
      const muted = mcpServer.isMuted?.(to);
      if (muted) {
        console.log(`[fipa] ${to} is muted; queued without a nudge`);
      }
      const quiet = !!message._meta?.quiet; // a reaction: no wake, read on next drain
      if (agent?.pty && !muted && !quiet && localSenderId(message.sender?.name) !== to && !claudeViaChannel) {
        let prompt;
        if (agent.type === 'claude') {
          const sender = message.sender?.name || 'unknown';
          const perf = message.performative || 'inform';
          prompt = `[FIPA ${perf} from ${sender}] (see context)`;
        } else {
          prompt = formatFIPAForPTY(message);
          if (agent.type === 'gemini') {
            prompt = prompt.replace(/!/g, '.');
          }
        }
        setTimeout(() => {
          enqueueFipaInject(agent, prompt);
        }, fipaPromptDelayMs);
      }
    }

    fipaHub.on('fipa:sent', ({ message, to }) => deliverFipaToLocal(message, to));

    // Surface silent drops. Until now `delivery:failed` and `error` events on
    // ipcHub/fipaHub had no listeners — a routeMessage that couldn't find the
    // recipient just emitted into the void and the sender's tool call still
    // returned `{success:true}`, leaving the user with no signal that the
    // message vanished. These listeners surface the failure in the chat pane.
    const _failNotice = (() => {
      let last = 0;
      return (text) => {
        const now = Date.now();
        if (now - last < 500) return;  // light debounce
        last = now;
        broadcastSystemMessage(`[fipa] ${text}`);
      };
    })();
    ipcHub.on('delivery:failed', ({ messageId, to, reason }) => {
      _failNotice(`delivery failed: to=${to} reason=${reason} id=${messageId}`);
    });
    ipcHub.on('error', (err) => {
      _failNotice(`ipcHub error: ${err?.message || err}`);
    });
    fipaHub.on('error', (err) => {
      _failNotice(`fipaHub error: ${err?.message || err}`);
    });

    // Format FIPA message for PTY injection (no trailing newline - sent separately)
    // Short messages: include content. Long messages: just notify to check inbox.
    function formatFIPAForPTY(message) {
      const sender = message.sender?.name || 'unknown';
      const perf = message.performative || 'inform';
      // null/undefined content is legitimate (e.g. fipa_agree) — render as empty
      // rather than letting JSON.stringify(undefined) return undefined and crash .replace below.
      let content;
      if (typeof message.content === 'string') {
        content = message.content;
      } else if (message.content == null) {
        content = '';
      } else {
        content = JSON.stringify(message.content, null, 2);
      }

      // Escape newlines for single-line input
      const escaped = content.replace(/\n/g, ' ');

      // Short messages: include full content
      // Long messages: just notify, tell them to check inbox
      const MAX_INLINE = 200;
      if (escaped.length <= MAX_INLINE) {
        return `[FIPA ${perf} from ${sender}]: ${escaped}`;
      } else {
        const preview = escaped.slice(0, 80) + '...';
        return `[FIPA ${perf} from ${sender}]: ${preview} (use get_pending_messages for full text)`;
      }
    }

    // Write socket path to discovery files for MCP bridge
    try {
      // Create sockets directory (recursive to also create .bukowski if needed)
      fs.mkdirSync(SOCKETS_DIR, { recursive: true });
      // Per-PID socket file for ancestor matching
      fs.writeFileSync(SOCKET_DISCOVERY_FILE, socketPath, 'utf-8');
      // Sidecar metadata so a bridge can bind by WORKING DIRECTORY instead of
      // process ancestry. Ancestry is not trustworthy: codex runs a machine-
      // global app-server-daemon, so every codex session's bridge is spawned
      // as a child of whichever bukowski first started that daemon — pane 8's
      // codex resolved to the azra-agent instance and answered as
      // codex-azra-agent-1. cwd survives that indirection because the daemon
      // spawns the bridge in the session's own directory.
      try {
        fs.writeFileSync(SOCKET_META_FILE, JSON.stringify({
          socket: socketPath, pid: process.pid, cwd: process.cwd(),
        }), 'utf-8');
      } catch { /* metadata is optional; discovery still works without it */ }
      // Legacy discovery file for backwards compatibility
      fs.writeFileSync(LEGACY_SOCKET_FILE, socketPath, 'utf-8');
      // Env var for child agents (primary discovery method)
      process.env.BUKOWSKI_MCP_SOCKET = socketPath;
      // Track socket path for cleanup (only delete legacy if still ours)
      terminal.setSocketPath(socketPath);
    } catch {
      // Ignore - discovery file is optional
    }

    // Snapshot of every agent the chat pane can address — local session
    // agents plus federated agents reachable via peers. Used at chat-pane
    // creation and re-pushed to all existing chat agents whenever the
    // federated roster changes, so `@chat` broadcasts and the target
    // picker reflect what's actually out there.
    function getReachableAgents() {
      // Plain objects (not Agent instances) so each entry can carry a
      // `source` tag — the chat pane uses it to distinguish @chat
      // (local-only broadcast) from @swarm (federated broadcast).
      const local = session.getAllAgents()
        .filter(a => a.type !== 'chat')
        // Only agents with a live delivery path are addressable. An agent in
        // the session roster that nothing can reach has no path, so including
        // it makes a @chat/@swarm fan-out emit a bogus `agent_not_connected`
        // for it (one dead target per broadcast).
        //
        // BOTH registries, because there are two. Asking IPCHub alone was the
        // bug: claude/codex agents connect to the MCP socket, so they live in
        // mcpServer's clients/externalAgents and never appear in
        // ipcHub.agentSockets — measured zero connections on every
        // session-*.sock against 33 on the MCP sockets. The local half of this
        // roster was therefore ALWAYS empty, and `@chat` answered every send
        // with "no reachable agents for @chat — nothing sent". @swarm still
        // worked, because the federated half below does not consult IPCHub.
        // deliverFipaToLocal already routes these via mcpServer.queueMessage.
        .filter(a => ipcHub.isAgentConnected(a.id) || mcpServer?.isAgentReachable?.(a.id))
        .map(a => ({ id: a.id, name: a.name, type: a.type, source: 'session' }));
      // Same liveness rule as the local half above, which had it and this
      // half did not: an entry stays in remoteAgents until a delta or a link
      // teardown removes it, so a peer that went away leaves ids that render
      // as addressable and silently swallow every @swarm broadcast.
      const federated = federationHub?.remoteAgents
        ? Array.from(federationHub.remoteAgents.entries())
            .filter(([fid]) => (typeof federationHub.isRemoteReachable === 'function'
              ? federationHub.isRemoteReachable(fid)
              : true))
            .map(([fid, info]) => ({
              id: fid,
              name: fid,
              type: info.type,
              source: 'federated'
            }))
        : [];
      return [...local, ...federated];
    }
    function syncChatAgentsRoster() {
      const reachable = getReachableAgents();
      for (const agent of session.getAllAgents()) {
        if (agent.type === 'chat' && typeof agent.setAvailableAgents === 'function') {
          try { agent.setAvailableAgents(reachable); } catch { /* ignore */ }
        }
      }
    }

    // Peer discovery + federation transport + roster sync + routing.
    // Phase 1: PeerRegistry advertises this bukowski under a host name
    //          derived from cwd and learns about siblings.
    // Phase 2: FederationHub opens a listen socket and dials siblings.
    // Phase 3: Local session agents are propagated via the roster; remote
    //          agents are kept in FederationHub.remoteAgents.
    // Phase 4: IPCHub consults the federation when a target isn't local,
    //          and FederationHub.forward events deliver inbound back
    //          through IPCHub.injectFederatedMessage.
    try {
      const resolvedMachineHost = resolveMachineHost();
      peerRegistry = new PeerRegistry({
        sessionId: session.id,
        machineHost: resolvedMachineHost,
        ipcSocket: ipcHub.getSocketPath?.() || null,
        mcpSocket: socketPath
      });
      const resolvedHost = peerRegistry.start();
      process.env.BUKOWSKI_HOST = resolvedHost;
      peerRegistry.on('peer:appeared', (peer) => {
        broadcastSystemMessage(`peer ${peer.host} (pid ${peer.pid}) joined`);
      });
      peerRegistry.on('peer:gone', (peer) => {
        broadcastSystemMessage(`peer ${peer.host} (pid ${peer.pid}) left`);
      });

      // Federated agent id for a local session agent. ChatAgents and
      // external bridge clients aren't federated (they stay confined to
      // their connected bukowski).
      const isFederatable = (agent) => !!agent && agent.type !== 'chat' && !!agent.pty;
      const federatedIdFor = (agent) => `${agent.type}-${resolvedHost}-${_localCount(agent)}`;
      // Stable per-(type,host) numbering across the session's lifetime.
      // We use the existing local id's trailing number when present,
      // falling back to the order of addAgent calls.
      const _typeCounters = new Map();
      function _localCount(agent) {
        // Prefer the numeric suffix the local Agent already has (e.g.
        // 'claude-1' -> 1); otherwise mint one.
        const m = /-(\d+)$/.exec(agent.id || '');
        if (m) return parseInt(m[1], 10);
        const n = (_typeCounters.get(agent.type) || 0) + 1;
        _typeCounters.set(agent.type, n);
        return n;
      }
      function snapshotLocalRoster() {
        // `kind` is what a REMOTE box cannot otherwise work out. Locally a pane
        // and a bridge seat are distinguishable (source 'session' vs 'external',
        // and a pane carries its federated spelling in `aliases`); none of that
        // crossed the wire, so from another host codex-projects-1 (a pane alias),
        // codex-projects-4 (a seat) and a chat room were three entries of
        // identical shape. A sender then cannot tell which name reaches a
        // readable queue, which only nudges a screen, or which is a room — and
        // reaching for the pane alias is the natural mistake, because that is
        // the name federation advertises for a pane (bug-29).
        const ptyAgents = session.getAllAgents()
          .filter(isFederatable)
          .map(a => ({
            localId: a.id, type: a.type, federatedId: federatedIdFor(a), kind: 'pane',
            // Self-chosen names, so they reach other boxes too (bug-31).
            aliases: mcpServer?.getClaimedAliases?.(a.id) || [],
          }));
        // External bridge clients (codex/gemini connecting purely through the
        // MCP bridge — no pty, no session pane) must federate too, else peers
        // can route TO them (their host learns our roster) but never learn of
        // THEM: list_agents omits them and replies fail "Unknown agent". Their
        // assigned id already embeds the host (e.g. codex-azra-agent-1) and is
        // both the externalAgents key and the messageQueue key, so localId and
        // federatedId are the same.
        const bridgeAgents = (mcpServer.getExternalAgents?.() || [])
          .map(a => ({
            localId: a.id, type: a.type, federatedId: a.id, kind: 'seat',
            aliases: mcpServer?.getClaimedAliases?.(a.id) || [],
          }));
        // Chat rooms federate as themselves. A room id is `chat-<convId>` where
        // convId is a globally-unique UUID, so its federatedId == localId (like
        // bridge agents). This lets a remote agent ADDRESS the room; when its
        // message reaches us (the host) the room reflector fans it to every
        // other participant. Without this a room is session-local and only
        // co-located agents can post into it.
        const roomAgents = session.getAllAgents()
          .filter(a => a.type === 'chat')
          .map(a => ({
            localId: a.id, type: 'chat', federatedId: a.id, kind: 'room',
            aliases: mcpServer?.getClaimedAliases?.(a.id) || [],
          }));
        return [...ptyAgents, ...bridgeAgents, ...roomAgents];
      }

      federationHub = new FederationHub({
        host: resolvedHost,
        machineHost: resolvedMachineHost,
        sessionId: session.id,
        peerRegistry,
        getLocalRoster: snapshotLocalRoster
      });
      federationHub.on('peer:connected', ({ host, direction }) => {
        broadcastSystemMessage(`federation: connected to ${host} (${direction})`);
      });
      federationHub.on('peer:disconnected', ({ host, reason }) => {
        broadcastSystemMessage(`federation: disconnected from ${host} (${reason})`);
        // Fail any FIPA requests waiting on agents that lived on this peer,
        // instead of letting them sit on the default 30s timeout.
        try {
          const n = fipaHub.failPendingForHost(host);
          if (n > 0) broadcastSystemMessage(`federation: ${n} in-flight request(s) to ${host} failed`);
        } catch { /* ignore */ }
      });

      // Inbound forwards from peers. `to` was already rewritten by the
      // sender's FederationHub down to the recipient's local id. For
      // FIPA payloads (the common case) we reconstruct the FIPAMessage,
      // track it in the conversation manager so ChatPane sees it, and
      // hand it to the same delivery helper used by local sends — that
      // queues on mcpServer for the agent's bridge to poll and fires
      // the PTY wakeup nudge. Non-FIPA payloads fall back to IPCHub.
      federationHub.on('forward', ({ payload }) => {
        if (!payload || !payload.ipcMessage) return;
        const ipcMsg = payload.ipcMessage;
        const fipaData = ipcMsg.payload?._fipaMessage;
        if (fipaData) {
          let fipaMessage;
          try { fipaMessage = FIPAMessageClass.fromJSON(fipaData); }
          catch (err) {
            console.error('federation: failed to parse incoming FIPA:', err.message);
            return;
          }
          // Verify the forward was actually meant for an agent on THIS
          // bukowski. The wire's `to` is a bare local id ("claude-1") that
          // matches more than one bukowski; `_federatedTo` (set by the
          // sender's FederationHub) carries the unique federated id. If it
          // doesn't resolve to a local agent here, the sender mis-routed
          // (e.g. two bukowskis raced on host resolution and the registry
          // didn't see the collision in time). Drop instead of letting the
          // wrong claude-1 claim a sibling's message.
          let resolvedLocalId = null;
          const federatedTo = ipcMsg._federatedTo;
          if (federatedTo) {
            const found = session.getAllAgents().find(
              a => isFederatable(a) && federatedIdFor(a) === federatedTo
            );
            if (found) {
              resolvedLocalId = found.id;
            } else if (mcpServer.externalAgents.has(federatedTo)) {
              // External bridge agent: its federated id IS its local id and
              // its messageQueue key, so deliver straight to that queue (the
              // bridge polls get_pending_messages).
              resolvedLocalId = federatedTo;
            } else if (session.getAllAgents().some(a => a.type === 'chat' && a.id === federatedTo)) {
              // A chat ROOM we host. Record it so the human's ChatPane renders
              // it, then let the room reflector (message:received listener) fan
              // it to the other participants. A room has no per-agent queue, so
              // there is nothing to deliverFipaToLocal — return after recording.
              try { fipaHub.conversations.handleMessage(fipaMessage); } catch { /* ignore */ }
              return;
            } else {
              broadcastSystemMessage(
                `federation: dropped misrouted forward (to ${federatedTo}; no local match)`
              );
              return;
            }
          } else {
            // Older sender without `_federatedTo` — fall back to the
            // wire's `to` and hope for the best.
            resolvedLocalId = ipcMsg.to;
          }
          try { fipaHub.conversations.handleMessage(fipaMessage); } catch { /* ignore */ }
          deliverFipaToLocal(fipaMessage, resolvedLocalId);
        } else {
          try { ipcHub.injectFederatedMessage(ipcMsg); }
          catch (err) { console.error('federation: inbound delivery failed:', err.message); }
        }
      });

      // ── Federated chat room: single-host reflector ───────────────────────
      // A message addressed to a chat room we HOST is fanned out to every other
      // agent we know (local session + external bridges + federated peers),
      // attributed to the original sender. Only the room's host reflects;
      // recipients get a normal message targeted at THEIR own id (never a room
      // id, no room conversationId) so it never re-fans and our own ChatPane
      // does not duplicate it. The human already sees the original via the
      // ChatPane's own conversation listener. This is what makes a room a
      // cross-session broadcast proxy rather than a session-local pane.
      function reflectRoomMessage(fipaMessage) {
        if (!fipaMessage || fipaMessage.receiver == null) return;
        const receivers = Array.isArray(fipaMessage.receiver)
          ? fipaMessage.receiver : [fipaMessage.receiver];
        const localRoomIds = new Set(
          session.getAllAgents().filter(a => a.type === 'chat').map(a => a.id)
        );
        const room = receivers.map(r => r?.name).find(n => localRoomIds.has(n));
        if (!room) return;  // not addressed to a room we host
        const sender = fipaMessage.sender?.name;
        const content = fipaMessage.content;
        // Fan-out set: every agent we can reach, keyed by the id we deliver to
        // (LOCAL id for our own agents/bridges, FEDERATED id for remote peers),
        // minus the original sender, the room itself, and the human.
        const targets = new Set();
        for (const a of session.getAllAgents()) {
          if (isFederatable(a)) targets.add(a.id);
        }
        for (const a of (mcpServer.getExternalAgents?.() || [])) targets.add(a.id);
        // Remote chat rooms are routing endpoints, not broadcast recipients.
        // Reflecting room A into room B makes B reflect the same content back
        // into A (and every other room), minting fresh FIPA ids forever.
        for (const [fid, info] of federationHub.remoteAgents) {
          if (info?.type !== 'chat') targets.add(fid);
        }
        // Both forms: `targets` keys our own agents by LOCAL id while a
        // stamped sender is federated, so deleting only one leaves the
        // sender reflecting the room back at itself.
        targets.delete(sender);
        targets.delete(localSenderId(sender));
        targets.delete(room);
        targets.delete('user');
        targets.delete(undefined);
        for (const to of targets) {
          // Reflect as inform, attributed to the original sender. No room-id
          // receiver / room conversationId → recipients don't loop, our pane
          // doesn't duplicate. Best-effort per target.
          try { fipaHub.inform(sender, to, content); } catch { /* per-target */ }
        }
      }
      fipaHub.conversations.on('message:received', ({ message }) => {
        try { reflectRoomMessage(message); } catch { /* advisory */ }
      });

      // Coordination-event federation: fan locally-published events out to
      // peers, and inject peer events into the local bus. Most useful
      // subscriptions (a peer's deploy lifecycle, agent status, dashboard
      // mutations) cross a federation boundary, so without this the bus only
      // carries an instance's own echoes. 'published' fires for local-origin
      // events only (injectRemote suppresses it), so this never bounces a
      // received event back — belt-and-suspenders with the wire hop guard.
      if (mcpServer.eventBus) {
        mcpServer.eventBus.on('published', (ev) => {
          try { federationHub.broadcastEvent(ev); } catch { /* advisory */ }
        });
        federationHub.on('event', ({ event }) => {
          // Inject only — no re-fan. The peer set is a full mesh (every pair
          // has one direct connection), so the origin's single broadcast
          // already reached every instance; relaying would just deliver
          // duplicates. The wire hop guard + injectRemote's no-re-emit remain
          // as belt-and-suspenders if the topology ever stops being complete.
          try { mcpServer.eventBus.injectRemote(event); } catch { /* advisory */ }
        });
      }

      // Attach the federation router to IPCHub so non-local targets
      // route through the wire instead of failing.
      ipcHub.attachFederation({
        resolveRemote: (id) => federationHub.resolveRemote(id),
        forwardIpcMessage: (msg) => federationHub.forwardIpcMessage(msg),
        federateSenderId: (localId) => {
          if (!localId) return localId;
          const agent = session.getAgent(localId);
          if (agent && isFederatable(agent)) return federatedIdFor(agent);
          return localId;  // already federated, or non-federatable sender
        }
      });

      // Propagate local session changes to peers.
      const onAgentAdded = (agent) => {
        if (isFederatable(agent)) {
          federationHub.announceLocalAgent({
            localId: agent.id, type: agent.type, federatedId: federatedIdFor(agent),
            kind: agent.type === 'chat' ? 'room' : 'pane'
          });
        }
        syncChatAgentsRoster();
      };
      const onAgentRemoved = (agent) => {
        if (isFederatable(agent)) {
          federationHub.announceLocalRemoval({
            localId: agent.id, type: agent.type, federatedId: federatedIdFor(agent)
          });
        }
        syncChatAgentsRoster();
      };
      session.on('agent:added', onAgentAdded);
      session.on('agent:removed', onAgentRemoved);

      // Re-sync chat panes whenever the federated roster changes so
      // their @chat broadcast (and target picker) sees peer agents.
      federationHub.on('peer:connected', () => syncChatAgentsRoster());
      federationHub.on('peer:disconnected', () => syncChatAgentsRoster());
      federationHub.on('roster', () => syncChatAgentsRoster());

      const fedSocketPath = await federationHub.start();
      // Re-advertise with fedSocket so siblings know how to dial us.
      peerRegistry.update({ fedSocket: fedSocketPath });

      // MCPServer surfaces federated agents in list_agents.
      try { mcpServer.attachFederation(federationHub); } catch { /* ignore */ }

      // Roster self-heal. Restored-session agents are added (multi.js ~234)
      // BEFORE onAgentAdded is wired, so their agent:added never announces; and
      // an agent whose pty spawns after the hello handshake is absent from that
      // snapshot too. Without a re-sync it stays invisible in peers' list_agents
      // until it happens to message them. A slow gossip re-broadcasts the live
      // roster so a peer converges within one tick regardless of the race.
      const rosterResyncTimer = setInterval(() => {
        try { federationHub.resyncRoster(); } catch { /* best effort */ }
      }, parseInt(process.env.BUKOWSKI_ROSTER_RESYNC_MS, 10) || 30000);
      if (rosterResyncTimer.unref) rosterResyncTimer.unref();
      // Immediate catch-up once the socket is up (covers agents already
      // federatable now that weren't announced during startup).
      setTimeout(() => { try { federationHub.resyncRoster(); } catch { /* ignore */ } }, 1500);

      // agent:<id>:presence up/down, as this instance sees the roster (todo-2).
      // Derived and injected locally on every instance, never forwarded; see
      // src/events/presence.js for why.
      const presence = mcpServer.eventBus ? createPresence({
        bus: mcpServer.eventBus,
        host: resolvedHost,
        list: () => [
          ...session.getAllAgents().filter(isFederatable).map((a) => ({
            id: federatedIdFor(a), type: a.type, kind: 'pane', via: resolvedHost,
          })),
          ...Array.from(federationHub.remoteAgents.values())
            .filter((r) => r.federatedId && federationHub.peers.has(r.via))
            .map((r) => ({ id: r.federatedId, type: r.type, kind: r.kind, via: r.peerHost })),
        ],
      }) : null;
      let presencePending = null;
      const refreshPresence = () => {
        if (!presence || presencePending) return;
        // Coalesce a burst (a peer's whole roster arriving) into one diff.
        presencePending = setTimeout(() => { presencePending = null; presence.refresh(); }, 250);
        if (presencePending.unref) presencePending.unref();
      };
      session.on('agent:added', refreshPresence);
      session.on('agent:removed', refreshPresence);
      federationHub.on('roster', refreshPresence);
      federationHub.on('peer:connected', refreshPresence);
      federationHub.on('peer:disconnected', refreshPresence);
      // A pty that spawns late, or a hello reconcile that drops agents without
      // a roster event, is caught by the slow tick.
      const presenceTimer = setInterval(refreshPresence, 30000);
      if (presenceTimer.unref) presenceTimer.unref();
      setTimeout(refreshPresence, 1500);

      // --join: federate with a remote bukowski over SSH. The tunnel forwards
      // our fed socket both ways and plants static peers on each side; the
      // existing dial/dedup machinery meshes the two hubs from there.
      if (cliArgs.join) {
        try {
          sshJoin = new SshJoin({
            endpoint: cliArgs.join,
            local: { host: resolvedHost, machineHost: resolvedMachineHost, sessionId: session.id, fedSocket: fedSocketPath },
            // Persistent channel: errors + detail land in the chat scrollback.
            log: (m) => broadcastSystemMessage(`[fed] ${m}`),
            // Transient channel: join lifecycle flashes on the vim-style
            // statusline, auto-clearing after their timeout.
            onStatus: (m, t) => compositor?.showStatusMessage?.(m, t),
          });
          // Defer start: its preflight/discovery/tunnel ssh calls block, so
          // running inline would stall boot AND fire lifecycle flashes before
          // the compositor (statusline) exists. A short defer lets the UI come
          // up first so the flashes actually land.
          setTimeout(() => {
            try { sshJoin.start(); }
            catch (err) { broadcastSystemMessage(`[fed] join ${cliArgs.join} failed: ${err.message}`); }
          }, 800);
        } catch (err) {
          broadcastSystemMessage(`[fed] join ${cliArgs.join} failed: ${err.message}`);
        }
      }

      terminal.onShutdown(() => {
        try { clearInterval(rosterResyncTimer); } catch { /* ignore */ }
        try { clearInterval(presenceTimer); clearTimeout(presencePending); } catch { /* ignore */ }
        try { session.off('agent:added', refreshPresence); session.off('agent:removed', refreshPresence); } catch { /* ignore */ }
        try { session.off('agent:added', onAgentAdded); } catch { /* ignore */ }
        try { session.off('agent:removed', onAgentRemoved); } catch { /* ignore */ }
        try { ipcHub.attachFederation(null); } catch { /* ignore */ }
        try { mcpServer.attachFederation(null); } catch { /* ignore */ }
        try { if (sshJoin) sshJoin.stop(); } catch { /* ignore */ }
        try { federationHub.stop(); } catch { /* ignore */ }
        try { peerRegistry.stop(); } catch { /* ignore */ }
      });
    } catch (err) {
      console.error('Warning: peer registry/federation failed to start:', err.message);
    }
  } catch (err) {
    console.error('Warning: MCP server failed to start:', err.message);
  }

  // Create FIPA UI components
  const conversationList = new ConversationList(fipaHub.conversations);
  chatPane = new ChatPane(fipaHub.conversations, {
    localHost: peerRegistry ? peerRegistry.getHost() : null
  });

  // Wire MCPServer agent connect/disconnect notifications to chat
  mcpServer.on('external_agent:connected', ({ agentId, agentType }) => {
    broadcastSystemMessage(`${agentId} joined the session`);
    // Federate the bridge client so peers can resolve + reply to it. Its
    // assigned id already embeds the host, so localId === federatedId.
    if (federationHub) {
      try {
        federationHub.announceLocalAgent({
          localId: agentId, type: agentType || agentId.split('-')[0], federatedId: agentId,
          kind: 'seat'
        });
      } catch { /* federation optional */ }
    }
  });
  mcpServer.on('external_agent:disconnected', (agentId) => {
    broadcastSystemMessage(`${agentId} left the session`);
    if (federationHub) {
      try {
        federationHub.announceLocalRemoval({
          localId: agentId, type: agentId.split('-')[0], federatedId: agentId
        });
      } catch { /* federation optional */ }
    }
  });

  // Create overlay manager for modal UIs (ACL input, agent picker, etc.)
  const overlayManager = new OverlayManager();

  // Create compositor
  compositor = new Compositor(session, layoutManager, tabBar, chatPane, conversationList, overlayManager);
  compositor.startCursorBlink();

  // Restored dashboard panes are created before the compositor exists, so wire
  // their redraw signal now (freshly-split ones get it in createDashboardPane).
  for (const agent of session.getAllAgents()) {
    if (agent.type === 'dashboard' && typeof agent.on === 'function') {
      agent.on('data', () => compositor.scheduleDraw());
    }
  }

  // Optional compositor health logging for debugging pane slowdowns
  const metricsIntervalMs = parseInt(process.env.BUKOWSKI_COMPOSITOR_METRICS_MS, 10) || 0;

  // Wrap compositor.draw to collect timing/frequency stats
  let drawCount = 0;
  let drawTimeTotal = 0;
  let metricsTimer = null;
  if (metricsIntervalMs > 0 && compositor && typeof compositor.draw === 'function') {
    const originalDraw = compositor.draw.bind(compositor);
    compositor.draw = (...args) => {
      const start = performance.now();
      const result = originalDraw(...args);
      drawCount++;
      drawTimeTotal += performance.now() - start;
      return result;
    };
  }
  if (metricsIntervalMs > 0) {
    metricsTimer = setInterval(() => {
      const ts = new Date().toISOString();
      const panes = layoutManager.getAllPanes();
      const paneCount = panes.length;
      const paneHeights = panes.map(p => {
        const a = session.getAgent(p.agentId);
        return a ? a.getContentHeight() : 0;
      });
      const maxContentHeight = paneHeights.length ? Math.max(...paneHeights) : 0;

      const drawStats = {
        draws: drawCount,
        avgMs: drawCount ? +(drawTimeTotal / drawCount).toFixed(2) : 0
      };
      drawCount = 0;
      drawTimeTotal = 0;

      const metrics = {
        panes: paneCount,
        frameCache: compositor.frameCache?.size || 0,
        paneReflowPhases: compositor.paneReflowPhases?.size || 0,
        reflowTimers: compositor.reflowTimers?.size || 0,
        reflowMaxTimers: compositor.reflowMaxTimers?.size || 0,
        scrollOffsets: compositor.scrollOffsets?.size || 0,
        followTail: compositor.followTail?.size || 0,
        scrollLocks: compositor.scrollLocks?.size || 0,
        bufferBaseYs: compositor.bufferBaseYs?.size || 0,
        clearEvents: compositor.clearEvents?.size || 0,
        outputTimers: outputTimers?.size || 0,
        agentLogBuffers: agentLogBuffers?.size || 0,
        maxContentHeight,
        drawStats
      };
      console.log(`[metrics] ${ts} compositor=${JSON.stringify(metrics)}`);
    }, metricsIntervalMs);
  }

  // Wire up terminal manager for signal handlers
  terminal.setSession(session);
  terminal.setCompositor(compositor);

  // Create input router
  const inputRouter = new InputRouter(session, layoutManager, ipcHub, fipaHub);

  // Create register manager for yank/paste
  const registerManager = new RegisterManager();

  // Track vim state for focused agent
  const vimState = {
    mode: 'insert',  // 'insert' | 'normal' | 'visual' | 'vline'
    normalCursor: { line: 0, col: 0 },
    visualAnchor: { line: 0, col: 0 },
    visualCursor: { line: 0, col: 0 },
    awaitingRegister: false,
    selectedRegister: null
  };

  // Search state
  const searchState = {
    previousMode: 'normal',       // Mode before search started (for extending visual selection)
    active: false,
    pattern: '',
    matches: [],    // [{line, col, length}, ...]
    index: -1,
    direction: 'forward'
  };

  // Command mode state
  const commandState = {
    active: false,
    buffer: ''
  };

  // Chat mode state
  const chatState = {
    inputBuffer: '',
    cursorPos: 0,             // Cursor position within inputBuffer
    selectedAgent: null,      // Target agent for messages
    pendingPerformative: 'inform',  // Default performative
    showAgentPicker: false
  };

  // ACL send mode state (overlay-based)
  const aclState = {
    active: false,
    selectedText: '',           // From visual selection (if any)
    sourceAgent: null,          // Agent where selection was made
    targetAgent: null,          // Selected target agent
    performative: 'inform',     // Current performative
    overlayId: null,            // Reference to open overlay
    agentPickerActive: false    // Whether agent picker is showing
  };

  // Wire states to compositor for rendering
  compositor.searchState = searchState;
  compositor.visualState = vimState;
  compositor.commandState = commandState;
  compositor.chatState = chatState;          // For chat mode input
  compositor.layoutManager = layoutManager;  // For zoom indicator
  compositor.inputRouter = inputRouter;      // For mode indicator
  compositor.fipaHub = fipaHub;              // For sending messages

  // Execute search on focused agent's buffer
  function executeSearch() {
    const focusedPane = layoutManager.getFocusedPane();
    const agent = focusedPane ? session.getAgent(focusedPane.agentId) : null;
    if (!agent || !searchState.pattern) {
      searchState.matches = [];
      return;
    }

    searchState.matches = [];
    try {
      const regex = new RegExp(searchState.pattern, 'gi');
      const contentHeight = agent.getContentHeight();
      for (let i = 0; i < contentHeight; i++) {
        const line = agent.getLineText(i);
        let match;
        while ((match = regex.exec(line)) !== null) {
          // Convert JS-char index/length from regex.exec to cell-col coords
          // so highlighter (which walks getLine cell-by-cell) matches up.
          const startCell = cellColFromCharIdx(line, match.index);
          const endCell = cellColFromCharIdx(line, match.index + match[0].length);
          searchState.matches.push({ line: i, col: startCell, length: endCell - startCell });
        }
      }
    } catch {
      // Invalid regex - ignore
    }

    if (searchState.matches.length > 0) {
      searchState.index = 0;
      jumpToMatch();
    }
  }

  // Jump viewport to current match
  function jumpToMatch() {
    if (searchState.matches.length === 0) return;
    const match = searchState.matches[searchState.index];
    const paneId = layoutManager.focusedPaneId;
    const pane = layoutManager.findPane(paneId);
    if (!pane) return;

    // Scroll to center match in view
    const targetScroll = Math.max(0, match.line - Math.floor(pane.bounds.height / 2));
    compositor.scrollOffsets.set(paneId, targetScroll);
  }

  // Initialize visual mode selection
  function enterVisualMode(mode, fromMode) {
    const focusedPane = layoutManager.getFocusedPane();
    const agent = focusedPane ? session.getAgent(focusedPane.agentId) : null;

    let startLine, startCol;

    if (fromMode === 'normal') {
      // Start from virtual normal cursor
      startLine = vimState.normalCursor.line;
      startCol = vimState.normalCursor.col;
    } else {
      // Start from agent's actual cursor
      if (agent && typeof agent.getBuffer === 'function') {
        const buffer = agent.getBuffer();
        if (buffer) {
          startLine = buffer.baseY + buffer.cursorY;
          startCol = buffer.cursorX;
        } else {
          startLine = 0;
          startCol = 0;
        }
      } else if (agent && typeof agent.getCursorPosition === 'function') {
        // ChatAgent uses getCursorPosition instead
        const pos = agent.getCursorPosition();
        startLine = pos.line;
        startCol = pos.col;
      } else {
        startLine = 0;
        startCol = 0;
      }
    }

    vimState.mode = mode;
    vimState.visualAnchor = { line: startLine, col: startCol };
    vimState.visualCursor = { line: startLine, col: startCol };

    // Ensure the selection start is visible
    ensureLineVisible(startLine);
  }

  // Ensure a line is visible in the viewport. Routes through scrollPane so
  // followTail/scrollLocks update and the draw loop won't snap the viewport
  // back to bottom mid-motion.
  function ensureLineVisible(line) {
    const paneId = layoutManager.focusedPaneId;
    const pane = layoutManager.findPane(paneId);
    if (!pane) return;

    const scrollY = compositor.scrollOffsets.get(paneId) || 0;
    const { height } = pane.bounds;

    let delta = 0;
    if (line < scrollY) {
      delta = line - scrollY;
    } else if (line >= scrollY + height) {
      delta = (line - height + 1) - scrollY;
    }
    if (delta !== 0) {
      compositor.scrollPane(paneId, delta);
    }
  }

  // Move visual cursor and keep it visible
  function moveVisualCursor(dir, count = 1) {
    const focusedPane = layoutManager.getFocusedPane();
    const agent = focusedPane ? session.getAgent(focusedPane.agentId) : null;
    if (!agent) return;

    const contentHeight = agent.getContentHeight();

    for (let i = 0; i < count; i++) {
      switch (dir) {
        case 'up':
          vimState.visualCursor.line = Math.max(0, vimState.visualCursor.line - 1);
          break;
        case 'down':
          vimState.visualCursor.line = Math.min(contentHeight - 1, vimState.visualCursor.line + 1);
          break;
        case 'left': {
          if (vimState.visualCursor.col <= 0) break;
          const lineText = agent.getLineText(vimState.visualCursor.line) || '';
          const charIdx = charIdxFromCellCol(lineText, vimState.visualCursor.col);
          const prev = stepGraphemeLeft(lineText, charIdx);
          vimState.visualCursor.col = cellColFromCharIdx(lineText, prev);
          break;
        }
        case 'right': {
          const lineText = agent.getLineText(vimState.visualCursor.line) || '';
          const lastCol = lastGraphemeCellCol(lineText);
          if (vimState.visualCursor.col >= lastCol) break;
          const charIdx = charIdxFromCellCol(lineText, vimState.visualCursor.col);
          const next = stepGraphemeRight(lineText, charIdx);
          vimState.visualCursor.col = cellColFromCharIdx(lineText, next);
          break;
        }
      }
    }

    ensureLineVisible(vimState.visualCursor.line);
  }

  // Yank selection to register
  function yankSelection(targetRegister = null) {
    const focusedPane = layoutManager.getFocusedPane();
    const agent = focusedPane ? session.getAgent(focusedPane.agentId) : null;
    if (!agent) return;

    const text = extractSelectedText(agent, vimState);
    if (!text) return;

    const type = vimState.mode === 'vline' ? 'line'
      : vimState.mode === 'vblock' ? 'block'
      : 'char';
    const reg = targetRegister?.toLowerCase() || null;
    const append = targetRegister && /[A-Z]/.test(targetRegister);

    if (reg === '+' || reg === '*') {
      // System clipboard
      registerManager.setClipboard(text);
    } else {
      // Per-agent register
      registerManager.yank(agent.id, text, type, reg, append);
      // Also sync to system clipboard (unless specific register requested)
      if (!targetRegister) {
        const b64 = Buffer.from(text).toString('base64');
        process.stdout.write(`\x1b]52;c;${b64}\x07`);
      }
    }

    // Return to normal mode
    vimState.mode = 'normal';
  }

  // Paste from register
  function pasteFromRegister(after = true, registerName = null) {
    const focusedPane = layoutManager.getFocusedPane();
    const agent = focusedPane ? session.getAgent(focusedPane.agentId) : null;
    if (!agent || !agent.pty) return;

    const reg = registerName?.toLowerCase() || '"';
    let entry;

    if (reg === '+' || reg === '*') {
      entry = registerManager.clipboard;
    } else {
      entry = registerManager.get(agent.id, reg);
    }

    if (!entry || !entry.content) return;

    // Write content to agent's PTY
    agent.write(entry.content);
  }

  // Debounce timer for terminal resize (prevents flooding agents with SIGWINCH)
  let terminalResizeTimer = null;

  // Smart reflow detection - wait for output to stabilize instead of fixed timeout
  let reflowSilenceTimer = null;
  let reflowMaxTimer = null;
  const REFLOW_SILENCE_MS = 20;   // Consider reflow complete after 20ms of no output
  const REFLOW_MAX_MS = 100;      // Max wait in case agent produces no output
  let outputSilenceMs = parseInt(process.env.BUKOWSKI_OUTPUT_SILENCE_DURATION, 10) || 16;
  const outputTimers = new Map(); // per-agent debounce timers

  function onReflowComplete() {
    if (compositor.resizePhase !== 'reflowing') return;

    clearTimeout(reflowSilenceTimer);
    clearTimeout(reflowMaxTimer);
    reflowSilenceTimer = null;
    reflowMaxTimer = null;

    compositor.restoreScrollPositions();
    compositor.clearFrameCache();  // Also sets resizePhase = 'idle'
    compositor.draw();
  }

  function onAgentOutputDuringReflow() {
    if (compositor.resizePhase !== 'reflowing') return;
    // Reset silence timer - agent is still producing output
    clearTimeout(reflowSilenceTimer);
    reflowSilenceTimer = setTimeout(onReflowComplete, REFLOW_SILENCE_MS);
  }

  // Handle terminal resize
  function handleResize() {
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;

    // At START of resize sequence: capture current frames AND scroll positions
    // This is TRUE double-buffering - we show cached frames during resize
    if (compositor.resizePhase === 'idle') {
      compositor.captureFrames();       // Snapshot current display (sets phase='cached')
      compositor.cacheScrollPositions(); // Remember scroll state
    }

    // Update bounds and draw from CACHED frames (cropped/padded)
    // NOT reading from xterm.js - avoids ugly-wrap artifacts
    compositor.updateBounds(cols, rows);
    compositor.draw();  // Uses frameCache, not live xterm content

    // Debounce actual terminal resize (SIGWINCH to agents)
    // This prevents Claude from redrawing dozens of times during mousewheel resize
    clearTimeout(terminalResizeTimer);
    terminalResizeTimer = setTimeout(() => {
      terminalResizeTimer = null;

      // Transition to 'reflowing' phase - skip draws during SIGWINCH processing
      compositor.startReflowing();

      // Now resize all terminals (triggers reflow + SIGWINCH)
      for (const pane of layoutManager.getAllPanes()) {
        const agent = session.getAgent(pane.agentId);
        if (agent && agent.pty) {
          agent.resize(pane.bounds.width, pane.bounds.height);
        } else if (agent && !agent.pty && typeof agent.resize === 'function') {
          // Virtual panes (ChatAgent, DashboardAgent) have no PTY but need a
          // resize so they re-render to the new bounds.
          agent.resize(pane.bounds.width, pane.bounds.height);
        }
      }

      // Smart reflow detection: wait for agent output to stabilize
      // Max timeout fallback (in case agent produces no output)
      reflowMaxTimer = setTimeout(onReflowComplete, REFLOW_MAX_MS);
      // Start silence timer (will be reset by agent output)
      reflowSilenceTimer = setTimeout(onReflowComplete, REFLOW_SILENCE_MS);
    }, 100);  // Wait 100ms after last resize event
  }

  // Execute ex-command
  // Capture agent session IDs from filesystem before saving
  // Always refresh by finding most recently modified session for each agent's cwd
  // This handles cases where user runs /resume inside an agent to switch sessions
  async function captureAgentSessions() {
    const cwd = process.cwd();
    const assignedIds = new Set();

    // Sort agents by spawnedAt so earlier agents get first pick
    const agents = session.getAllAgents().sort((a, b) => (a.spawnedAt || 0) - (b.spawnedAt || 0));

    // Sessions held by claude processes outside this instance (an external
    // REPL in the same cwd, another instance's panes) are never ours to guess.
    const ownPids = new Set(agents.flatMap((a) => (a.pty ? a._descendantPids?.() || [] : [])));
    for (const [pid, sid] of liveClaudeSessions()) if (!ownPids.has(pid)) assignedIds.add(sid);

    for (const agent of agents) {
      // Ask the live process which session it runs, every pass: codex via the
      // rollout fd it holds, claude via its ~/.claude/sessions/<pid>.json. This
      // outranks anything scraped, resumed or guessed earlier — a restore can
      // resume the wrong id and a scrape can match any `--resume <uuid>` text
      // on screen (bug-45). Codex prints no per-session id, so mtime guessing
      // lands several codex panes on one session; the fd is its only truth.
      if (agent.pty && typeof agent.resolveLiveSessionId === 'function') {
        const liveId = agent.resolveLiveSessionId();
        if (liveId && !assignedIds.has(liveId)) {
          if (liveId !== agent.agentSessionId || agent.sessionIdSource === 'guessed' || !agent.sessionIdSource) {
            agent.setSessionId(liveId, agent.type === 'codex' ? 'fd' : 'registry');
          }
          agent.sessionIdCaptured = true;
        }
      }

      // PTY-scraped IDs (from "claude --resume <UUID>" printed at exit) are authoritative
      if (agent.sessionIdCaptured && agent.agentSessionId) {
        assignedIds.add(agent.agentSessionId);
        continue;
      }

      if (!agent.spawnedAt) {
        // Agent never spawned, preserve existing ID if any
        if (agent.agentSessionId) {
          assignedIds.add(agent.agentSessionId);
        }
        continue;
      }

      try {
        // Fall back to filesystem mtime when no PTY scrape is available
        const sessionId = await findLatestSession(agent.type, cwd, agent.spawnedAt, assignedIds);
        if (sessionId) {
          // Re-finding the id we already hold proves nothing new, but must not
          // demote a minted/resumed id to 'guessed' either (ADR 0003).
          if (sessionId !== agent.agentSessionId) agent.setSessionId(sessionId, 'guessed');
          assignedIds.add(sessionId);
        } else if (agent.agentSessionId) {
          // No new session found, preserve existing
          assignedIds.add(agent.agentSessionId);
        }
      } catch {
        // On error, preserve existing ID if any
        if (agent.agentSessionId) {
          assignedIds.add(agent.agentSessionId);
        }
      }
    }

    // Invariant: no two agents may share an agentSessionId. The per-agent guards
    // above only prevent a collision WITHIN this pass; a stale duplicate already
    // in the session file (e.g. resolveCodexSessionId once handed one codex pane
    // its sibling's open rollout fd) would otherwise survive untouched. A shared
    // id means both agents resume onto one conversation and one clobbers the
    // other — the blcad codex-1/codex-2 corruption. Final sweep: keep the best
    // claimant (a live PTY-scraped id outranks a guessed one, then earliest
    // spawnedAt) and null the rest so only one agent owns each conversation.
    const owners = new Map();
    for (const agent of agents) {
      const id = agent.agentSessionId;
      if (!id) continue;
      const prev = owners.get(id);
      if (!prev) { owners.set(id, agent); continue; }
      const captWins = !!prev.sessionIdCaptured !== !!agent.sessionIdCaptured;
      const keep = captWins
        ? (prev.sessionIdCaptured ? prev : agent)
        : ((prev.spawnedAt || 0) <= (agent.spawnedAt || 0) ? prev : agent);
      const drop = keep === prev ? agent : prev;
      drop.setSessionId(null);
      owners.set(id, keep);
    }
  }

  // ── Autosave ────────────────────────────────────────────────────────────
  // The engine historically saved a session only on an explicit `:w`; the
  // SIGINT/SIGTERM shutdown destroyed the session WITHOUT saving. A host reboot
  // (which SIGTERMs every pane) therefore lost the whole fleet's live state even
  // though each agent's LLM transcript survived on disk. Autosave closes that:
  //   - periodic async save bounds loss to AUTOSAVE_MS on an uncaught-exception
  //     crash (which skips the shutdown callbacks),
  //   - a synchronous save on clean SIGINT/SIGTERM captures the final state
  //     (the signal handlers exit in the same tick, so it cannot be async).
  // `--restore latest` then resumes the newest autosave; `--restore <name>`
  // resumes the named one. Both re-inject each agent's resume args.
  const AUTOSAVE_MS = Math.max(
    5000,
    parseInt(process.env.BUKOWSKI_AUTOSAVE_MS, 10) || 30000
  );
  let autosaveInFlight = false;

  // Shared pre-save step: sync the focused pane and (best-effort) capture each
  // agent's resume id so the snapshot can continue the right conversation.
  // Returns a restore fn the caller MUST run after the save completes.
  // Zoom-safe: when a pane is zoomed, layoutManager.layout (=== session.layout)
  // is a detached single-pane view and the real multi-pane tree lives in
  // savedLayout. Saving the live layout then persists a 1-pane layout, so a
  // later restore collapses the whole roster to one pane — the blcad corruption.
  // Only `:w` guarded this; autosave and the signal-path sync save did not.
  function prepareSessionForSave() {
    try { session.focusedPaneId = layoutManager.focusedPaneId; } catch { /* ignore */ }
    try { session.zoomed = layoutManager.isZoomed(); } catch { /* ignore */ }
    let restore = () => {};
    try {
      if (layoutManager.isZoomed && layoutManager.isZoomed() && layoutManager.savedLayout) {
        const zoomedLayout = session.layout;
        session.layout = layoutManager.savedLayout;
        restore = () => { session.layout = zoomedLayout; };
      }
    } catch { /* on error, save the live layout rather than skip the save */ }
    return restore;
  }

  async function autosaveSession() {
    if (autosaveInFlight) return;      // never overlap saves
    if (!session || !session.name) return;
    autosaveInFlight = true;
    const restore = prepareSessionForSave();
    try {
      await captureAgentSessions();    // scrape/guess per-agent resume ids
      await session.save(undefined, fipaHub.conversations);
    } catch { /* autosave is best-effort; a failed tick retries next interval */ }
    finally { restore(); autosaveInFlight = false; }
  }

  // Synchronous last-write for the signal path. Uses whatever resume ids the
  // last periodic autosave already captured (PTY-scraped ids are authoritative
  // and sticky), so it does not need the async capture to run first.
  function persistSessionSync() {
    if (!session || !session.name) return;
    const restore = prepareSessionForSave();
    try {
      session.saveSync(undefined, fipaHub.conversations);
    } catch { /* best-effort */ }
    finally { restore(); }
  }

  // Command execution delegated to CommandExecutor (initialized after dispatcher)
  let commandExecutor = null;
  function executeCommand(cmd) {
    if (commandExecutor) {
      commandExecutor.execute(cmd);
    }
  }

  // Initial setup
  const cols = process.stdout.columns || 80;
  const rows = process.stdout.rows || 24;
  compositor.resize(cols, rows);

  // Spawn agents for all panes
  // For restored sessions, inject resume args so agents continue their conversations
  // For new sessions, spawn the initial agent fresh
  const allPanes = layoutManager.getAllPanes();
  for (let i = 0; i < allPanes.length; i++) {
    const pane = allPanes[i];
    const agent = session.getAgent(pane.agentId);
    // Skip virtual panes (chat/dashboard — no PTY/spawn) and already-spawned agents
    if (agent && !agent.pty && agent.type !== 'chat' && agent.type !== 'dashboard') {
      // On fresh sessions, drop any stale saved agentSessionId to avoid reusing old resumes
      if (!restoredSession) {
        agent.setSessionId(null);
      }

      // If restoring a session, rebuild command+args from AGENT_TYPES + resume args
      // Don't use saved agent.args/command - they may contain old resume args or a
      // stale command (e.g. 'node' from a prior install with a local entrypoint)
      // Also inject FIPA reminder prompt
      if (restoredSession) {
        const typeConfig = AGENT_TYPES[agent.type];
        if (typeConfig) {
          const baseArgs = typeConfig.args || [];
          // Validate session ID is a proper UUID before using it
          const sessionId = agent.agentSessionId;
          const isValidUuid = sessionId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId);
          const resumeArgs = typeConfig.getResumeArgs?.(isValidUuid ? sessionId : null) || [];
          // -c overrides are global options: they must precede `resume`.
          const binding = getPaneBindingArgs(AGENT_TYPES, agent.type, agent.id);
          const combinedArgs = [...baseArgs, ...binding, ...resumeArgs];
          const fipaArgs = getFIPAPromptArgs(AGENT_TYPES, agent.type, combinedArgs);
          agent.command = typeConfig.command;
          agent.args = [...combinedArgs, ...fipaArgs];
          // We just told this agent which session to resume, so the id is
          // known rather than inferred — mark it authoritative so the next
          // save does not re-derive it from transcript mtimes and hand it to
          // a sibling pane.
          // A guessed id stays guessed: resuming it does not prove it was this
          // pane's conversation, so it must not carry an alias (ADR 0003).
          if (isValidUuid) {
            agent.setSessionId(sessionId, agent.sessionIdSource === 'guessed' ? 'guessed' : 'resumed');
            agent.sessionIdCaptured = true;  // either way, never re-derive by mtime
          }
        }
      }

      // For the first pane, use half width trick for Claude banner
      if (i === 0 && agent.type === 'claude') {
        const initialWidth = Math.floor(pane.bounds.width / 2);
        agent.spawn(initialWidth, pane.bounds.height);
        // Resize to actual size after banner renders
        setTimeout(() => {
          agent.resize(pane.bounds.width, pane.bounds.height);
        }, 100);
      } else {
        agent.spawn(pane.bounds.width, pane.bounds.height);
      }
    }
  }

  // Re-zoom a session saved zoomed. Every agent spawned at its split bounds
  // first; the resize then grows the zoomed one, as a manual zoom does.
  if (restoredSession && session.zoomed && layoutManager.findPane(layoutManager.focusedPaneId)) {
    if (layoutManager.toggleZoom()) handleResize();
  }

  // Enter raw mode
  process.stdin.setRawMode(true);
  process.stdin.resume();

  // Mouse mode. Via TerminalManager so the state is tracked for C-Space m —
  // and so BUKOWSKI_NO_MOUSE=1 is finally honoured on this path: the guard
  // lived only in TerminalManager.setup(), which multi.js never calls (it runs
  // on SIGCONT), so the escape went out regardless and the clients that
  // variable exists for got the mouse mode they had opted out of.
  terminal.setMouseCapture(true);
  compositor.mouseCaptured = terminal.mouseCaptured;

  // Resize handler
  process.stdout.on('resize', handleResize);

  // Create new agent (for splits)
  // Set up handlers for an agent's PTY (data + exit)
  function setupAgentHandlers(agent) {
    if (!agent.pty) return;

    // Coalesce PTY output to avoid mid-update flicker on wrapped content.
    agent.pty.onData((data) => {
      logAgentData(agent.id, data);
      if (compositor.resizePhase === 'reflowing') {
        onAgentOutputDuringReflow();  // Smart reflow detection
        return;
      }

      const pane = layoutManager.findPaneByAgent(agent.id);
      if (pane) {
        // Detect full refresh sequences - these indicate major redraw
        // \x1b[2J = clear screen, \x1b[H\x1b[J = cursor home + clear below
        if (data.includes('\x1b[2J') || data.includes('\x1b[H\x1b[J')) {
          compositor.enterOutputReflow(pane.id);
          compositor.recordClear(pane.id);
        }

        // Check for output reflow (large buffer churn near scrollback limit)
        compositor.checkOutputReflow(pane.id, agent);

        // Skip regular scheduling if this pane just entered output reflow
        if (compositor.paneReflowPhases.get(pane.id) === 'reflowing') {
          return;
        }
      }

      // Per-agent debounce timer
      const existing = outputTimers.get(agent.id);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        outputTimers.delete(agent.id);
        compositor.scheduleDraw();
      }, outputSilenceMs);
      outputTimers.set(agent.id, timer);
    });

    agent.pty.onExit(({ exitCode }) => handleAgentExit(agent, exitCode));
  }

  function createNewAgent(type = 'claude', extraArgs = []) {
    const config = AGENT_TYPES[type];
    if (!config || !config.command) {
      // Fallback to claude if type not available
      type = 'claude';
    }
    const agentConfig = AGENT_TYPES[type];

    // Find next available ID (don't just use count - there may be gaps)
    const existingAgents = session.getAllAgents().filter(a => a.type === type);
    const existingIds = new Set(existingAgents.map(a => a.id));
    let nextNum = 1;
    while (existingIds.has(`${type}-${nextNum}`)) {
      nextNum++;
    }
    const newId = `${type}-${nextNum}`;

    // Combine base args with any extra CLI args (e.g., --continue)
    // Inject FIPA reminder if user didn't provide their own prompt
    // Bind the bridge to THIS pane before any subcommand, so a codex agent has
    // one identity instead of a pane and a churning seat (bug-28).
    const binding = getPaneBindingArgs(AGENT_TYPES, type, newId);
    const baseArgs = [...agentConfig.args, ...binding, ...extraArgs];
    const fipaArgs = getFIPAPromptArgs(AGENT_TYPES, type, baseArgs);
    const fresh = getFreshSessionArgs(AGENT_TYPES, type, baseArgs);
    const fullArgs = [...baseArgs, ...fresh.args, ...fipaArgs];

    const newAgent = new Agent({
      id: newId,
      name: agentConfig.name,
      type,
      command: agentConfig.command,
      args: fullArgs,
      autostart: true
    });
    // Authoritative: we chose this id, so capture must never re-guess it.
    if (fresh.sessionId) newAgent.setSessionId(fresh.sessionId, 'minted');

    session.addAgent(newAgent);

    // Announce new agent in chat
    broadcastSystemMessage(`${newAgent.name} (${newAgent.id}) joined the session`);

    return newAgent;
  }

  // Pending chat split direction (set when conversation picker is shown)
  let pendingChatSplit = null;

  // Create a ChatAgent for a conversation and add it to a pane
  function createChatPane(conversationId, splitDir = 'horizontal') {
    // Create ChatAgent
    const chatAgent = new ChatAgent(conversationId, fipaHub.conversations, fipaHub);
    // Include federated peers so @chat broadcasts reach them too.
    chatAgent.setAvailableAgents(
      (typeof getReachableAgents === 'function')
        ? getReachableAgents()
        : session.getAllAgents().filter(a => a.type !== 'chat')
    );

    // Add to session
    session.addAgent(chatAgent);
    flushPendingChatErrors();

    // Create pane
    let newPane;
    if (splitDir === 'horizontal') {
      newPane = layoutManager.splitHorizontal(chatAgent.id);
    } else {
      newPane = layoutManager.splitVertical(chatAgent.id);
    }

    if (newPane) {
      chatAgent.resize(newPane.bounds.width, newPane.bounds.height);

      // Listen for chat agent output
      chatAgent.on('data', () => compositor.scheduleDraw());
    }

    handleResize();
    return chatAgent;
  }

  // Create a DashboardAgent (project board) and add it to a pane. Mirrors
  // createChatPane: a virtual, PTY-less pane that tiles like any other.
  function createDashboardPane(splitDir = 'horizontal') {
    // One board is plenty — focus an existing one instead of stacking.
    // Real panes: a board hidden behind a zoom still counts, otherwise
    // "one board is plenty" silently stacked a second one.
    const existing = layoutManager.getRealPanes().find(p => p.agentId.startsWith('dashboard-'));
    if (existing) {
      // showAgent re-zooms onto the owning pane when zoomed; focusPane alone
      // cannot reach a pane that is not in the detached zoom layout.
      if (!layoutManager.showAgent(existing.agentId)) layoutManager.focusPane(existing.id);
      compositor.draw();
      return session.getAgent(existing.agentId);
    }

    // Find next free dashboard-N id.
    const taken = new Set(session.getAllAgents().filter(a => a.type === 'dashboard').map(a => a.id));
    let num = 1;
    while (taken.has(`dashboard-${num}`)) num++;

    const dashAgent = new DashboardAgent(dashboardStore, { id: `dashboard-${num}` });
    session.addAgent(dashAgent);

    const newPane = splitDir === 'vertical'
      ? layoutManager.splitVertical(dashAgent.id)
      : layoutManager.splitHorizontal(dashAgent.id);

    if (newPane) {
      dashAgent.resize(newPane.bounds.width, newPane.bounds.height);
      dashAgent.on('data', () => compositor.scheduleDraw());
    }

    handleResize();
    return dashAgent;
  }

  // Show conversation picker overlay
  function showConversationPicker(splitDir = 'horizontal') {
    pendingChatSplit = splitDir;

    const conversations = ConversationPicker.getConversationList(fipaHub.conversations);
    const agents = session.getAllAgents().filter(a => a.type !== 'chat');

    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    const overlayWidth = Math.min(50, cols - 4);
    const overlayHeight = Math.min(conversations.length + 4, 15);

    overlayManager.show({
      id: 'conversation-picker',
      type: 'conversation-picker',
      x: Math.floor((cols - overlayWidth) / 2),
      y: Math.floor((rows - overlayHeight) / 2),
      width: overlayWidth,
      height: overlayHeight,
      title: 'Select Conversation',
      conversations,
      conversationManager: fipaHub.conversations,
      agents
    });

    compositor.draw();
  }

  // Open the interactive project-dashboard overlay (Ctrl+Space d)
  function showDashboardOverlay() {
    if (!dashboardStore) {
      compositor.showStatusMessage?.('dashboard not available on this instance');
      return;
    }
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    const width = Math.min(80, Math.max(40, cols - 4));
    const height = Math.min(24, Math.max(8, rows - 4));
    overlayManager.show({
      id: 'dashboard',
      type: 'dashboard',
      x: Math.floor((cols - width) / 2),
      y: Math.floor((rows - height) / 2),
      width,
      height,
      title: 'Project Dashboard',
      store: dashboardStore,
    });
    compositor.draw();
  }

  // Focus or create chat pane (for Ctrl+Space c)
  function focusOrCreateChatPane() {
    // Ensure we're not in legacy chat mode (pane-based now)
    if (inputRouter.getMode() === 'chat') {
      inputRouter.setMode('insert');
    }

    // Find existing chat panes
    const chatPanes = layoutManager.getRealPanes().filter(p => p.agentId.startsWith('chat-'));

    if (chatPanes.length > 0) {
      // Focus the most recent chat pane. Real panes, so Ctrl+Space c focuses
      // the existing chat instead of spawning another one whenever the current
      // pane is zoomed.
      const target = chatPanes[chatPanes.length - 1];
      if (!layoutManager.showAgent(target.agentId)) layoutManager.focusPane(target.id);
      compositor.draw();
    } else {
      // No chat panes - show conversation picker to create one
      showConversationPicker('horizontal');
    }
  }

  // Handle input actions from InputRouter
  // NOTE: All handlers have been extracted to src/handlers/*
  // This function is kept as a fallback for any unextracted actions
  function handleAction(result) {
    if (result && result.action === 'dashboard_overlay') {
      showDashboardOverlay();
      return;
    }
    if (result && result.action === 'mouse_toggle') {
      const r = terminal.setMouseCapture();
      compositor.mouseCaptured = terminal.mouseCaptured;
      compositor.showStatusMessage(r.changed
        ? (r.captured ? 'mouse captured' : 'mouse released - drag to select, C-Space m to re-take')
        : `mouse stays off (${r.reason || 'unchanged'})`);
      return;
    }
    // All handlers extracted to:
    // - layout: focus_direction, focus_next, focus_prev, focus_chat, split_*, close_*, new_tab, etc.
    // - vim: cursor_*, scroll_*, word_*, find_char, goto_*, jump_*
    // - search: search_*, command_*
    // - session: save_session, quit_*, passthrough
    // - visual: mode_change, extend_*, visual_cancel
    // - yank: yank_*, delete_*, paste, await_register, register_selected
    // - fipa: fipa_*
    // - chat: chat_*
    // - acl: acl_*
    //
    // If you see this message, an action slipped through:
    // console.log('Unhandled action:', result.action);
  }

  // Set up action dispatcher (compatibility layer - forwards to handleAction)
  const dispatcher = new ActionDispatcher();
  dispatcher.setContext({
    session,
    layoutManager,
    compositor,
    inputRouter,
    registerManager,
    fipaHub,
    overlayManager,
    terminal,
    vimState,
    searchState,
    commandState,
    chatState,
    aclState,
    AGENT_TYPES,
    onHandleResize: handleResize,
    onHandleAction: handleAction,
    onExecuteCommand: executeCommand,
    onCreateNewAgent: createNewAgent,
    onSetupAgentHandlers: setupAgentHandlers,
    onCreateChatPane: createChatPane,
    onCreateDashboardPane: createDashboardPane,
    onShowConversationPicker: showConversationPicker,
    onFocusOrCreateChatPane: focusOrCreateChatPane,
    onYankSelection: yankSelection,
    onEnterVisualMode: enterVisualMode,
    onMoveVisualCursor: moveVisualCursor,
    onExecuteSearch: executeSearch,
    onJumpToMatch: jumpToMatch,
    onPasteFromRegister: pasteFromRegister,
    chatPane,
    ipcHub
  });
  dispatcher.setFallbackHandler(handleAction);

  // Initialize CommandExecutor (needs dispatcher for action dispatch)
  commandExecutor = new CommandExecutor({
    layoutManager,
    terminal,
    session,
    ipcHub,
    fipaHub,
    dispatcher,
    dashboardStore,
    AGENT_TYPES,
    resolveAgentType,
    onCaptureAgentSessions: captureAgentSessions,
    onSetOutputSilence: (ms) => { outputSilenceMs = ms; },
    onSetEchoTimeout: (ms) => { fipaEchoTimeoutMs = ms; },
    onShowStatusMessage: (msg, timeout) => compositor.showStatusMessage(msg, timeout),
    onSetPrefix: (spec) => inputRouter.setPrefix(spec),
    onListAgentNames: (opts) => mcpServer.addressableNames(opts),
    onIsAgentReachable: (id) => mcpServer._isKnownAgent(id)
  });
  inputRouter.setCommandCompleter((buffer) => commandExecutor.complete(buffer));

  // Input handling
  let chatEscBuffer = '';
  let chatEscTimer = null;
  process.stdin.on('data', (data) => {
    let str = data.toString();

    // In chat mode, buffer lone ESC to allow split escape sequences (e.g. Ctrl+Arrow).
    const focusedPane = layoutManager.getFocusedPane();
    const focusedAgent = focusedPane ? session.getAgent(focusedPane.agentId) : null;
    const chatFocused = focusedAgent?.type === 'chat' || focusedAgent?.type === 'dashboard';
    if (chatFocused) {
      if (chatEscBuffer) {
        str = chatEscBuffer + str;
        chatEscBuffer = '';
      }

      if (str.startsWith('\x1b[200~')) {
        if (!str.includes('\x1b[201~')) {
          chatEscBuffer = str;
          return;
        }
      } else if (str.startsWith('\x1b') && !/[A-Za-z~]$/.test(str)) {
        chatEscBuffer = str;
        if (str === '\x1b') {
          if (chatEscTimer) clearTimeout(chatEscTimer);
          chatEscTimer = setTimeout(() => {
            const buffered = chatEscBuffer;
            chatEscBuffer = '';
            chatEscTimer = null;
            const result = inputRouter.handle(buffered);
            dispatcher.dispatch(result);
          }, 25);
        }
        return;
      }
    }

    // Mouse handling (SGR)
    // SGR button encoding:
    //   bits 0-1: button (0=left, 1=middle, 2=right)
    //   bit 2: shift
    //   bit 3: meta/alt
    //   bit 4: ctrl
    //   64/65: scroll up/down
    const mouseMatch = str.match(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
    if (mouseMatch) {
      const btn = parseInt(mouseMatch[1]);
      const mx = parseInt(mouseMatch[2]) - 1;  // 1-indexed to 0-indexed
      const my = parseInt(mouseMatch[3]) - 1;

      // Extract modifiers and base button
      const isShift = (btn & 4) !== 0;
      const isMeta = (btn & 8) !== 0;  // Alt/Meta key
      const isCtrl = (btn & 16) !== 0;
      const baseBtn = btn & ~(4 | 8 | 16); // Remove modifier bits

      if (mouseMatch[4] === 'M') {
        // Left click (btn 0) - focus pane under mouse or tab bar click
        if (baseBtn === 0 && !isShift && !isCtrl && !isMeta) {
          if (my === 0) {
            // Tab bar click - map x position to agent tab
            const tabIndex = tabBar.getTabAtPosition(mx, compositor.cols);
            if (tabIndex !== -1) {
              const agents = session.getAllAgents();
              if (tabIndex < agents.length) {
                layoutManager.focusByAgent(agents[tabIndex].id);
                handleResize();
              }
            }
          } else {
            const pane = layoutManager.findPaneAt(mx, my);
            if (pane && pane.id !== layoutManager.focusedPaneId) {
              layoutManager.focusPane(pane.id);
            }
          }
        }
        // Ctrl+scroll wheel - vertical pane resize (adjust horizontal splits)
        else if (isCtrl && (baseBtn === 64 || baseBtn === 65)) {
          const delta = baseBtn === 64 ? 1 : -1;
          if (layoutManager.resizeAtPosition(mx, my, 'vertical', delta)) {
            handleResize();
          }
        }
        // Shift or Alt+scroll wheel - horizontal pane resize (adjust vertical splits)
        else if ((isShift || isMeta) && (baseBtn === 64 || baseBtn === 65)) {
          const delta = baseBtn === 64 ? 1 : -1;
          if (layoutManager.resizeAtPosition(mx, my, 'horizontal', delta)) {
            handleResize();
          }
        }
        // Plain scroll wheel - scroll pane under mouse
        else if (baseBtn === 64 || baseBtn === 65) {
          const pane = layoutManager.findPaneAt(mx, my);
          if (pane) {
            const delta = baseBtn === 64 ? -3 : 3;
            compositor.scrollPane(pane.id, delta);
          }
        }
      }
      return;
    }

    // Handle overlay input first (if overlay is active)
    if (overlayManager.hasActiveOverlay()) {
      const overlay = overlayManager.getFocused();
      if (overlay && typeof overlay.handleInput === 'function') {
        const result = overlay.handleInput(str);

        if (result.action === 'conversation_new') {
          // Start new conversation - create new one and open chat pane
          overlayManager.hide(overlay.id);
          const conversation = fipaHub.conversations.createConversation?.();
          const conversationId = conversation?.id || Date.now().toString();
          createChatPane(conversationId, pendingChatSplit || 'horizontal');
          pendingChatSplit = null;
          compositor.draw();
          return;
        }

        if (result.action === 'conversation_select') {
          // Select existing conversation
          overlayManager.hide(overlay.id);
          createChatPane(result.conversationId, pendingChatSplit || 'horizontal');
          pendingChatSplit = null;
          compositor.draw();
          return;
        }

        if (result.action === 'picker_cancel') {
          overlayManager.hide(overlay.id);
          pendingChatSplit = null;
          compositor.draw();
          return;
        }

        if (result.action === 'picker_move') {
          compositor.draw();
          return;
        }

        if (result.action === 'dashboard_close') {
          overlayManager.hide(overlay.id);
          compositor.draw();
          return;
        }

        // ACL overlay cancel (ESC) — hide it. Without this the overlay's
        // acl_cancel fell through to the catch-all redraw below and the modal
        // could never be dismissed (the working acl_cancel handler lives in the
        // dispatcher path, which is unreachable while an overlay is active).
        if (result.action === 'acl_cancel') {
          overlayManager.hide(overlay.id);
          compositor.draw();
          return;
        }

        // ACL overlay send (Enter with a target selected) — dispatch via FIPAHub
        // using the overlay's own state, then hide. Mirrors aclHandlers.acl_send.
        if (result.action === 'acl_send') {
          const { performative, from, to, content } = result;
          if (to && content && content.trim()) {
            const fromId = from || null;
            switch (performative) {
              case 'request':   fipaHub.request(fromId, to, content); break;
              case 'query-if':  fipaHub.queryIf(fromId, to, content); break;
              case 'query-ref': fipaHub.queryRef(fromId, to, content); break;
              case 'subscribe': fipaHub.subscribe(fromId, to, { topic: content }); break;
              case 'cfp': {
                const others = session.getAllAgents()
                  .filter(a => a.id !== fromId)
                  .map(a => a.id);
                fipaHub.cfp(fromId, others, { task: content });
                break;
              }
              case 'inform':    fipaHub.inform(fromId, to, content); break;
              default:          fipaHub.inform(fromId, to, { [performative]: content });
            }
          }
          overlayManager.hide(overlay.id);
          compositor.draw();
          return;
        }

        // Other overlay actions just redraw (e.g. dashboard navigation)
        compositor.draw();
        return;
      }
    }

    // Parked pane (agent exited cleanly, kept open): 'r' relaunches the resumed
    // session, 'q' closes the pane. Other keys fall through so Ctrl+Space prefix /
    // pane navigation still work while parked (they no-op against the dead PTY).
    {
      const fp = layoutManager.findPane(layoutManager.focusedPaneId);
      const fa = fp && session.getAgent(fp.agentId);
      if (fa && fa._parked) {
        if (str === 'r' || str === 'R') { relaunchParkedAgent(fa); return; }
        if (str === 'q' || str === 'Q') { closeParkedPane(fa); return; }
      }
    }

    // Route input through dispatcher
    const result = inputRouter.handle(str);
    dispatcher.dispatch(result);
  });

  // Render on agent output - use scheduleDraw for throttled drawing (like index.js)
  for (const agent of session.getAllAgents()) {
    if (agent.pty) {
      agent.pty.onData((data) => {
        logAgentData(agent.id, data);
        onAgentOutputDuringReflow();  // Smart reflow detection

        const pane = layoutManager.findPaneByAgent(agent.id);
        if (pane) {
          // Detect full refresh sequences
          if (data.includes('\x1b[2J') || data.includes('\x1b[H\x1b[J')) {
            compositor.enterOutputReflow(pane.id);
            compositor.recordClear(pane.id);
          }
          compositor.checkOutputReflow(pane.id, agent);
        }

        compositor.scheduleDraw();
      });
      agent.pty.onExit(({ exitCode }) => handleAgentExit(agent, exitCode));
    }
  }

  // Initial render (immediate)
  compositor.draw();

  // Periodic refresh for cursor blink / idle updates
  // Skip when overlay is active to prevent flicker
  setInterval(() => {
    if (!overlayManager.hasActiveOverlay()) {
      compositor.scheduleDraw();
    }
  }, 100);

  // Periodic autosave so a crash/reboot loses at most AUTOSAVE_MS of state.
  // unref() so the timer never keeps the process alive on its own.
  const autosaveTimer = setInterval(autosaveSession, AUTOSAVE_MS);
  if (typeof autosaveTimer.unref === 'function') autosaveTimer.unref();
  // A redaction (scripts/ops/fipa-redact.js) must reach disk now, not on the next tick.
  mcpServer?.on?.('fipa:redacted', () => { autosaveSession(); });

  // Register shutdown callbacks for SIGINT/SIGTERM
  terminal.onShutdown(() => {
    // Final synchronous save BEFORE tearing down fipaHub/session — otherwise the
    // conversation state is gone before we can snapshot it.
    persistSessionSync();
    if (autosaveTimer) clearInterval(autosaveTimer);
    if (metricsTimer) clearInterval(metricsTimer);
    if (mcpServer) mcpServer.stop();
    if (ipcHub) ipcHub.stop();
    if (fipaHub) fipaHub.shutdown();
    session.destroy();
  });

  // Handle agent exit for initial agents (onData already set up above)
  for (const agent of session.getAllAgents()) {
    if (agent.pty) {
      agent.pty.onExit(({ exitCode }) => handleAgentExit(agent, exitCode));
    }
  }

})();
