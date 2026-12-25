// src/core/Compositor.js - Multi-viewport rendering compositor
// Renders like index.js: direct line output with preserved ANSI codes

const { walkAnsi, stripAnsi } = require('./ansiUtils');
const { lineCellCount } = require('../utils/cellCoord');

class Compositor {
  constructor(session, layoutManager, tabBar, chatPane, conversationList, overlayManager = null) {
    this.session = session;
    this.layoutManager = layoutManager;
    this.tabBar = tabBar;
    this.chatPane = chatPane;
    this.conversationList = conversationList;
    this.overlayManager = overlayManager;  // For modal overlays (ACL input, agent picker)
    this.cols = 80;
    this.rows = 24;
    this.scrollOffsets = new Map(); // paneId -> scrollY
    this.followTail = new Map();    // paneId -> boolean (whether to auto-scroll)
    this.scrollAnchors = new Map(); // deprecated (kept for cleanup)
    this.scrollLocks = new Map();   // paneId -> boolean (freeze viewport like tmux copy mode)
    this.lockedHeights = new Map(); // deprecated (kept for cleanup)
    this.drawScheduled = false;     // Throttle like index.js scheduleDraw()
    this.searchState = null; // Will be set from multi.js
    this.visualState = null; // Will be set from multi.js - {mode, visualAnchor, visualCursor}
    this.cursorBlinkVisible = true;
    this.cursorBlinkInterval = null;
    this.statusMessage = null; // Temporary status message (errors, info)
    this.statusMessageTimer = null;
    // Mirrors TerminalManager's mouse capture so the status bar can say when
    // the terminal's own selection is live (C-Space m). Set from multi.js.
    this.mouseCaptured = true;

    // Resize state machine - single source of truth for resize handling
    // Phases: 'idle' | 'cached' | 'reflowing'
    //   idle     - normal operation, live rendering from xterm.js
    //   cached   - using cached frames during resize debounce (prevents ugly-wrap)
    //   reflowing - waiting for agent output to stabilize after SIGWINCH
    this.resizePhase = 'idle';

    // Resize data (only valid when resizePhase !== 'idle')
    this.resizeCache = new Map();  // paneId -> { scrollY, atBottom }
    this.frameCache = new Map();   // paneId -> { lines: string[], width: number }
    this.paneFrameCache = new Map(); // paneId -> { lines: string[] }

    // Per-pane output reflow state machine - gates rendering during large output bursts
    // Prevents "infinite scroll" when xterm.js buffer is trimming old lines rapidly
    // Per-pane so one churning agent doesn't freeze others
    this.paneReflowPhases = new Map();   // paneId -> 'idle' | 'reflowing'
    this.reflowTimers = new Map();       // paneId -> silence timer (100-150ms adaptive)
    this.reflowMaxTimers = new Map();    // paneId -> max timeout (400-800ms adaptive)
    this.lastContentHeights = new Map();   // paneId -> lastHeight (for delta detection)
    this.stableContentHeights = new Map(); // paneId -> stable height (for status bar)
    this.clearEvents = new Map();         // paneId -> [timestamps] for CPS
    this.cpsWindowMs = parseInt(process.env.BUKOWSKI_CPS_WINDOW_MS, 10) || 5000;
    this.drawTimestamps = [];              // sliding window for FPS
    this.bufferBaseYs = new Map();        // paneId -> last buffer.baseY (for trim detection)
    this.scrollbackStrategies = new Map(); // paneId -> strategy ('compensate-trim' | 'none')
    this.enableTrimCompensation = process.argv.includes('--debug-enable-compensations');

    // Idle keepalive. Frame dedup + fps-gating make bukowski byte-SILENT when
    // nothing changes (e.g. during Claude's think phase). On a mobile/NAT'd or
    // DERP-relayed path that silence lets the idle TCP flow expire, and the
    // death only surfaces on the NEXT write — the first answer frame — dropping
    // the session. Trickle a zero-effect DECSC+DECRC (save+restore cursor, no
    // visual change) after ~20s of silence to keep the socket warm without
    // re-sending frames. Disable with BUKOWSKI_NO_KEEPALIVE=1.
    this._lastWriteAt = Date.now();
    if (process.env.BUKOWSKI_NO_KEEPALIVE !== '1') {
      this._keepaliveTimer = setInterval(() => {
        if (Date.now() - this._lastWriteAt >= 20000) {
          try { process.stdout.write('\x1b7\x1b8'); this._lastWriteAt = Date.now(); } catch { /* ignore */ }
        }
      }, 20000);
      if (this._keepaliveTimer.unref) this._keepaliveTimer.unref();
    }
  }

  startCursorBlink() {
    if (this.cursorBlinkInterval) return;
    this.cursorBlinkInterval = setInterval(() => {
      this.cursorBlinkVisible = !this.cursorBlinkVisible;
      this.scheduleDraw();
    }, 530);
  }

  stopCursorBlink() {
    if (this.cursorBlinkInterval) {
      clearInterval(this.cursorBlinkInterval);
      this.cursorBlinkInterval = null;
    }
  }

  resetCursorBlink() {
    // Keep cursor visible and restart timer (for keystroke feedback)
    this.stopCursorBlink();
    this.cursorBlinkVisible = true;
    this.startCursorBlink();
  }

  recordClear(paneId) {
    const now = Date.now();
    const cutoff = now - this.cpsWindowMs;
    const events = this.clearEvents.get(paneId) || [];
    events.push(now);
    while (events.length && events[0] < cutoff) {
      events.shift();
    }
    this.clearEvents.set(paneId, events);

    // Enter reflow immediately on ANY clear (hybrid CLS+1 strategy)
    // This prevents initial rewinds; longer silence/max timers ensure complete repopulation
    if (this.paneReflowPhases.get(paneId) !== 'reflowing') {
      this.enterOutputReflow(paneId);
    }
  }

  getFps() {
    const now = Date.now();
    const cutoff = now - this.cpsWindowMs;
    while (this.drawTimestamps.length && this.drawTimestamps[0] < cutoff) {
      this.drawTimestamps.shift();
    }
    if (this.drawTimestamps.length === 0) return 0;
    return this.drawTimestamps.length / (this.cpsWindowMs / 1000);
  }

  getClearCps(paneId) {
    const now = Date.now();
    const cutoff = now - this.cpsWindowMs;
    const events = this.clearEvents.get(paneId);
    if (!events || events.length === 0) return 0;
    while (events.length && events[0] < cutoff) {
      events.shift();
    }
    if (events.length === 0) return 0;
    return events.length / (this.cpsWindowMs / 1000);
  }

