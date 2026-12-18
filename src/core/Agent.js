// src/core/Agent.js - Agent class with PTY and terminal

const fs = require('fs');
const os = require('os');
const path = require('path');
const pty = require('node-pty');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');
const { readClaudeLiveSession } = require('../utils/agentSessions');

const UUID_RE = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
// Patterns agents print when they display their own resume command — most reliable
// source of session ID, beats filesystem mtime guessing.
// NOTE: deliberately NO `codex` entry. Codex never prints a per-session resume id
// ("run codex resume, then select" — an interactive picker), so a scrape cannot tell
// WHICH session is this agent's. A loose /\bresume.*UUID/ latched onto whatever UUID
// was nearby, which in a multi-pane fleet was ANOTHER pane's session id — every codex
// agent then saved the same id and restored onto someone else's conversation.
// Codex is resolved authoritatively from /proc instead: see resolveCodexSessionId().
const SESSION_ID_PATTERNS = {
  claude: new RegExp(`--resume[^0-9a-f]*${UUID_RE}`, 'i'),
  gemini: new RegExp(`-r[^0-9a-f]*${UUID_RE}`, 'i')
};
// codex writes its transcript to ~/.codex/sessions/**/rollout-<ISO-ts>-<uuid>.jsonl
const ROLLOUT_RE = new RegExp(`rollout-(\\d{4}-\\d{2}-\\d{2}T[\\d-]+)-${UUID_RE}\\.jsonl$`, 'i');
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;

// A codex rollout's first line is a `session_meta` record carrying
// payload.thread_source: "user" (a resumable session) or "guardian_review"
// (a review thread — `codex resume` refuses it: "Cannot resume a Guardian
// review thread. Resume its parent session instead."). thread_source sits in
// the first few hundred bytes, before the large base_instructions blob, so a
// 4 KiB head read is enough. Returns the source string, or null on any error
// (unreadable file, truncated head, no match) — caller treats null as "unknown,
// keep as candidate" so a read glitch never discards a real session.
// session_meta also carries the cwd the thread was started in; a fork keeps
// its parent's. { source, cwd }, each null when unknown.
const rolloutMeta = (p) => {
  try {
    const fd = fs.openSync(p, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, 4096, 0);
      const head = buf.toString('utf-8', 0, n);
      const src = head.match(/"thread_source"\s*:\s*"([^"]+)"/);
      const cwd = head.match(/"cwd"\s*:\s*"([^"]*)"/);
      return { source: src ? src[1] : null, cwd: cwd ? cwd[1] : null };
    } finally { fs.closeSync(fd); }
  } catch { return { source: null, cwd: null }; }
};
const rolloutThreadSource = (p) => rolloutMeta(p).source;

// Rollout paths held open by codex processes outside <own> (a Set of pids).
// A thread another instance is writing is not ours, whatever our fds say.
const foreignCodexRollouts = (own) => {
  const held = new Set();
  let procs;
  try { procs = fs.readdirSync('/proc'); } catch { return held; }
  for (const p of procs) {
    if (!/^\d+$/.test(p) || own.has(Number(p))) continue;
    let comm = '';
    try { comm = fs.readFileSync(`/proc/${p}/comm`, 'utf-8'); } catch { continue; }
    if (!comm.includes('codex')) continue;
    let fds;
    try { fds = fs.readdirSync(`/proc/${p}/fd`); } catch { continue; }
    for (const fd of fds) {
      try {
        const t = fs.readlinkSync(`/proc/${p}/fd/${fd}`);
        if (ROLLOUT_RE.test(t)) held.add(t);
      } catch {}
    }
  }
  return held;
};

