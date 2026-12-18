// src/core/Session.js - Session class with serialization

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const EventEmitter = require('events');
const { procStartTime } = require('../utils/agentSessions');

// Default session directory
const DEFAULT_SESSION_DIR = path.join(os.homedir(), '.config', 'bukowski', 'sessions');

class Session extends EventEmitter {
  constructor(name) {
    super();
    this.id = crypto.randomUUID();
    this.name = name;
    this.agents = new Map();      // agentId -> Agent
    this.layout = null;           // Root LayoutNode (Container or Pane)
    this.focusedPaneId = null;    // Track focused pane for restore
    this.zoomed = false;          // Focused pane zoomed at save → re-zoom on restore
    this.ipcHub = null;           // IPCHub instance
    this.createdAt = new Date().toISOString();
    this.updatedAt = new Date().toISOString();
  }

  addAgent(agent) {
    this.agents.set(agent.id, agent);
    this.updatedAt = new Date().toISOString();
    this.emit('agent:added', agent);
  }

  removeAgent(agentId) {
    const agent = this.agents.get(agentId);
    if (agent) {
      // ChatAgents don't have kill() - check before calling
      if (typeof agent.kill === 'function') {
        agent.kill();
      }
      this.agents.delete(agentId);
      this.updatedAt = new Date().toISOString();
      this.emit('agent:removed', agent);
    }
  }

  getAgent(agentId) {
    return this.agents.get(agentId);
  }

  getAllAgents() {
    return Array.from(this.agents.values());
  }

  // Serialization
  toJSON(conversationManager = null) {
    return {
      id: this.id,
      name: this.name,
      agents: Array.from(this.agents.values()).map(a => a.toJSON()),
      layout: this.layout?.toJSON() ?? null,
      focusedPaneId: this.focusedPaneId,
      zoomed: this.zoomed,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      conversations: conversationManager?.toJSON() ?? [],
      // Which process writes this file, so ops tooling (refresh-fleet) finds an
      // instance's live save by pid rather than by guessing from agent ids.
      // procStart guards against pid reuse. Not read back on restore.
      writer: { pid: process.pid, procStart: procStartTime(process.pid) }
    };
  }

  static fromJSON(data, AgentClass, LayoutNodeClass, ChatAgentClass = null, conversationManager = null, fipaHub = null) {
    const session = new Session(data.name);
    session.id = data.id;
    session.createdAt = data.createdAt;
    session.updatedAt = data.updatedAt;
    session.focusedPaneId = data.focusedPaneId || null;
    session.zoomed = !!data.zoomed;

    // Restore conversations first (before ChatAgents that depend on them)
    if (conversationManager && data.conversations) {
      conversationManager.restoreFromJSON(data.conversations);
    }

    // Reconstruct agents
    for (const agentData of data.agents) {
      if (agentData.type === 'chat' && ChatAgentClass && conversationManager && fipaHub) {
        // Reconstruct ChatAgent
        const agent = ChatAgentClass.fromJSON(agentData, conversationManager, fipaHub);
        session.agents.set(agent.id, agent);
      } else if (agentData.type !== 'chat') {
        // Regular agent
        const agent = AgentClass.fromJSON(agentData);
        session.agents.set(agent.id, agent);
      }
      // Skip chat agents if no ChatAgentClass provided
    }

    // Reconstruct layout
    if (data.layout) {
      session.layout = LayoutNodeClass.fromJSON(data.layout);
    }

    return session;
  }

  // Both saves write a sibling temp file and rename it over the save. Writing
  // in place truncated first, so a full disk left a 0-byte save and the next
  // --restore found nothing and cold-started (bug-40: blcad, 2026-12-15).
  async save(dir = DEFAULT_SESSION_DIR, conversationManager = null) {
    await fs.promises.mkdir(dir, { recursive: true });
    const filepath = path.join(dir, `${this.id}.json`);
    const tmp = `${filepath}.${process.pid}.tmp`;
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(this.toJSON(conversationManager), null, 2));
      await fs.promises.rename(tmp, filepath);
    } catch (err) {
      await fs.promises.unlink(tmp).catch(() => {});
      throw err;
    }
    return filepath;
  }

  // Synchronous twin of save(). The SIGINT/SIGTERM handlers run their callbacks
  // and then process.exit() in the same tick (TerminalManager), so a crash-exit
  // save MUST complete synchronously — an awaited promise never resolves before
  // the process is gone. This is the last-write net on a clean shutdown; the
  // periodic autosave in multi.js bounds loss on an uncaught-exception crash,
  // which skips these callbacks entirely.
  saveSync(dir = DEFAULT_SESSION_DIR, conversationManager = null) {
    fs.mkdirSync(dir, { recursive: true });
    const filepath = path.join(dir, `${this.id}.json`);
    const tmp = `${filepath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.toJSON(conversationManager), null, 2));
      fs.renameSync(tmp, filepath);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
    return filepath;
  }

  static async load(filepath, AgentClass, LayoutNodeClass, ChatAgentClass = null, conversationManager = null, fipaHub = null) {
    const data = JSON.parse(await fs.promises.readFile(filepath, 'utf-8'));
    return Session.fromJSON(data, AgentClass, LayoutNodeClass, ChatAgentClass, conversationManager, fipaHub);
  }

  /**
   * Load session by ID or name
   */
  static async loadByIdOrName(idOrName, AgentClass, LayoutNodeClass, dir = DEFAULT_SESSION_DIR, ChatAgentClass = null, conversationManager = null, fipaHub = null) {
    const sessions = await Session.listSessions(dir);

    // Try exact ID match first
    let match = sessions.find(s => s.id === idOrName);

    // Try name match
    if (!match) {
      match = sessions.find(s => s.name.toLowerCase() === idOrName.toLowerCase());
    }

    // Try partial ID match
    if (!match) {
      match = sessions.find(s => s.id.startsWith(idOrName));
    }

    if (match) {
      return Session.load(match.filepath, AgentClass, LayoutNodeClass, ChatAgentClass, conversationManager, fipaHub);
    }

    return null;
  }

  /**
   * Get the most recent session
   */
  static async loadLatest(AgentClass, LayoutNodeClass, dir = DEFAULT_SESSION_DIR, ChatAgentClass = null, conversationManager = null, fipaHub = null) {
    const sessions = await Session.listSessions(dir);
    if (sessions.length === 0) return null;
    return Session.load(sessions[0].filepath, AgentClass, LayoutNodeClass, ChatAgentClass, conversationManager, fipaHub);
  }

  static async listSessions(dir = DEFAULT_SESSION_DIR) {
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      const files = await fs.promises.readdir(dir);
      const sessions = [];
      for (const file of files) {
        if (file.endsWith('.json')) {
          const filepath = path.join(dir, file);
          try {
            const data = JSON.parse(await fs.promises.readFile(filepath, 'utf-8'));
            sessions.push({
              id: data.id,
              name: data.name,
              agentCount: data.agents.length,
              updatedAt: data.updatedAt,
              filepath
            });
          } catch {
            // Skip invalid session files
          }
        }
      }
      return sessions.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    } catch {
      return [];
    }
  }

  static getSessionDir() {
    return DEFAULT_SESSION_DIR;
  }

  destroy() {
    for (const agent of this.agents.values()) {
      // ChatAgents don't have kill() - check before calling
      if (typeof agent.kill === 'function') {
        agent.kill();
      }
    }
    this.agents.clear();
    if (this.ipcHub) {
      this.ipcHub.stop();
    }
  }
}

module.exports = { Session };