  /**
   * Schedule a throttled draw (exactly like index.js pattern)
   * Default 16ms (~60 FPS) - smooth rendering with optimized line caching
   */
  scheduleDraw() {
    if (!this.drawScheduled) {
      this.drawScheduled = true;
      const frameInterval = parseInt(process.env.BUKOWSKI_FRAME_INTERVAL) || 16;
      setTimeout(() => {
        this.drawScheduled = false;
        // Seed scrollback strategy once per pane (checkOutputReflow called in PTY handler)
        for (const pane of this.layoutManager.getAllPanes()) {
          const agent = this.session.getAgent(pane.agentId);
          if (agent && !this.scrollbackStrategies.has(pane.id)) {
            if (this.enableTrimCompensation && agent.type === 'codex') {
              this.scrollbackStrategies.set(pane.id, 'compensate-trim');
            } else {
              this.scrollbackStrategies.set(pane.id, 'none');
            }
          }
        }
        // Skip auto-scroll during resize phase
        // For reflow, check per-pane in the scroll functions
        if (this.resizePhase === 'idle') {
          const focusedPaneId = this.layoutManager.focusedPaneId;
          // If followTail is true but a stale lock remains, clear it.
          if (this.followTail.get(focusedPaneId) !== false
            && this.scrollLocks.get(focusedPaneId) === true) {
            this.forceFollowTail(focusedPaneId);
          }
          // Only auto-scroll focused pane if it's not reflowing
          if (this.paneReflowPhases.get(focusedPaneId) !== 'reflowing'
            && this.scrollLocks.get(focusedPaneId) !== true) {
            if (this.followTail.get(focusedPaneId) !== false) {
              this.scrollFocusedToBottom();
            }
          }
          // Also update other panes that are following tail (per-pane reflow check inside)
          this.updateFollowTailScrolls();
        }
        this.draw();
      }, frameInterval);
    }
  }

  /**
   * Force a pane to follow tail (used by ChatAgent when typing)
   * Resets scroll lock and follow tail state so auto-scroll resumes
   */
  forceFollowTail(paneId) {
    this.followTail.set(paneId, true);
    this.scrollLocks.set(paneId, false);
  }

  /**
   * Show a temporary status message (auto-clears after timeout)
   * @param {string} message - Message to display
   * @param {number} timeout - Time in ms before auto-clear (default 3000)
   */
  showStatusMessage(message, timeout = 3000) {
    if (this.statusMessageTimer) {
      clearTimeout(this.statusMessageTimer);
    }
    this.statusMessage = message;
    this.scheduleDraw();
    this.statusMessageTimer = setTimeout(() => {
      this.statusMessage = null;
      this.statusMessageTimer = null;
      this.scheduleDraw();
    }, timeout);
  }

  /**
   * Scroll focused pane to bottom (like index.js scrollToBottom)
   */
  scrollFocusedToBottom() {
    const paneId = this.layoutManager.focusedPaneId;
    const pane = this.layoutManager.findPane(paneId);
    if (!pane) return;

    const agent = this.session.getAgent(pane.agentId);
    if (!agent) return;

    // Use stable height only during reflow to prevent scroll churn
    // Otherwise use live height for accurate positioning
    const isReflowing = this.paneReflowPhases.get(paneId) === 'reflowing';
    const contentHeight = isReflowing
      ? (this.stableContentHeights.get(paneId) || agent.getContentHeight())
      : agent.getContentHeight();
    const maxScroll = Math.max(0, contentHeight - pane.bounds.height);
    this.scrollOffsets.set(paneId, maxScroll);
  }

  /**
   * Update scroll positions for non-focused panes with followTail enabled
   */
  updateFollowTailScrolls() {
    // Use getRealPanes() not getAllPanes(): when zoomed, getAllPanes() returns
    // only the detached zoom pane, so background panes never advance their
    // scroll offset and show stale text on unzoom. getRealPanes() yields every
    // pane (background panes keep their pre-zoom bounds, valid for restore).
    for (const pane of this.layoutManager.getRealPanes()) {
      const paneId = pane.id;
      if (paneId === this.layoutManager.focusedPaneId) continue; // Already handled

      // Skip panes in reflow or scroll-locked - don't update scroll while unstable
      if (this.paneReflowPhases.get(paneId) === 'reflowing') continue;
      if (this.scrollLocks.get(paneId) === true) {
        if (this.followTail.get(paneId) !== false) {
          this.forceFollowTail(paneId);
        } else {
          continue;
        }
      }

      if (this.followTail.get(paneId) !== false) {
        const agent = this.session.getAgent(pane.agentId);
        if (!agent) continue;

        // Use live height - we already skip reflowing panes above
        const contentHeight = agent.getContentHeight();
        const maxScroll = Math.max(0, contentHeight - pane.bounds.height);
        this.scrollOffsets.set(paneId, maxScroll);
      }
    }
  }

  /**
   * Update compositor and layout bounds only (no scroll caching)
   * Used for two-phase resize: update bounds → draw cropped → reflow → draw final
   */
  updateBounds(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    // Reserve: 1 row for tab bar, 1 row for status bar
    this.layoutManager.calculateBounds(0, 1, cols, rows - 2);
  }

  /**
   * Cache scroll positions before terminal reflow
   * Call this AFTER updateBounds but BEFORE agent.resize()
   */
  cacheScrollPositions() {
    for (const pane of this.layoutManager.getAllPanes()) {
      const scrollY = this.scrollOffsets.get(pane.id) || 0;
      const agent = this.session.getAgent(pane.agentId);
      if (agent) {
        const contentHeight = agent.getContentHeight();
        const maxScroll = Math.max(0, contentHeight - pane.bounds.height);
        // Only detect atBottom when there's scrollable content
        // Otherwise preserve current followTail state
        // A pane that follows the tail stays at the tail, whatever its offset
        // says: under load the offset lags the content (output landed since
        // the last frame, or a reflow froze it at the stable height), and
        // judging by geometry alone unpinned it a few lines off the bottom.
        const currentFollowTail = this.followTail.get(pane.id);
        const atBottom = currentFollowTail !== false
          || (maxScroll > 0 && scrollY >= maxScroll - 1);

        this.resizeCache.set(pane.id, { scrollY, atBottom });
      }
    }
  }

  /**
   * Combined resize (for backward compatibility)
   */
  resize(cols, rows) {
    this.cacheScrollPositions();
    this.updateBounds(cols, rows);
  }

  /**
   * Restore scroll positions after resize/reflow
   * Uses cached state to preserve user's scroll position
   */
  restoreScrollPositions() {
    for (const [paneId, cached] of this.resizeCache) {
      const pane = this.layoutManager.findPane(paneId);
      if (!pane) continue;

      const agent = this.session.getAgent(pane.agentId);
      if (!agent) continue;

      const contentHeight = agent.getContentHeight();
      const newMaxScroll = Math.max(0, contentHeight - pane.bounds.height);

      if (cached.atBottom) {
        // Was following tail → stay at bottom
        this.scrollOffsets.set(paneId, newMaxScroll);
        this.followTail.set(paneId, true);
      } else {
        // Was scrolled up → preserve position (clamped to valid range)
        const newScrollY = Math.max(0, Math.min(cached.scrollY, newMaxScroll));
        this.scrollOffsets.set(paneId, newScrollY);
        // followTail must agree with where we ACTUALLY landed, not with the intent
        // we cached. When a pane GROWS (toggle zoom, or focus_next/prev while
        // zoomed — focusHandlers calls onHandleResize) maxScroll shrinks, so this
        // clamp can drop us exactly at the new bottom. Forcing false there left the
        // pane reading BOT/100% while new output never scrolled into view.
        // maxScroll === 0 (content fits) also counts as "at the tail".
        this.followTail.set(paneId, newScrollY >= newMaxScroll);
      }
    }

    this.resizeCache.clear();
  }