class Agent {
  constructor(config) {
    this.id = config.id;
    this.name = config.name;
    this.type = config.type;
    this.command = config.command;
    this.args = config.args || [];
    this.env = config.env || {};
    this.autostart = config.autostart ?? false;
    this.agentSessionId = config.agentSessionId || null;  // Agent's own session ID (for resume)
    // Where agentSessionId came from (ADR 0003): 'minted' (we passed --session-id),
    // 'scraped' (the CLI printed it), 'fd' (the process holds the transcript open),
    // 'registry' (claude's ~/.claude/sessions/<pid>.json names it),
    // 'resumed' (we passed --resume with a trusted id), 'guessed' (newest
    // transcript by mtime). Only a non-guessed id may carry an alias.
    this.sessionIdSource = this.agentSessionId ? (config.sessionIdSource || null) : null;

    this.pty = null;
    this.terminal = null;
    this.serializeAddon = null;
    this.status = 'stopped'; // 'stopped' | 'running' | 'error'
    this.socketPath = null;  // IPC socket path
    this.exitCode = null;
    this.spawnedAt = null;   // Timestamp when spawned (for session discovery)
    this.sessionIdCaptured = false; // True once PTY-scraped (trumps mtime)
    this._sessionIdScanBuffer = ''; // Rolling buffer for resume-line scrape

    // Line cache: invalidated on terminal writes
    this._lineCache = new Map();  // lineIndex -> { str, gen }
    this._cacheGen = 0;           // Increments on each terminal write

    // Codex always needs the fake cursor (its cursor doesn't survive PTY).
    // Other PTY agents get the real host cursor parked on their cursor cell
    // when their app shows it (DECTCEM on) — see isCursorVisible() and
    // Compositor.hardwareCursorSeq().
    this.needsFakeCursor = config.needsFakeCursor ?? (this.type === 'codex');
  }

  spawn(cols = 80, rows = 24) {
    if (this.pty) this.kill();

    this.spawnedAt = Date.now();
    // A minted/resumed id set just before spawn stays trusted; resetting it
    // sent restored panes back to mtime guessing (bug-45).
    this.sessionIdCaptured = !!this.agentSessionId && !!this.sessionIdSource && this.sessionIdSource !== 'guessed';
    this._liveSessionId = null;
    this._sessionIdScanBuffer = '';

    // Use pane height as virtual terminal size (agents adapt output to fit)
    // BUKOWSKI_ROWS env var can override for testing
    const virtualRows = parseInt(process.env.BUKOWSKI_ROWS) || rows;

    this.terminal = new Terminal({
      cols,
      rows: virtualRows,
      scrollback: parseInt(process.env.BUKOWSKI_SCROLLBACK) || 50000,
      allowProposedApi: true
    });
    this.serializeAddon = new SerializeAddon();
    this.terminal.loadAddon(this.serializeAddon);

    this.pty = pty.spawn(this.command, this.args, {
      name: 'xterm-256color',
      cols,
      rows: virtualRows,
      cwd: process.cwd(),
      env: {
        ...process.env,
        // UTF-8 locale fallback (before this.env so a caller can override).
        // Without a UTF-8 locale the child terminal app (Claude Code) computes
        // wide-char (emoji) widths wrong; the mismatch vs the compositor/host
        // desyncs the cursor enough to wedge or DROP limited clients (ConnectBot
        // on Android). This is why an `export LANG=C.UTF-8` was needed by hand.
        ...(/utf-?8/i.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '')
          ? {} : { LANG: 'C.UTF-8', LC_CTYPE: 'C.UTF-8' }),
        ...this.env,
        FORCE_COLOR: '1',
        BUKOWSKI_AGENT_ID: this.id,    // For MCP bridge to use session agent ID
        BUKOWSKI_AGENT_TYPE: this.type, // For MCP bridge to know agent type
        BUKOWSKI_MCP_SOCKET: process.env.BUKOWSKI_MCP_SOCKET // Inherit parent's socket path
      }
    });

    this.pty.onData(data => {
      this.terminal.write(data);
      this._cacheGen++;  // Invalidate line cache
      this._scanForSessionId(data);
    });

    // Forward terminal-generated query replies (DSR/CPR for Codex's \x1b[6n,
    // DA, DECRQM \x1b[?...$p probes like Claude Code's 2026 check) back to the
    // child. xterm emits them via onData; without this they were dropped and
    // apps waiting on a reply timed out. Replaces the old manual \x1b[6n
    // handler — xterm answers that one itself with the same CPR.
    this.terminal.onData(data => {
      if (this.pty && this.status === 'running') this.pty.write(data);
    });
    this.pty.onExit(({ exitCode }) => {
      this.exitCode = exitCode;
      this.status = exitCode === 0 ? 'stopped' : 'error';
    });

