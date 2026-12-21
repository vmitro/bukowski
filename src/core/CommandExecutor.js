// src/core/CommandExecutor.js - Vim-style command execution (:w, :q, :sp, etc.)

const { Session } = require('./Session');
const { completeCommand } = require('./commandCompletion');

/**
 * CommandExecutor - Handles vim-style colon commands
 *
 * Commands: :q, :w, :wq, :sp, :vs, :e, :set, :sessions, :restore, :name
 */
class CommandExecutor {
  constructor(options) {
    this.layoutManager = options.layoutManager;
    this.terminal = options.terminal;
    this.session = options.session;
    this.ipcHub = options.ipcHub;
    this.fipaHub = options.fipaHub;
    this.dispatcher = options.dispatcher;
    this.dashboardStore = options.dashboardStore;
    this.AGENT_TYPES = options.AGENT_TYPES;
    this.resolveAgentType = options.resolveAgentType;

    // Callbacks for operations that need access to multi.js scope
    this.onCaptureAgentSessions = options.onCaptureAgentSessions || (() => Promise.resolve());
    this.onSetOutputSilence = options.onSetOutputSilence || (() => {});
    this.onSetEchoTimeout = options.onSetEchoTimeout || (() => {});
    this.onShowStatusMessage = options.onShowStatusMessage || (() => {});
    this.onSetPrefix = options.onSetPrefix || (() => null);
    this.onListAgentNames = options.onListAgentNames || (() => []);
    this.onIsAgentReachable = options.onIsAgentReachable || null;
  }

  /** Tab candidates for the `:` line, from the live session and dashboard. */
  complete(buffer) {
    return completeCommand(buffer, {
      agentTypes: () => Object.keys(this.AGENT_TYPES || {}).filter((t) => this.AGENT_TYPES[t]?.command),
      projects: () => (this.dashboardStore ? this.dashboardStore.listProjects().projects.map((p) => p.id) : []),
      agents: () => this.onListAgentNames({ aliases: false }),
    });
  }

  /**
   * Execute a colon command
   * @param {string} cmd - Command string (without leading colon)
   */
  execute(cmd) {
    const parts = cmd.trim().split(/\s+/);
    const command = parts[0];
    const args = parts.slice(1);

    switch (command) {
      case 'q':
      case 'quit':
        this._quit(false);
        break;

      case 'q!':
      case 'quit!':
      case 'qa':
      case 'qa!':
      case 'qall':
      case 'qall!':
        this._quit(true);
        break;

      case 'e':
      case 'edit':
        this._edit(args);
        break;

      case 'sp':
      case 'split':
        this._split('horizontal', args);
        break;

      case 'vs':
      case 'vsp':
      case 'vsplit':
        this._split('vertical', args);
        break;

      case 'set':
        this._set(args);
        break;

      case 'only':
      case 'on':
        this.dispatcher.dispatch({ action: 'close_others' });
        break;

      case 'close':
      case 'clo':
        this.dispatcher.dispatch({ action: 'close_pane' });
        break;

      case 'w':
      case 'write':
      case 'save':
        this._save(args, false);
        break;

      // One session file holds every pane, so the -all forms are the same save.
      case 'wa':
      case 'wall':
        this._save(args, false);
        break;

      case 'wq':
      case 'x':
      case 'wqa':
      case 'wqall':
      case 'xa':
      case 'xall':
        this._save(args, true);
        break;

      case 'sessions':
      case 'ls':
        this._listSessions();
        break;

      case 'restore':
      case 'load':
        this._showRestoreHint(args);
        break;

      case 'name':
      case 'rename':
      case 'rename-session':
        this._renameSession(args);
        break;

      case 'rename-agent':
      case 'aname':
        this._renameAgent(args);
        break;

      case 'dashboard':
      case 'dash':
        this._dashboard(args);
        break;

      default:
        // Say so, like vim: a silently ignored :wqa looked like a save.
        if (command) this.onShowStatusMessage(`E492: Not an editor command: ${command}`);
        break;
    }
  }

  _quit(force) {
    const panes = this.layoutManager.getAllPanes();
    if (!force && panes.length > 1) {
      // Close focused pane only
      this.dispatcher.dispatch({ action: 'close_pane' });
    } else {
      // Quit application
      this.terminal.cleanup();
      if (this.ipcHub) this.ipcHub.stop();
      this.session.destroy();
      process.exit(0);
    }
  }

  _edit(args) {
    const agentType = this.resolveAgentType(this.AGENT_TYPES, args[0]);
    if (agentType) {
      const extraArgs = args.slice(1);
      this.dispatcher.dispatch({ action: 'new_tab', agentType, extraArgs });
    }
  }

  _split(direction, args) {
    const agentType = this.resolveAgentType(this.AGENT_TYPES, args[0]);
    if (agentType) {
      const extraArgs = args.slice(1);
      const action = direction === 'horizontal' ? 'split_horizontal' : 'split_vertical';
      this.dispatcher.dispatch({ action, agentType, extraArgs });
    }
  }