  /**
   * Capture current visible frames for all panes (true double-buffering)
   * Call this BEFORE any resize to snapshot current display
   */
  captureFrames() {
    for (const pane of this.layoutManager.getAllPanes()) {
      const agent = this.session.getAgent(pane.agentId);
      if (!agent) continue;

      const { width, height } = pane.bounds;
      const scrollY = this.scrollOffsets.get(pane.id) || 0;
      const contentHeight = agent.getContentHeight();

      // Capture visible lines
      const lines = [];
      for (let row = 0; row < height; row++) {
        const bufferLine = scrollY + row;
        if (bufferLine < contentHeight) {
          lines.push(agent.getLine(bufferLine));
        } else {
          lines.push('');  // Empty line beyond content
        }
      }

      this.frameCache.set(pane.id, { lines, width });
    }
    this.resizePhase = 'cached';
  }

  /**
   * Transition to 'reflowing' phase (after SIGWINCH sent, waiting for output to stabilize)
   */
  startReflowing() {
    this.resizePhase = 'reflowing';
  }

  /**
   * Clear frame cache and return to live rendering (idle phase)
   */
  clearFrameCache() {
    this.frameCache.clear();
    this.resizePhase = 'idle';
  }

  /**
   * Clean up all state for a closed pane
   * Call this when removing a pane to prevent stale timers/maps
   */
  cleanupPane(paneId) {
    // Clear reflow timers
    const timer = this.reflowTimers.get(paneId);
    const maxTimer = this.reflowMaxTimers.get(paneId);
    if (timer) clearTimeout(timer);
    if (maxTimer) clearTimeout(maxTimer);

    // Clear all per-pane state
    this.paneReflowPhases.delete(paneId);
    this.reflowTimers.delete(paneId);
    this.reflowMaxTimers.delete(paneId);
    this.lastContentHeights.delete(paneId);
    this.stableContentHeights.delete(paneId);
    this.scrollOffsets.delete(paneId);
    this.followTail.delete(paneId);
    this.scrollAnchors.delete(paneId);
    this.scrollLocks.delete(paneId);
    this.lockedHeights.delete(paneId);
    this.resizeCache.delete(paneId);
    this.frameCache.delete(paneId);
    this.clearEvents.delete(paneId);
    this.bufferBaseYs.delete(paneId);
    this.scrollbackStrategies.delete(paneId);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // OUTPUT REFLOW DETECTION (PER-PANE)
  // Prevents rendering during large output bursts (e.g., near scrollback limit)
  // Per-pane so one churning agent doesn't freeze others
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Check if output reflow is occurring (large buffer churn)
   * Call this on each PTY data event
   */
  checkOutputReflow(paneId, agent) {
    const currentHeight = agent.getContentHeight();
    const lastHeight = this.lastContentHeights.get(paneId) || currentHeight;
    const delta = Math.abs(currentHeight - lastHeight);
    const pane = this.layoutManager.findPane(paneId);
    const threshold = pane ? pane.bounds.height : 50;

    this.lastContentHeights.set(paneId, currentHeight);

    // Large delta = buffer reflow in progress (trimming old lines + adding new)
    if (delta > threshold) {
      this.enterOutputReflow(paneId);
    } else if (this.paneReflowPhases.get(paneId) === 'reflowing') {
      // Small delta during reflow = reset silence timer
      this.resetReflowTimer(paneId);
    }

    // Cache stable height when not reflowing
    if (this.paneReflowPhases.get(paneId) !== 'reflowing') {
      this.stableContentHeights.set(paneId, currentHeight);
    }
  }

  /**
   * Compensate for buffer trimming at scrollback limit
   * When xterm buffer trims old lines, baseY increases - adjust scrollY to maintain view
   * NOTE: Caller must check strategy === 'compensate-trim' before calling (for perf)
   */
  compensateBufferTrim(paneId, agent) {
    // Skip if agent doesn't have getBuffer (e.g., ChatAgent)
    if (!agent.getBuffer) return;

    const buffer = agent.getBuffer();
    if (!buffer) return;

    const currentBaseY = buffer.baseY;
    const lastBaseY = this.bufferBaseYs.get(paneId);

    // First call for this pane - just record baseline
    if (lastBaseY === undefined) {
      this.bufferBaseYs.set(paneId, currentBaseY);
      return;
    }

    // No change - skip Map write
    if (currentBaseY === lastBaseY) return;

    // Buffer trimmed lines from top - adjust scroll position
    if (currentBaseY > lastBaseY) {
      const trimDelta = currentBaseY - lastBaseY;
      const oldScrollY = this.scrollOffsets.get(paneId) || 0;
      this.scrollOffsets.set(paneId, Math.max(0, oldScrollY - trimDelta));
    }

    this.bufferBaseYs.set(paneId, currentBaseY);
  }

  /**
   * Get adaptive reflow timers based on CPS (clears per second)
   * Higher CPS = more aggressive throttling to prevent scroll bugs
   */
  getAdaptiveReflowTimers(paneId) {
    const cps = this.getClearCps(paneId);
    if (cps > 10) {
      // Aggressive: very high clear rate (e.g., scrollback limit churn)
      // Longer timers ensure 100k+ line repopulation completes
      return { silence: 120, max: 800 };
    } else if (cps > 5) {
      // Moderate: elevated clear rate
      return { silence: 90, max: 500 };
    } else {
      // Normal/first clear: keep latency low but still allow repopulation to finish
      return { silence: 70, max: 350 };
    }
  }

  /**
   * Enter output reflow phase for a specific pane
   */
  enterOutputReflow(paneId) {
    this.paneReflowPhases.set(paneId, 'reflowing');

    // Clear any existing timers for this pane
    const existingTimer = this.reflowTimers.get(paneId);
    const existingMaxTimer = this.reflowMaxTimers.get(paneId);
    if (existingTimer) clearTimeout(existingTimer);
    if (existingMaxTimer) clearTimeout(existingMaxTimer);

    // Adaptive timers based on CPS - higher CPS = longer delays
    const timers = this.getAdaptiveReflowTimers(paneId);

    // Silence timer: wait for output to stabilize
    this.reflowTimers.set(paneId, setTimeout(() => this.exitOutputReflow(paneId), timers.silence));

    // Maximum timeout: never block forever
    this.reflowMaxTimers.set(paneId, setTimeout(() => this.exitOutputReflow(paneId), timers.max));
  }

  /**
   * Reset the silence timer for a pane (called when small output continues during reflow)
   */
  resetReflowTimer(paneId) {
    const existingTimer = this.reflowTimers.get(paneId);
    if (existingTimer) clearTimeout(existingTimer);
    const timers = this.getAdaptiveReflowTimers(paneId);
    this.reflowTimers.set(paneId, setTimeout(() => this.exitOutputReflow(paneId), timers.silence));
  }

  /**
   * Exit output reflow phase for a specific pane
   */
  exitOutputReflow(paneId) {
    if (this.paneReflowPhases.get(paneId) !== 'reflowing') return;

    this.paneReflowPhases.set(paneId, 'idle');

    // Clear timers for this pane
    const timer = this.reflowTimers.get(paneId);
    const maxTimer = this.reflowMaxTimers.get(paneId);
    if (timer) clearTimeout(timer);
    if (maxTimer) clearTimeout(maxTimer);
    this.reflowTimers.delete(paneId);
    this.reflowMaxTimers.delete(paneId);

    // Update stable height for this pane
    const pane = this.layoutManager.findPane(paneId);
    if (pane) {
      const agent = this.session.getAgent(pane.agentId);
      if (agent) {
        const contentHeight = agent.getContentHeight();
        this.stableContentHeights.set(paneId, contentHeight);
        // Re-snap to tail: auto-scroll (scheduleDraw) was frozen for this pane
        // throughout the reflow, so scrollOffsets is stale — below the grown
        // content. draw() below renders at the stored offset and does NOT run
        // followTail, so without this the freshly-added tail lines stay below
        // the fold until the next PTY burst triggers scheduleDraw. Honor the
        // same followTail/scrollLocks guards as updateFollowTailScrolls().
        if (this.followTail.get(paneId) !== false
          && this.scrollLocks.get(paneId) !== true) {
          this.scrollOffsets.set(paneId, Math.max(0, contentHeight - pane.bounds.height));
        }
      }
    }

    // Force redraw now that this pane's output is stable
    this.draw();
  }

  /**
   * Main draw function - renders directly like index.js
   */
  draw() {
    // Track draw timestamps for FPS calculation
    const now = Date.now();
    const cutoff = now - this.cpsWindowMs;
    this.drawTimestamps.push(now);
    while (this.drawTimestamps.length && this.drawTimestamps[0] < cutoff) {
      this.drawTimestamps.shift();
    }

    // During resize 'reflowing' phase, skip ALL draws to avoid showing intermediate states
    // (agents are processing SIGWINCH and producing transitional output)
    // NOTE: Output reflow is now per-pane, handled in renderPaneContent()
    if (this.resizePhase === 'reflowing') return;

    // Note: Legacy fullscreen chat mode removed - chat now uses ChatAgent panes

    const panes = this.layoutManager.getAllPanes();
    const focusedPaneId = this.layoutManager.focusedPaneId;

    // Build output with DEC 2026 sync update (like index.js). Some old/limited
    // terminals (ConnectBot on Android) mishandle ?2026 badly enough to drop the
    // session — BUKOWSKI_NO_SYNC=1 omits the wrap (minor tearing, no drop).
    const noSync = process.env.BUKOWSKI_NO_SYNC === '1';
    let frame = noSync ? '' : '\x1b[?2026h';      // Begin sync update
    frame += '\x1b[?25l\x1b[H';     // Hide cursor, home

    // Row 0: Tab bar
    frame += '\x1b[1;1H\x1b[2K';
    frame += this.renderTabBar();

    // Render each pane's content
    for (const pane of panes) {
      frame += this.renderPaneContent(pane, pane.id === focusedPaneId);
    }

    // Render borders between panes
    frame += this.renderBorders();

    // Render overlays ON TOP of pane content (modal dialogs, ACL input, etc.)
    frame += this.renderOverlays();

    // Last row: Status bar
    frame += `\x1b[${this.rows};1H\x1b[2K`;
    frame += this.renderStatusBar();

    // Park the host cursor on the focused pane's cursor cell (or keep it
    // hidden) — never a bare show: that left the cursor wherever the status
    // bar write ended, a stray cursor in whatever pane that overlapped.
    frame += this.hardwareCursorSeq();
    frame += noSync ? '' : '\x1b[?2026l';         // End sync update

    this._emitFrame(frame);
  }

  /**
   * Write a rendered frame to the real terminal. When BUKOWSKI_LOG_FRAMES=1,
   * also append the exact bytes (control chars escaped) + length + a counter to
   * a frame log (BUKOWSKI_FRAME_LOG or ./frames.log) so we can inspect the last
   * frame(s) before a client (e.g. ConnectBot) drops. Uses fs.appendFileSync —
   * NOT console — so it never corrupts the alt-screen.
   */
  _emitFrame(frame) {
    // BMP_ONLY: collapse every emoji grapheme cluster — base + skin-tone /
    // ZWJ-joined parts / variation selectors, astral (family/people) OR BMP
    // (pause/heart) — to ONE 2-cell placeholder. bukowski width table treats
    // emoji as width-2, so "··" keeps layout aligned; ConnectBot never sees a
    // 4-byte/ZWJ byte to crash its VT parser on. TERM cannot gate this
    // (ConnectBot reports xterm-256color like a capable term) -> explicit flag.
    if (this._bmpOnly === undefined) this._bmpOnly = process.env.BUKOWSKI_BMP_ONLY === '1';
    if (this._bmpOnly) {
      frame = frame.replace(/\p{Extended_Pictographic}(?:[\u{1F3FB}-\u{1F3FF}\uFE0F\u20E3]|\u200D\p{Extended_Pictographic})*/gu, '\u00b7\u00b7');
    }
    if (process.env.BUKOWSKI_LOG_FRAMES === '1') {
      try {
        const fs = require('fs');
        const file = process.env.BUKOWSKI_FRAME_LOG || 'frames.log';
        this._frameSeq = (this._frameSeq || 0) + 1;
        // Track rate + whether this frame is byte-identical to the last (a
        // redundant re-render). A flood of dup frames on a slow link is a prime
        // drop suspect.
        const now = Date.now();
        const dtMs = this._lastFrameAt ? now - this._lastFrameAt : 0;
        const dup = frame === this._lastFrameBytes ? ' DUP' : '';
        this._lastFrameAt = now;
        this._lastFrameBytes = frame;
        const esc = frame.replace(/[\x00-\x1f\x7f-\x9f]/g, (c) =>
          c === '\x1b' ? '\\e' : '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'));
        fs.appendFileSync(file,
          `#${this._frameSeq} +${dtMs}ms ${this.cols}x${this.rows} len=${frame.length}${dup} | ${esc}\n`);
      } catch { /* ignore */ }
    }
    // Skip a byte-identical frame: it's already on screen, so re-sending it is
    // pure bandwidth waste (measured ~41% of output, runs of up to 8). Emitting
    // it keeps a constant ~11fps stream flowing even when nothing changes, which
    // stalls/drops lossy links (phone wifi on ConnectBot) where a normal
    // idle-silent TUI survives. Correctness is unaffected — nothing changed.
    if (frame === this._lastEmittedFrame) return;
    this._lastEmittedFrame = frame;
    process.stdout.write(frame);
    this._lastWriteAt = Date.now();  // reset idle-keepalive timer on real output
  }