    this.status = 'running';
  }

  kill() {
    if (this.pty) {
      this.pty.kill();
      this.pty = null;
    }
    this.status = 'stopped';
  }

  // Scrape the agent's own resume-command output (e.g. "claude --resume <uuid>"
  // printed on /quit) for the session ID. Authoritative — beats mtime guessing.
  // Keeps scanning so /resume-into-a-different-session inside the agent is picked up.
  _scanForSessionId(data) {
    const pattern = SESSION_ID_PATTERNS[this.type];
    if (!pattern) return;
    const clean = data.replace(ANSI_RE, '');
    if (!clean) return;
    this._sessionIdScanBuffer = (this._sessionIdScanBuffer + clean).slice(-2000);
    const match = this._sessionIdScanBuffer.match(pattern);
    if (match && match[1] !== this.agentSessionId) {
      // Any `--resume <uuid>` on screen matches — a command the agent showed,
      // a sibling's cmdline. When the process could be asked who it is, only
      // its own id counts (bug-45: the hub pane adopted blcad CORE's session).
      const live = this.resolveLiveSessionId() || this._liveSessionId;
      if (live && live !== match[1]) { this._sessionIdScanBuffer = ''; return; }
      this.setSessionId(match[1], 'scraped');
    }
  }

  // Authoritative per-agent session id for codex. The live codex process keeps its
  // own rollout jsonl open, so the kernel already knows which session is whose —
  // read it out of /proc/<pid>/fd rather than guessing from output or mtime.
  // Walks the pty's descendants because the rollout handle lives on the native
  // codex binary, not the node wrapper that the pty spawns.
  // Linux-only; returns null anywhere else (caller keeps whatever it had).
  // The pty's process and its descendants (Linux /proc), root first.
  _descendantPids() {
    const rootPid = this.pty && this.pty.pid;
    if (!rootPid) return [];
    const pids = [];
    const seen = new Set();
    const walk = (pid, depth) => {
      if (depth > 6 || seen.has(pid)) return;
      seen.add(pid);
      pids.push(pid);
      let kids = '';
      try {
        for (const tid of fs.readdirSync(`/proc/${pid}/task`)) {
          kids += ' ' + fs.readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf-8');
        }
      } catch { return; }
      for (const k of kids.split(/\s+/).filter(Boolean)) walk(Number(k), depth + 1);
    };
    walk(rootPid, 0);
    return pids;
  }

  resolveCodexSessionId() {
    if (this.type !== 'codex') return null;
    const pids = this._descendantPids();
    if (pids.length === 0) return null;

    // One process can hold several rollout handles (stale ones from earlier
    // sessions, plus any guardian_review thread it spawned). The live session is
    // the newest by the timestamp in the filename — BUT a guardian_review thread
    // produces a rollout NEWER than its own parent, and `codex resume <review>`
    // is refused ("Cannot resume a Guardian review thread. Resume its parent
    // session instead."). Picking the newest blindly therefore saves an
    // unresumable id and the agent dies on the next restore. Only user threads
    // (session_meta.thread_source === "user") are resumable, so skip any rollout
    // we can positively identify as non-user and keep the newest user one.
    //
    // A held rollout is not proof of ownership either (blcad ASSEM, 2026-12-18:
    // the pane forked azra-agent's thread and saved the fork). Also skip a
    // rollout started in another cwd (forks keep their parent's) or held by a
    // codex outside this pane. Newest still wins among the rest: /new and
    // /resume inside codex leave the old handle open.
    let cwd = null;
    try { cwd = fs.readlinkSync(`/proc/${pids[0]}/cwd`); } catch { cwd = process.cwd(); }
    let foreign = null;
    const cands = new Map();
    for (const pid of pids) {
      let fds;
      try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      for (const fd of fds) {
        let target;
        try { target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
        const m = target.match(ROLLOUT_RE);
        if (!m || cands.has(m[2])) continue;
        const meta = rolloutMeta(target);
        if (meta.source && meta.source !== 'user') continue;   // guardian_review etc — not resumable
        if (meta.cwd && cwd && meta.cwd !== cwd) continue;
        if (!foreign) foreign = foreignCodexRollouts(new Set(pids));
        if (foreign.has(target)) continue;
        cands.set(m[2], m[1]);
      }
    }
    let best = null;
    for (const [uuid, ts] of cands) if (!best || ts > best.ts) best = { ts, uuid };
    return best ? best.uuid : null;
  }

  // Claude's own registry (~/.claude/sessions/<pid>.json) names the session
  // the live process runs, current across /resume (bug-45).
  resolveClaudeSessionId() {
    if (this.type !== 'claude') return null;
    for (const pid of this._descendantPids()) {
      const sid = readClaudeLiveSession(pid);
      if (sid) return sid;
    }
    return null;
  }

  /** The session the live process provably runs, or null if it cannot be asked. */
  resolveLiveSessionId() {
    const sid = this.type === 'codex' ? this.resolveCodexSessionId() : this.resolveClaudeSessionId();
    if (sid) this._liveSessionId = sid;
    return sid;
  }

  resize(cols, rows) {
    // Use pane height as virtual terminal size
    const virtualRows = parseInt(process.env.BUKOWSKI_ROWS) || rows;
    if (this.pty && this.status === 'running') {
      try {
        this.pty.resize(cols, virtualRows);
      } catch {
        // PTY fd may have closed between our check and resize (process exited mid-call)
      }
    }
    if (this.terminal) this.terminal.resize(cols, virtualRows);
  }

  write(data) {
    if (this.pty) this.pty.write(data);
  }

  getBuffer() {
    return this.terminal?.buffer?.active || null;
  }

  getContentHeight() {
    const buffer = this.getBuffer();
    if (!buffer) return 0;
    // Use buffer.length to include content below cursor (e.g., Codex status line)
    // buffer.length = baseY + number of visible rows with content
    return buffer.length;
  }

  getCursorPosition() {
    const buffer = this.getBuffer();
    if (!buffer) return null;
    return {
      line: buffer.baseY + buffer.cursorY,
      col: buffer.cursorX
    };
  }

  /**
   * DECTCEM (DEC private mode 25) state of the agent's virtual terminal.
   *
   * Claude Code >= 2.1.170 (statsig gate `tengu_native_cursor`) stopped
   * painting its input cursor as an inverse-video cell and instead parks the
   * *hardware* cursor on the input cell (CUP + ESC[?25h each frame). In a
   * headless xterm there is no hardware cursor to see, so the compositor
   * re-parks the host terminal's cursor on this cell at frame end
   * (hardwareCursorSeq) — but only while the app actually shows it (older
   * Claude Code keeps DECTCEM off for the whole session; showing it
   * unconditionally would add a phantom cursor there).
   *
   * xterm.js has no public API for this mode; read it from the core service.
   */
  isCursorVisible() {
    // Public wrapper holds the core at _core; CoreTerminal exposes the
    // service as `coreService` (no underscore — `_coreService` is the
    // InputHandler's injected copy, not reachable from here).
    const core = this.terminal?._core ?? this.terminal;
    const coreService = core?.coreService ?? core?._coreService;
    return coreService ? !coreService.isCursorHidden : false;
  }

  getLine(index) {
    const buffer = this.getBuffer();
    if (!buffer || index < 0 || index >= buffer.length) return '';

    // Check cache first
    const cached = this._lineCache.get(index);
    if (cached && cached.gen === this._cacheGen) {
      return cached.str;
    }

    const line = buffer.getLine(index);
    if (!line) return '';

    // OPTIMIZED: Single pass, collect cells then build string
    const lineLen = line.length;
    const cells = [];
    let lastContentIdx = -1;

    // Single pass: collect cell data and track last content position
    for (let i = 0; i < lineLen; i++) {
      const cell = line.getCell(i);
      if (!cell) break;

      const char = cell.getChars();
      const fgMode = cell.getFgColorMode();
      const bgMode = cell.getBgColorMode();

      // Check if cell has content or styling (combine checks for speed)
      const hasContent = char || fgMode !== 0 || bgMode !== 0 ||
        cell.isBold() || cell.isDim() || cell.isItalic() ||
        cell.isUnderline() || cell.isInverse() || cell.isStrikethrough();

      if (hasContent) lastContentIdx = i;

      cells.push({
        char: char || ' ',
        fgMode,
        bgMode,
        fg: fgMode ? cell.getFgColor() : 0,
        bg: bgMode ? cell.getBgColor() : 0,
        bold: cell.isBold(),
        dim: cell.isDim(),
        italic: cell.isItalic(),
        underline: cell.isUnderline(),
        inverse: cell.isInverse(),
        strikethrough: cell.isStrikethrough()
      });
    }

    if (lastContentIdx < 0) {
      this._lineCache.set(index, { str: '', gen: this._cacheGen });
      return '';
    }

    // Build result with array.join (faster than += for many concatenations)
    const parts = [];
    let lastSgr = '';

    for (let i = 0; i <= lastContentIdx; i++) {
      const c = cells[i];
      const sgr = [];

      if (c.bold) sgr.push(1);
      if (c.dim) sgr.push(2);
      if (c.italic) sgr.push(3);
      if (c.underline) sgr.push(4);
      if (c.inverse) sgr.push(7);
      if (c.strikethrough) sgr.push(9);

      // Foreground color
      if (c.fgMode === 0x1000000) {
        sgr.push(c.fg < 8 ? 30 + c.fg : 82 + c.fg);
      } else if (c.fgMode === 0x2000000) {
        sgr.push(38, 5, c.fg);
      } else if (c.fgMode === 0x3000000) {
        sgr.push(38, 2, (c.fg >> 16) & 0xFF, (c.fg >> 8) & 0xFF, c.fg & 0xFF);
      }

      // Background color
      if (c.bgMode === 0x1000000) {
        sgr.push(c.bg < 8 ? 40 + c.bg : 92 + c.bg);
      } else if (c.bgMode === 0x2000000) {
        sgr.push(48, 5, c.bg);
      } else if (c.bgMode === 0x3000000) {
        sgr.push(48, 2, (c.bg >> 16) & 0xFF, (c.bg >> 8) & 0xFF, c.bg & 0xFF);
      }

      const sgrStr = sgr.length ? sgr.join(';') : '';
      if (sgrStr !== lastSgr) {
        parts.push(sgrStr ? `\x1b[0;${sgrStr}m` : (lastSgr ? '\x1b[0m' : ''));
        lastSgr = sgrStr;
      }

      parts.push(c.char);
    }

    if (lastSgr) parts.push('\x1b[0m');

    const result = parts.join('');
    this._lineCache.set(index, { str: result, gen: this._cacheGen });
    return result;
  }

  getLineText(index) {
    const buffer = this.getBuffer();
    if (!buffer || index < 0 || index >= buffer.length) return '';
    const line = buffer.getLine(index);
    if (!line) return '';

    // Preserve cell layout: empty/NUL cells become ' ', wide-char placeholder
    // cells (width 0) are dropped so the wide grapheme stays one JS char. This
    // keeps cellColFromCharIdx aligned with on-screen columns even when the
    // pane was painted via cursor positioning (gaps left as NUL, not spaces).
    const chars = [];
    for (let i = 0; i < line.length; i++) {
      const cell = line.getCell(i);
      if (!cell) break;
      if (cell.getWidth() === 0) continue;
      const char = cell.getChars();
      chars.push(char || ' ');
    }
    return chars.join('').trimEnd();
  }

  getVisibleLines(startRow, count) {
    const lines = [];
    for (let i = 0; i < count; i++) {
      lines.push(this.getLine(startRow + i));
    }
    return lines;
  }

  toJSON() {
    // Strip resume args from saved config - we add them dynamically from agentSessionId
    let cleanArgs = [...this.args];

    // Claude: --resume <id> or -r <id>
    const resumeIdx = cleanArgs.findIndex(a => a === '--resume' || a === '-r');
    if (resumeIdx !== -1 && resumeIdx < cleanArgs.length - 1) {
      cleanArgs.splice(resumeIdx, 2);
    }

    // Codex: resume <id> as first arg
    if (cleanArgs[0] === 'resume' && cleanArgs.length > 1) {
      cleanArgs.splice(0, 2);
    }

    return {
      id: this.id,
      name: this.name,
      type: this.type,
      command: this.command,
      args: cleanArgs,
      env: this.env,
      autostart: this.autostart,
      agentSessionId: this.agentSessionId,
      sessionIdSource: this.sessionIdSource
    };
  }

  /**
   * Assign the session id together with its provenance. Anything but
   * 'guessed' is authoritative: capture must not re-derive it from mtimes.
   */
  setSessionId(id, source) {
    // Every change, with who said so: ASSEM's id was swapped with no trace
    // of when or by which path (2026-12-18).
    if ((id || null) !== this.agentSessionId) {
      const log = process.env.BUKOWSKI_SESSION_ID_LOG || path.join(os.homedir(), '.bukowski', 'session-ids.log');
      const line = `${new Date().toISOString()} pid=${process.pid} agent=${this.id} type=${this.type}` +
        ` ${this.agentSessionId || '-'}(${this.sessionIdSource || '-'}) -> ${id || '-'}(${source || '-'})` +
        ` pty=${(this.pty && this.pty.pid) || '-'} cwd=${process.cwd()}\n`;
      try { fs.appendFileSync(log, line); } catch {}
    }
    this.agentSessionId = id || null;
    this.sessionIdSource = id ? source : null;
    this.sessionIdCaptured = !!id && source !== 'guessed';
  }

  /** The session id if it is trusted as identity, else null (ADR 0003). */
  get identitySessionId() {
    return this.agentSessionId && this.sessionIdSource && this.sessionIdSource !== 'guessed'
      ? this.agentSessionId : null;
  }

  static fromJSON(data) {
    return new Agent(data);
  }
}

module.exports = { Agent };