  _set(args) {
    if (!args.length) return;

    const assignment = args.join(' ');
    let key, value;

    if (assignment.includes('=')) {
      const parts = assignment.split('=');
      key = parts[0];
      value = parts.slice(1).join('=');
    } else {
      key = args[0];
      value = args[1];
    }

    key = (key || '').trim().toLowerCase();
    value = (value || '').trim();
    if (!key || !value) return;

    if (['output_silence', 'output_silence_ms', 'output-silence', 'output_silence_duration'].includes(key)) {
      const ms = Math.max(0, parseInt(value, 10));
      if (!Number.isNaN(ms)) {
        this.onSetOutputSilence(ms);
        process.env.BUKOWSKI_OUTPUT_SILENCE_DURATION = String(ms);
      }
    } else if (key === 'scrollback') {
      const sb = Math.max(0, parseInt(value, 10));
      if (!Number.isNaN(sb)) {
        process.env.BUKOWSKI_SCROLLBACK = String(sb);
      }
    } else if (key === 'prefix') {
      const err = this.onSetPrefix(value);
      if (err) {
        this.onShowStatusMessage(`E: ${err}`);
      } else {
        process.env.BUKOWSKI_PREFIX = value;
        this.onShowStatusMessage(/^(none|off)$/i.test(value) ? 'prefix: Ctrl+Space only' : `prefix: Ctrl+Space and ${value}`);
      }
    } else if (['echotimeout', 'echo_timeout', 'echo-timeout', 'fipa_echo_timeout'].includes(key)) {
      const ms = Math.max(0, parseInt(value, 10));
      if (!Number.isNaN(ms)) {
        this.onSetEchoTimeout(ms);
        process.env.BUKOWSKI_FIPA_ECHO_TIMEOUT_MS = String(ms);
      }
    }
  }

  // Vim/tmux philosophy: name the object in the command, never guess the target
  // from context. `rename-session` acts on the session, `rename-agent` on the
  // focused pane's agent — two explicit verbs, no magic focus-sensing.
  _renameSession(args) {
    if (!args[0]) {
      this.onShowStatusMessage('E: usage :rename-session <name>');
      return;
    }
    this.session.name = args[0];
    this.onShowStatusMessage(`session renamed → ${args[0]}`);
    this._persistName();
  }

  _renameAgent(args) {
    if (!args[0]) {
      this.onShowStatusMessage('E: usage :rename-agent <name>');
      return;
    }
    const agent = this._focusedAgent();
    if (!agent) {
      this.onShowStatusMessage('E: no focused agent');
      return;
    }
    const old = agent.name;
    agent.name = args[0];
    this.onShowStatusMessage(`agent ${old} → ${args[0]}`);
    this._persistName();
  }

  // The focused layout node is a pane; map it to its agent.
  _focusedAgent() {
    const pid = this.layoutManager.focusedPaneId;
    const pane = this.layoutManager.getAllPanes().find(p => p.id === pid);
    if (!pane || !pane.agentId) return null;
    return this.session.getAgent(pane.agentId) || null;
  }

  // Persist a name change without the agent-session-id capture pass that :w runs
  // (that pass can re-resolve a codex rollout onto a sibling's id). A plain
  // session.save writes the live layout + new name only.
  _persistName() {
    try {
      this.session.focusedPaneId = this.layoutManager.focusedPaneId;
      const conv = this.fipaHub && this.fipaHub.conversations;
      Promise.resolve(this.session.save(undefined, conv)).catch(() => {});
    } catch {
      // best-effort; periodic autosave will persist on next tick
    }
  }

  _save(args, andQuit) {
    // Set name if provided
    if (args[0]) {
      this.session.name = args[0];
    }

    // Error if session has no name (like vim's "No file name")
    if (!this.session.name) {
      this.onShowStatusMessage('E32: No session name (use :w <name>)');
      return;
    }

    // Sync focused pane ID to session before saving
    this.session.focusedPaneId = this.layoutManager.focusedPaneId;

    // If zoomed, save the unzoomed layout (so restore gets full layout)
    const wasZoomed = this.layoutManager.isZoomed();
    this.session.zoomed = wasZoomed;
    const zoomedLayout = wasZoomed ? this.session.layout : null;
    if (wasZoomed) {
      this.session.layout = this.layoutManager.savedLayout;
    }

    // Capture agent session IDs before saving
    this.onCaptureAgentSessions()
      .then(() => {
        return this.session.save(undefined, this.fipaHub.conversations);
      })
      .then(() => {
        // Restore zoomed state after save
        if (wasZoomed) {
          this.session.layout = zoomedLayout;
        }

        if (andQuit) {
          this.terminal.cleanup();
          if (this.ipcHub) this.ipcHub.stop();
          this.session.destroy();
          process.exit(0);
        }
      })
      .catch(() => {
        // Restore zoomed state on error too
        if (wasZoomed) {
          this.session.layout = zoomedLayout;
        }

        if (andQuit) {
          this.terminal.cleanup();
          if (this.ipcHub) this.ipcHub.stop();
          this.session.destroy();
          process.exit(1);
        }
      });
  }