  /**
   * Hardware-cursor parking for the focused pane, tmux-style: the real
   * terminal cursor appears only in the active pane, and only while the
   * app in that pane actually shows it.
   *
   * Claude Code >= 2.1.170 native-cursor mode (and any PTY app that relies
   * on the host terminal to paint the cursor) keeps DECTCEM on and parks
   * the hardware cursor on its input cell. The compositor consumes those
   * moves into the headless xterm, so at frame end we re-derive the cell
   * from the agent's buffer and park the host cursor there. Returns the
   * escape sequence to append, or '' to leave the cursor hidden (frame
   * starts with ?25l).
   */
  hardwareCursorSeq() {
    // Native-cursor parking (Claude Code >=2.1.170) shows + repositions the host
    // hardware cursor every frame. Some limited clients (ConnectBot on Android)
    // drop the session on this — it is the ONLY byte-level difference between a
    // frame stream that survives and one that dies (verified via frame dumps).
    // BUKOWSKI_NO_NATIVE_CURSOR=1 keeps the cursor hidden (like older Claude).
    if (process.env.BUKOWSKI_NO_NATIVE_CURSOR === '1') return '';
    const pane = this.layoutManager.getFocusedPane();
    if (!pane) return '';
    const agent = this.session.getAgent(pane.agentId);
    // Marker-based agents (codex, chat) paint their own cursor cell.
    if (!agent || agent.needsFakeCursor || !agent.pty) return '';
    if (typeof agent.isCursorVisible !== 'function' || !agent.isCursorVisible()) return '';
    // Visual/normal mode paints its own marker; overlays sit above panes.
    if (this.visualState && this.visualState.mode !== 'insert') return '';
    if (this.overlayManager?.hasActiveOverlay?.()) return '';
    // During reflow or scroll lock the on-screen rows don't match the live
    // buffer — same reason the fake-cursor marker skips these states.
    if (this.paneReflowPhases.get(pane.id) === 'reflowing') return '';
    if (this.scrollLocks.get(pane.id) === true) return '';

    const pos = agent.getCursorPosition();
    if (!pos) return '';

    // Same scroll math as renderPaneContent: buffer line -> screen row.
    const { x, y, width, height } = pane.bounds;
    const maxScroll = Math.max(0, agent.getContentHeight() - height);
    let scrollY = this.scrollOffsets.get(pane.id) || 0;
    if (scrollY > maxScroll) scrollY = maxScroll;
    const row = pos.line - scrollY;
    if (row < 0 || row >= height || pos.col < 0 || pos.col >= width) return '';

    return `\x1b[${y + row + 1};${x + pos.col + 1}H\x1b[?25h`;
  }

  /**
   * Main draw function for chat mode
   */
  drawChat() {
    const noSync = process.env.BUKOWSKI_NO_SYNC === '1';
    let frame = noSync ? '' : '\x1b[?2026h';      // Begin sync update
    frame += '\x1b[?25l\x1b[H';     // Hide cursor, home

    const listWidth = 30;
    const chatWidth = this.cols - listWidth;

    // Render ConversationList (left) and ChatPane (right)
    // Reserve 2 rows: 1 for input line, 1 for status bar
    const listLines = this.conversationList.render(listWidth, this.rows - 2);
    const chatLines = this.chatPane.render(chatWidth, this.rows - 2);

    for (let i = 0; i < this.rows - 2; i++) {
      const screenY = i + 1;
      frame += `\x1b[${screenY};1H${listLines[i] || ''}`;
      frame += `\x1b[${screenY};${listWidth + 1}H${chatLines[i] || ''}`;
    }

    // Input line (second to last row)
    frame += `\x1b[${this.rows - 1};1H\x1b[2K`;
    frame += this.renderChatInput();

    // Last row: Status bar
    frame += `\x1b[${this.rows};1H\x1b[2K`;
    frame += this.renderStatusBar();

    // Cursor stays hidden: renderChatInput paints its own inline cursor.
    frame += noSync ? '' : '\x1b[?2026l';         // End sync update

    this._emitFrame(frame);
  }

  /**
   * Render chat input line
   */
  renderChatInput() {
    const chatState = this.chatState || {};
    const input = chatState.inputBuffer || '';
    const cursorPos = chatState.cursorPos ?? input.length;
    const performative = chatState.pendingPerformative || 'inform';
    const selectedAgent = chatState.selectedAgent;

    // Build prompt: [PERF] @target: message_
    let prompt = '';

    // Performative indicator
    const perfColors = {
      'request': '\x1b[36m',    // cyan
      'inform': '\x1b[37m',     // white
      'query-if': '\x1b[33m',   // yellow
      'query-ref': '\x1b[33m',  // yellow
      'cfp': '\x1b[35m',        // magenta
      'propose': '\x1b[34m',    // blue
      'agree': '\x1b[32m',      // green
      'refuse': '\x1b[31m',     // red
      'subscribe': '\x1b[36m',  // cyan
    };
    const perfColor = perfColors[performative] || '\x1b[37m';
    prompt += `${perfColor}[${performative.toUpperCase()}]\x1b[0m `;

    // Target agent
    if (selectedAgent) {
      prompt += `\x1b[36m@${selectedAgent}\x1b[0m: `;
    } else {
      prompt += '\x1b[2m<Tab to select agent>\x1b[0m ';
    }

    // Input buffer with cursor at correct position
    const beforeCursor = input.slice(0, cursorPos);
    const atCursor = input[cursorPos] || ' ';
    const afterCursor = input.slice(cursorPos + 1);
    const visibleInput = beforeCursor + '\x1b[7m' + atCursor + '\x1b[27m' + afterCursor;

    prompt += visibleInput;

    // Pad to width
    const visibleLen = this._stripAnsi(prompt).length;
    const padding = Math.max(0, this.cols - visibleLen);

    return '\x1b[48;5;236m ' + prompt + ' '.repeat(padding) + '\x1b[0m';
  }

  /**
   * Strip ANSI codes (helper for chat input). Used for visible-width math —
   * must agree with fitToWidth's accounting, so route both through the same
   * walker (handles CSI, OSC, DCS, surrogate pairs, combining marks, wide chars).
   */
  _stripAnsi(str) {
    return stripAnsi(str);
  }

  /**
   * Render tab bar (like index.js status bar approach)
   */
  renderTabBar() {
    const agents = this.session.getAllAgents();
    const focusedPane = this.layoutManager.getFocusedPane();

    const tabs = agents.map(agent => ({
      id: agent.id,
      name: agent.name,
      active: focusedPane?.agentId === agent.id,
      status: agent.status
    }));

    this.tabBar.setTabs(tabs);
    this.tabBar.setSessionName(this.session.name);
    return this.tabBar.render(this.cols);
  }