  _listSessions() {
    Session.listSessions().then(sessions => {
      if (sessions.length === 0) return;

      let output = '\r\n--- Saved Sessions ---\r\n';
      for (const s of sessions.slice(0, 10)) {
        const date = new Date(s.updatedAt).toLocaleString();
        output += `  ${s.name} (${s.id.slice(0, 8)}) - ${s.agentCount} agents - ${date}\r\n`;
      }
      output += '----------------------\r\n';

      const focusedPane = this.layoutManager.getFocusedPane();
      const focusedAgent = focusedPane ? this.session.getAgent(focusedPane.agentId) : null;
      if (focusedAgent?.terminal) {
        focusedAgent.terminal.write(output);
      }
    });
  }

  /**
   * `:dashboard` colon command — operate the project dashboard AS THE USER
   * (Vladimir). Because it runs in the trusted host process, it passes the
   * 'user' principal, so it can transfer a curator from ANY session (including
   * the offline-curator case) without being a project participant.
   *   :dashboard [list] | show <id> | transfer <id> <agent> | close-election <id>
   */
  _dashboard(args) {
    const out = (text) => {
      const fp = this.layoutManager.getFocusedPane();
      const fa = fp ? this.session.getAgent(fp.agentId) : null;
      if (fa?.terminal) fa.terminal.write(`\r\n${text.replace(/\n/g, '\r\n')}\r\n`);
      else this.onShowStatusMessage(String(text).split('\n')[0]);
    };
    if (!this.dashboardStore) { out('dashboard not available on this instance'); return; }
    const sub = (args[0] || 'list').toLowerCase();
    try {
      if (sub === 'list' || sub === 'ls' || sub === 'status' || sub === 'st') {
        const { projects } = this.dashboardStore.listProjects();
        if (!projects.length) { out('dashboard: no projects'); return; }
        out('--- dashboard projects ---\n' + projects.map((p) => `  ${p.id}  curator=${p.curator || '?'}${p.election ? '  [election open]' : ''}  repos=[${p.repos.join(',')}]`).join('\n'));
      } else if (sub === 'transfer' || sub === 'curator') {
        const projectId = args[1];
        const to = args[2];
        if (!projectId || !to) { out('usage: :dashboard transfer <projectId> <agentId>'); return; }
        const r = this.dashboardStore.transferCurator('user', { projectId, to }, {},
          this.onIsAgentReachable ? { isKnown: this.onIsAgentReachable } : {});
        out(`dashboard: ${projectId} curator -> ${r.curator} (rev ${r.rev})`);
      } else if (sub === 'show' || sub === 'digest') {
        const projectId = args[1];
        if (!projectId) { out('usage: :dashboard show <projectId>'); return; }
        out(this.dashboardStore.digest('user', { projectId }).digest);
      } else if (sub === 'close-election' || sub === 'close_election' || sub === 'elect') {
        const projectId = args[1];
        if (!projectId) { out('usage: :dashboard close-election <projectId>'); return; }
        const r = this.dashboardStore.closeElection('user', { projectId });
        out(`dashboard: ${projectId} election closed -> curator ${r.curator} (rev ${r.rev})`);
      } else if (sub === 'delete' || sub === 'rm') {
        const projectId = args[1];
        if (!projectId) { out('usage: :dashboard delete <projectId>'); return; }
        const r = this.dashboardStore.deleteProject('user', { projectId });
        out(`dashboard: deleted project ${r.projectId}`);
      } else if (sub === 'pane' || sub === 'board' || sub === 'open' || sub === 'split') {
        // Open the always-on dashboard board as a tiled pane.
        const dir = (args[1] || '').toLowerCase().startsWith('v') ? 'split_vertical' : 'split_horizontal';
        this.dispatcher.dispatch({ action: dir, agentType: 'dashboard' });
      } else {
        out('usage: :dashboard [list | show <id> | pane [v] | transfer <id> <agent> | close-election <id> | delete <id>]');
      }
    } catch (err) {
      const m = /DASHBOARD_ERROR (\{.*\})/.exec(err.message || '');
      out('dashboard error: ' + (m ? JSON.parse(m[1]).message : err.message));
    }
  }

  _showRestoreHint(args) {
    const target = args[0] || 'latest';
    const focusedPane = this.layoutManager.getFocusedPane();
    const focusedAgent = focusedPane ? this.session.getAgent(focusedPane.agentId) : null;
    if (focusedAgent?.terminal) {
      focusedAgent.terminal.write(`\r\nTo restore session "${target}", restart with: bukowski --restore ${target}\r\n`);
    }
  }
}

module.exports = { CommandExecutor };