  /**
   * Render a single pane's content (like index.js draw())
   */
  renderPaneContent(pane, isFocused) {
    const { x, y, width, height } = pane.bounds;

    // TRUE DOUBLE-BUFFERING: During 'cached' phase, render from cached frame
    // This prevents "ugly-wrap" artifacts from reading xterm.js mid-reflow
    if (this.resizePhase === 'cached') {
      const cached = this.frameCache.get(pane.id);
      if (cached) {
        let result = '';
        for (let row = 0; row < height; row++) {
          const screenY = y + row + 1;
          result += `\x1b[${screenY};${x + 1}H`;

          // Get cached line (or empty if beyond cached content)
          const lineContent = row < cached.lines.length ? cached.lines[row] : '';

          // Crop or pad cached line to new width
          result += this.fitToWidth(lineContent, width);
        }
        return result;
      }
    }

    const agent = this.session.getAgent(pane.agentId);
    if (!agent) return '';

    // Use stable height during reflow to prevent jitter, otherwise live height
    const isReflowing = this.paneReflowPhases.get(pane.id) === 'reflowing';
    const isLocked = this.scrollLocks.get(pane.id) === true;
    const liveHeight = agent.getContentHeight();

    const contentHeight = isReflowing
      ? (this.stableContentHeights.get(pane.id) || liveHeight)
      : liveHeight;
    const maxScroll = Math.max(0, contentHeight - height);

    // During output reflow, keep the previous frame ONLY if following tail.
    // If user scrolled up (locked), render at their scroll position to prevent jump when reflow exits.
    if (isReflowing && !isLocked) {
      const cached = this.paneFrameCache.get(pane.id);
      if (!cached) return '';

      let result = '';
      for (let row = 0; row < height; row++) {
        const screenY = y + row + 1;
        result += `\x1b[${screenY};${x + 1}H`;
        const lineContent = row < cached.lines.length ? cached.lines[row] : '';
        result += this.fitToWidth(lineContent, width);
      }
      return result;
    }

    // Compensate for buffer trim RIGHT BEFORE reading scrollY (only for panes that need it)
    if (this.scrollbackStrategies.get(pane.id) === 'compensate-trim') {
      this.compensateBufferTrim(pane.id, agent);
    }

    // Compute scrollY - use absolute offset, clamp to current bounds
    // Simple approach: no anchor math, just stored position clamped to maxScroll
    let scrollY = this.scrollOffsets.get(pane.id) || 0;
    if (scrollY > maxScroll) {
      scrollY = maxScroll;
    }

    let result = '';
    const visibleLines = [];

    // Render visible lines (like index.js visible[] building)
    for (let row = 0; row < height; row++) {
      const bufferLine = scrollY + row;
      const screenY = y + row + 1; // +1 for 1-indexed cursor positioning

      // Position cursor and clear line portion
      result += `\x1b[${screenY};${x + 1}H`;

      let lineContent = '';
      if (bufferLine < contentHeight) {
        lineContent = agent.getLine(bufferLine);

        // Apply highlighting like index.js does
        if (isFocused) {
          const plainLine = agent.getLineText(bufferLine);

          // Search highlights
          if (this.searchState?.matches?.length > 0) {
            const lineMatches = this.searchState.matches.filter(m => m.line === bufferLine);
            if (lineMatches.length > 0) {
              lineContent = this.highlightSearchMatches(lineContent, plainLine, lineMatches, bufferLine);
            }
          }

          // Visual selection highlights
          if (this.visualState && (this.visualState.mode === 'visual' || this.visualState.mode === 'vline' || this.visualState.mode === 'vblock')) {
            lineContent = this.applyVisualHighlight(lineContent, plainLine, bufferLine);
          }

          // Normal mode cursor
          if (this.visualState?.mode === 'normal' && this.visualState.normalCursor) {
            if (bufferLine === this.visualState.normalCursor.line) {
              lineContent = this.insertCursorMarker(lineContent, plainLine, this.visualState.normalCursor.col);
            }
          }

          // Insert mode: show agent's actual cursor (blinking) - only for agents that need it.
          // Hardware-cursor apps (e.g. Claude Code >= 2.1.170 native-cursor mode) are handled
          // by hardwareCursorSeq() at frame end instead — the real cursor is parked on the
          // focused pane's cursor cell, so no marker is painted for them here.
          // Skip during reflow or scroll-lock: cursor line is from live buffer but scrollY may use lockedHeight
          if (agent.needsFakeCursor && (!this.visualState || this.visualState.mode === 'insert') && this.cursorBlinkVisible
              && !isReflowing && !isLocked) {
            const cursorPos = agent.getCursorPosition();
            if (cursorPos && bufferLine === cursorPos.line) {
              lineContent = this.insertCursorMarker(lineContent, plainLine, cursorPos.col);
            }
          }
        }
      }

      visibleLines.push(lineContent);
      // Truncate/pad to pane width and output
      result += this.fitToWidth(lineContent, width);
    }

    this.paneFrameCache.set(pane.id, { lines: visibleLines });
    return result;
  }

  /**
   * Fit line content to pane width.
   *
   * Operates in *cell-grid* coords, matching how Agent.getLine() lays out lines:
   * each xterm cell becomes one grapheme token (a wide char + its placeholder
   * cell are two cells, so the line already carries a literal ' ' for the
   * trailing slot). One token = one column.
   *
   * The old version only recognized `m`-terminated CSI — any non-SGR escape
   * (CUP, EL, OSC hyperlink, mode set, etc.) was rendered as visible chars and
   * blew the width math. Routes through walkAnsi so the full vocabulary is
   * passed through, and surrogate pairs / combining marks fold into one
   * grapheme token instead of being miscounted.
   */
  fitToWidth(line, width) {
    let visibleLen = 0;
    let result = '';

    for (const tok of walkAnsi(line)) {
      if (tok.type === 'ansi') {
        result += tok.value;
        continue;
      }
      if (visibleLen >= width) break;
      result += tok.value;
      visibleLen++;
    }

    if (visibleLen < width) {
      result += ' '.repeat(width - visibleLen);
    }

    result += '\x1b[0m';
    return result;
  }

  /**
   * Render borders between panes
   */
  renderBorders() {
    let result = '';
    result += this.renderBordersForNode(this.layoutManager.layout);
    return result;
  }

  renderBordersForNode(node) {
    if (!node || node.type !== 'container') return '';

    let result = '';
    const { x, y, width, height } = node.bounds;
    const isHorizontal = node.orientation === 'horizontal';

    // Use child bounds directly instead of recalculating from ratios
    // This avoids rounding errors that can clip pane content
    for (let i = 0; i < node.children.length - 1; i++) {
      const child = node.children[i];
      const cb = child.bounds;

      if (isHorizontal) {
        // Vertical border at right edge of child
        const borderX = cb.x + cb.width;
        for (let row = y; row < y + height; row++) {
          const screenY = row + 1; // 1-indexed
          const screenX = borderX + 1;
          if (screenX > 0 && screenX <= this.cols && screenY > 0 && screenY < this.rows) {
            result += `\x1b[${screenY};${screenX}H\x1b[2m│\x1b[0m`;
          }
        }
      } else {
        // Horizontal border at bottom edge of child
        const borderY = cb.y + cb.height;
        const screenY = borderY + 1;
        if (screenY > 0 && screenY < this.rows) {
          for (let col = x; col < x + width; col++) {
            const screenX = col + 1;
            if (screenX > 0 && screenX <= this.cols) {
              result += `\x1b[${screenY};${screenX}H\x1b[2m─\x1b[0m`;
            }
          }
        }
      }
    }

    // Recurse
    for (const child of node.children) {
      result += this.renderBordersForNode(child);
    }

    return result;
  }

  /**
   * Render overlays on top of pane content
   * Overlays are drawn last so they appear above everything
   */
  renderOverlays() {
    if (!this.overlayManager || !this.overlayManager.hasActiveOverlay()) {
      return '';
    }

    let result = '';

    // Render all overlays in z-order (back to front)
    for (const overlay of this.overlayManager.getAllInOrder()) {
      const { x, y, width, height } = overlay.bounds;

      // First pass: clear the overlay area completely with spaces
      // This prevents any pane content from bleeding through
      for (let row = 0; row < height; row++) {
        const screenY = y + row + 1;
        const screenX = x + 1;
        if (screenY > 0 && screenY <= this.rows && screenX > 0) {
          // Reset attributes, position, write spaces for full width
          result += `\x1b[${screenY};${screenX}H\x1b[0m${' '.repeat(width)}`;
        }
      }

      // Second pass: render the overlay content on top
      const rendered = overlay.render();

      for (const { row, col, content } of rendered) {
        // Convert to 1-indexed screen coordinates
        const screenY = row + 1;
        const screenX = col + 1;

        // Bounds check
        if (screenY > 0 && screenY <= this.rows && screenX > 0 && screenX <= this.cols) {
          // Position cursor, reset any prior state, then render content
          result += `\x1b[${screenY};${screenX}H\x1b[0m${content}`;
        }
      }
    }

    return result;
  }

  /**
   * Render status bar (like index.js)
   */
  renderStatusBar() {
    const focusedAgent = this.layoutManager.getFocusedAgent();
    const panes = this.layoutManager.getAllPanes();
    const focusedPane = this.layoutManager.getFocusedPane();

    // Build left part
    let left = '';

    // Zoom indicator
    if (this.layoutManager?.isZoomed?.()) {
      left += '[ZOOM] ';
    }

    // Mouse released: the terminal's own selection is live, ours is not.
    // Worth a permanent indicator rather than a transient message — it changes
    // what a drag does, and that is not something to have to remember.
    if (this.mouseCaptured === false) {
      left += '[SELECT] ';
    }

    // Mode indicator
    const mode = this.inputRouter?.mode;
    const modeNames = { insert: 'INSERT', normal: 'NORMAL', visual: 'VISUAL', 'visual-line': 'V-LINE', 'visual-block': 'V-BLOCK', search: 'SEARCH', command: 'COMMAND', chat: 'CHAT', 'acl-send': 'ACL' };
    if (mode && modeNames[mode]) {
      left += `[${modeNames[mode]}] `;
    }

    // Pane index
    if (panes.length > 1) {
      const focusedIdx = panes.findIndex(p => p.id === this.layoutManager.focusedPaneId);
      left += `[${focusedIdx + 1}/${panes.length}] `;
    }

    // Search/command status or status message
    if (this.statusMessage) {
      left += `${this.statusMessage} `;
    } else if (this.commandState?.active) {
      left += `:${this.commandState.buffer}_ `;
    } else if (this.searchState?.active) {
      left += `/${this.searchState.pattern}_ `;
    } else if (this.searchState?.matches?.length > 0) {
      left += `[${this.searchState.index + 1}/${this.searchState.matches.length}] `;
    }

    // Build right part
    let right = '';

    if (focusedPane && focusedAgent) {
      const paneId = focusedPane.id;
      const scrollY = this.scrollOffsets.get(paneId) || 0;
      const liveHeight = focusedAgent.getContentHeight();
      const isLocked = this.scrollLocks.get(paneId) === true;
      const isReflowing = this.paneReflowPhases.get(paneId) === 'reflowing';

      // Use stable height during reflow, otherwise live height
      const contentHeight = isReflowing
        ? (this.stableContentHeights.get(paneId) || liveHeight)
        : liveHeight;

      const viewHeight = focusedPane.bounds.height;
      const maxScroll = Math.max(0, contentHeight - viewHeight);

      const from = contentHeight ? scrollY + 1 : 0;
      const to = Math.min(scrollY + viewHeight, contentHeight);

      let pctStr;
      if (scrollY <= 0) pctStr = 'Top';
      else if (scrollY >= maxScroll) pctStr = 'Bot';
      else pctStr = `${Math.round(100 * scrollY / maxScroll)}%`;

      // Show lock indicator when viewport is frozen
      const lockIndicator = isLocked ? '🔒' : '';
      // Live fps/cps is debug info that changes EVERY frame — it drove a
      // constant redundant frame stream (~30% of frames differed ONLY by this
      // counter, which the identical-frame dedup can't collapse), keeping a
      // lossy link busy enough to drop it. Off by default; BUKOWSKI_SHOW_FPS=1.
      const perf = process.env.BUKOWSKI_SHOW_FPS === '1'
        ? ` ${this.getFps().toFixed(1)}fps ${this.getClearCps(paneId).toFixed(1)}cps`
        : '';
      right += `${lockIndicator}[${from}-${to}/${contentHeight}] ${pctStr}${perf} `;
    }

    if (focusedAgent) {
      const statusIcon = focusedAgent.status === 'running' ? '●' : (focusedAgent.status === 'error' ? '✖' : '○');
      right += `${focusedAgent.name} ${statusIcon}`;
    }

    // Center hint
    let hint = '';
    const prefixState = this.inputRouter?.getPrefixState?.();
    if (prefixState) {
      if (prefixState === 'layout') {
        hint = '(w)layout: (s)plit (v)split (c)lose (z)oom';
      } else if (prefixState === 'ipc') {
        hint = '(a)gent: (s)end (b)cast (l)og';
      } else {
        hint = 'bukowski';
      }
    } else if (this.searchState?.active) {
      hint = 'Enter:search Esc:cancel';
    } else if (this.commandState?.completions?.length) {
      hint = this.commandState.completions.join(' ');
    } else if (this.commandState?.active) {
      hint = 'Enter:execute Tab:complete Esc:cancel';
    } else if (mode === 'insert') {
      // Esc is passed through to the agent; use Ctrl+Space to enter command/prefix flow
      hint = 'CTRL+Space:cmd CTRL+C:normal';
    } else if (mode === 'normal') {
      hint = 'i:insert /:search ::cmd';
    } else if (mode === 'visual' || mode === 'visual-line' || mode === 'visual-block') {
      hint = 'y:yank Esc:cancel';
    } else if (mode === 'chat') {
      hint = 'Tab:agent Ctrl+P:perf Enter:send Esc:exit';
    }

    // Build padded status line. Truncate instead of overflowing — the
    // status sits on the last row, and a wrap past `cols` triggers a
    // one-row scroll-up (DECAWM is default-on on most terminals) so the
    // overflow chars have somewhere to land. That scroll fires every
    // frame, showing up as per-row jitter on narrow displays (a phone in
    // portrait with the on-screen keyboard hidden is the reliable repro;
    // landscape doesn't trigger it because the row fits).
    const overhead = 2; // leading + trailing space
    if (this.commandState?.completions?.length) {
      // Tab candidates are what the user is looking at: give them the room
      // the scroll metrics and agent name would take, and cut the list short.
      right = '';
      const room = this.cols - left.length - overhead - 1;
      if (hint.length > room) hint = room <= 1 ? '' : hint.slice(0, room - 1) + '…';
    }
    if (left.length + hint.length + right.length + overhead > this.cols) {
      // Contextual hint is the least critical — drop it first.
      hint = '';
    }
    if (left.length + right.length + overhead > this.cols) {
      // Still over budget — keep the tail of `right` (agent name / status
      // icon) and chop the metrics off its front, since the agent identity
      // is more useful than fps/cps when space is tight.
      const room = Math.max(0, this.cols - left.length - overhead);
      right = room <= 1 ? '' : '…' + right.slice(-(room - 1));
    }
    if (left.length + right.length + overhead > this.cols) {
      // Pathological: `left` alone is wider than the row. Hard-truncate.
      const room = Math.max(0, this.cols - right.length - overhead);
      left = room <= 1 ? '' : left.slice(0, room - 1) + '…';
    }

    const totalLen = left.length + hint.length + right.length + overhead;
    const padding = Math.max(0, this.cols - totalLen);
    const leftPad = Math.floor(padding / 2);
    const rightPad = padding - leftPad;

    let status = '\x1b[7m ' + left;
    status += ' '.repeat(leftPad);
    status += hint;
    status += ' '.repeat(rightPad);
    status += right + ' \x1b[0m';

    return status;
  }

  /**
   * Highlight search matches.
   *
   * `plainIdx` is a CELL COLUMN — incremented once per char-token from walkAnsi
   * (one token per xterm cell, including wide-char placeholder cells). Match
   * coords (`m.col`, `m.length`) are cell-col + cell-count, produced via
   * cellColFromCharIdx in executeSearch.
   */
  highlightSearchMatches(line, plainLine, matches, lineIdx) {
    const currentMatch = this.searchState.matches[this.searchState.index];
    const isCurrentLine = currentMatch && currentMatch.line === lineIdx;

    let result = '';
    let plainIdx = 0;

    for (const tok of walkAnsi(line)) {
      if (tok.type === 'ansi') {
        result += tok.value;
        continue;
      }

      let inMatch = false;
      let isCurrentMatchPos = false;
      for (const m of matches) {
        if (plainIdx >= m.col && plainIdx < m.col + m.length) {
          inMatch = true;
          if (isCurrentLine && currentMatch && m.col === currentMatch.col) {
            isCurrentMatchPos = true;
          }
          break;
        }
      }

      if (isCurrentMatchPos) {
        result += `\x1b[30;103m${tok.value}\x1b[0m`;
      } else if (inMatch) {
        result += `\x1b[43m${tok.value}\x1b[49m`;
      } else {
        result += tok.value;
      }

      plainIdx++;
    }

    return result;
  }

  /**
   * Apply visual selection highlight. `plainIdx` is a cell column; bounds are
   * cell columns (visualAnchor.col, visualCursor.col).
   *
   * Three modes:
   *   - 'visual'  — char-wise: highlight from start.col to end.col (inclusive)
   *                 across [startLine..endLine], with first/last lines truncated.
   *   - 'vline'   — line-wise: highlight whole line for every row in range.
   *   - 'vblock'  — block-wise: rectangle [min(anchor.col,cursor.col)..max+1]
   *                 cell-cols on every row in [startLine..endLine].
   */
  applyVisualHighlight(line, plainLine, lineIdx) {
    const { visualAnchor, visualCursor, mode } = this.visualState;

    let startLine, endLine, startCol, endCol;

    if (mode === 'vblock') {
      // Block: rectangle from opposing corners.
      startLine = Math.min(visualAnchor.line, visualCursor.line);
      endLine = Math.max(visualAnchor.line, visualCursor.line);
      startCol = Math.min(visualAnchor.col, visualCursor.col);
      endCol = Math.max(visualAnchor.col, visualCursor.col);
    } else {
      startLine = visualAnchor.line;
      startCol = visualAnchor.col;
      endLine = visualCursor.line;
      endCol = visualCursor.col;
      if (startLine > endLine || (startLine === endLine && startCol > endCol)) {
        [startLine, endLine] = [endLine, startLine];
        [startCol, endCol] = [endCol, startCol];
      }
    }

    if (lineIdx < startLine || lineIdx > endLine) {
      if (lineIdx === visualCursor.line) {
        return this.insertCursorMarker(line, plainLine, visualCursor.col);
      }
      return line;
    }

    const lineCells = lineCellCount(plainLine);
    let hlStart = 0;
    let hlEnd = lineCells;

    if (mode === 'vblock') {
      hlStart = startCol;
      hlEnd = endCol + 1;  // inclusive end-cell on every row
    } else if (mode !== 'vline') {
      if (lineIdx === startLine) hlStart = startCol;
      if (lineIdx === endLine) hlEnd = endCol + 1;  // inclusive end-cell
    }

    let result = '';
    let plainIdx = 0;

    for (const tok of walkAnsi(line)) {
      if (tok.type === 'ansi') {
        result += tok.value;
        continue;
      }

      const inHighlight = plainIdx >= hlStart && plainIdx < hlEnd;
      const isCursor = lineIdx === visualCursor.line && plainIdx === visualCursor.col;

      if (isCursor) {
        result += `\x1b[4;7m${tok.value}\x1b[24;27m`;
      } else if (inHighlight) {
        result += `\x1b[7m${tok.value}\x1b[27m`;
      } else {
        result += tok.value;
      }

      plainIdx++;
    }

    // Cursor past end of line (e.g. on an empty line) — emit a marker cell.
    if (lineIdx === visualCursor.line && visualCursor.col >= lineCells) {
      result += `\x1b[4;7m \x1b[24;27m`;
    }

    return result;
  }

  /**
   * Insert cursor marker at cell column `col`. plainIdx walks cells via walkAnsi.
   */
  insertCursorMarker(line, plainLine, col) {
    let result = '';
    let plainIdx = 0;

    for (const tok of walkAnsi(line)) {
      if (tok.type === 'ansi') {
        result += tok.value;
        continue;
      }

      if (plainIdx === col) {
        result += `\x1b[4;7m${tok.value}\x1b[24;27m`;
      } else {
        result += tok.value;
      }

      plainIdx++;
    }

    if (col >= plainIdx) {
      const padding = col - plainIdx;
      result += ' '.repeat(padding);
      result += `\x1b[4;7m \x1b[24;27m`;
    }

    return result;
  }

  /**
   * Scroll pane by delta - simplified absolute offset approach
   * No anchor math - just store scrollY directly, clamp on shrink
   */
  scrollPane(paneId, delta) {
    const pane = this.layoutManager.findPane(paneId);
    if (!pane) return;

    const agent = this.session.getAgent(pane.agentId);
    if (!agent) return;

    const liveHeight = agent.getContentHeight();
    const isReflowing = this.paneReflowPhases.get(paneId) === 'reflowing';

    // Use stable height during reflow to avoid jitter, otherwise live height
    const effectiveHeight = isReflowing
      ? (this.stableContentHeights.get(paneId) || liveHeight)
      : liveHeight;

    const maxScroll = Math.max(0, effectiveHeight - pane.bounds.height);
    const oldScroll = this.scrollOffsets.get(paneId) || 0;

    // Compute new scroll position, clamped to valid range
    let scrollY = Math.max(0, Math.min(maxScroll, oldScroll + delta));
    this.scrollOffsets.set(paneId, scrollY);

    // Check if at bottom (use live height for accurate detection)
    const liveMaxScroll = Math.max(0, liveHeight - pane.bounds.height);
    // Scrolling down into the clamp is reaching the bottom, even when the
    // clamp used the stable height of a reflow and the live content is
    // already further down; the next frame snaps to the real tail.
    const atBottom = scrollY >= liveMaxScroll - 2  // 2px tolerance
      || (delta > 0 && scrollY >= maxScroll);

    if (atBottom) {
      // At bottom - follow tail, clear lock
      this.followTail.set(paneId, true);
      this.scrollLocks.set(paneId, false);
    } else {
      // Scrolled up - stop following tail, engage lock
      this.followTail.set(paneId, false);
      this.scrollLocks.set(paneId, true);
    }

    if (scrollY !== oldScroll) {
      this.scheduleDraw();
    }
  }

  /**
   * Scroll focused pane
   */
  scrollFocused(delta) {
    this.scrollPane(this.layoutManager.focusedPaneId, delta);
  }

  /**
   * Jump to top/bottom
   */
  scrollFocusedTo(position) {
    const paneId = this.layoutManager.focusedPaneId;
    const pane = this.layoutManager.findPane(paneId);
    if (!pane) return;

    const agent = this.session.getAgent(pane.agentId);
    if (!agent) return;

    const liveHeight = agent.getContentHeight();
    const maxScroll = Math.max(0, liveHeight - pane.bounds.height);

    if (position === 'top') {
      this.scrollOffsets.set(paneId, 0);
      this.followTail.set(paneId, false);
      this.scrollLocks.set(paneId, true);
    } else if (position === 'bottom') {
      this.scrollOffsets.set(paneId, maxScroll);
      this.followTail.set(paneId, true);
      this.scrollLocks.set(paneId, false);
    }
    this.scheduleDraw();
  }
}

module.exports = { Compositor };
