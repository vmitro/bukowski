// src/input/InputRouter.js - Key routing with CTRL+Space prefix

const { parsePrefixKey, DEFAULT_PREFIX } = require('./prefixKey');
const { commonPrefix } = require('../core/commandCompletion');

class InputRouter {
  constructor(session, layoutManager, ipcHub, fipaHub = null) {
    this.session = session;
    this.layout = layoutManager;
    this.ipc = ipcHub;
    this.fipa = fipaHub;          // FIPA ACL hub for agent communication

    this.mode = 'insert';         // 'insert' | 'normal' | 'visual' | 'visual-line' | 'visual-block' | 'search' | 'chat'
    this.prefixActive = false;    // CTRL+Space was pressed
    this.layoutPrefix = false;    // Waiting for layout command (after 'w')
    this.ipcPrefix = false;       // Waiting for IPC command (after 'a')
    this.pendingCount = '';       // For numeric prefixes like "3j"

    // Register system state
    this.awaitingRegister = false;  // Waiting for register name (after ")
    this.selectedRegister = null;   // Currently selected register
    this.pendingOperator = null;    // Pending operator: 'y' | 'd' | null
    this.pendingMotion = null;      // Pending motion: 'g' for gg

    // Character find state (f/F/t/T)
    this.pendingFind = null;        // 'f' | 'F' | 't' | 'T' | null
    this.pendingTextObject = null;  // 'i' | 'a' | null — awaiting object char
    this.lastFind = null;           // { type: 'f'|'F'|'t'|'T', char: string } for ; and ,

    // Command mode state
    this.commandBuffer = '';        // Store typed command
    this.commandCompleter = null;   // (buffer) => {base, token, matches}
    this._completion = null;        // Tab cycle over ambiguous matches

    // Second prefix key beside Ctrl+Space (see prefixKey.js). An unparsable
    // BUKOWSKI_PREFIX falls back to the default rather than leaving none.
    const env = process.env.BUKOWSKI_PREFIX;
    const parsed = parsePrefixKey(env ?? DEFAULT_PREFIX);
    this.altPrefix = 'error' in parsed ? parsePrefixKey(DEFAULT_PREFIX).key : parsed.key;
  }

  /**
   * Set the second prefix key from a spec ("C-b", "none", ...).
   * @returns {string|null} an error message, or null when applied
   */
  setPrefix(spec) {
    const parsed = parsePrefixKey(spec);
    if ('error' in parsed) return parsed.error;
    this.altPrefix = parsed.key;
    return null;
  }

  /**
   * Set FIPA hub (can be set after construction)
   */
  setFIPAHub(fipaHub) {
    this.fipa = fipaHub;
  }

  /**
   * Main input handler
   * @param {string} data - Raw input data
   * @returns {{ action: string, [key: string]: any }}
   */
  handle(data) {
    // ESC always cancels prefix and returns to insert mode
    if (data === '\x1b') {
      this.prefixActive = false;
      this.layoutPrefix = false;
      this.ipcPrefix = false;
      this.pendingCount = '';
      this.awaitingRegister = false;
      this.selectedRegister = null;
      this.pendingOperator = null;
      this.pendingMotion = null;
      this.pendingFind = null;
      this.pendingTextObject = null;
      this.commandBuffer = '';

      if (this.mode === 'command') {
        this.mode = 'normal';
        return { action: 'command_cancel' };
      }
      if (this.mode === 'search') {
        return { action: 'search_cancel' };
      }
      if (this.mode === 'visual' || this.mode === 'visual-line' || this.mode === 'visual-block') {
        this.mode = 'normal';
        return { action: 'visual_cancel' };
      }
      if (this.mode === 'acl-send') {
        this.mode = 'insert';
        return { action: 'acl_cancel' };
      }
      if (this.mode === 'normal') {
        this.mode = 'insert';
        return { action: 'mode_change', mode: 'insert' };
      }

      // In insert mode, pass ESC through to the agent
      // (agents like Claude Code, vim, etc. need ESC to work)
      if (this.mode === 'insert') {
        return this.passToAgent(data);
      }

      return { action: 'noop' };
    }

    // CTRL+Space, or the second prefix key, activates prefix mode. The second
    // key pressed twice sends it to the agent, as tmux does with its prefix.
    const isAlt = this.altPrefix && this.altPrefix !== '\x00' && data === this.altPrefix;
    if (isAlt && this.prefixActive) {
      this.prefixActive = false;
      return this.passToAgent(data);
    }
    if (data === '\x00' || isAlt) {
      this.prefixActive = true;
      return { action: 'prefix_activated' };
    }

    // Handle prefix commands
    if (this.prefixActive) {
      return this.handlePrefixCommand(data);
    }

    // Handle layout prefix (after CTRL+Space w)
    if (this.layoutPrefix) {
      this.layoutPrefix = false;
      return this.handleLayoutCommand(data);
    }

    // Handle IPC prefix (after CTRL+Space a)
    if (this.ipcPrefix) {
      this.ipcPrefix = false;
      return this.handleIPCCommand(data);
    }

    // Mode-specific handling
    switch (this.mode) {
      case 'insert':
        return this.handleInsertMode(data);

      case 'normal':
        return this.handleNormalMode(data);

      case 'visual':
      case 'visual-line':
      case 'visual-block':
        return this.handleVisualMode(data);

      case 'search':
        return this.handleSearchMode(data);

      case 'command':
        return this.handleCommandMode(data);

      case 'chat':
        return this.handleChatMode(data);

      case 'acl-send':
        return this.handleACLSendMode(data);

      default:
        return this.passToAgent(data);
    }
  }

  /**
   * Handle CTRL+Space prefix commands
   */
  handlePrefixCommand(data) {
    this.prefixActive = false;

    switch (data) {
      // Mode switching
      case 'n':
        this.mode = 'normal';
        return { action: 'mode_change', mode: 'normal' };

      case 'i':
        this.mode = 'insert';
        return { action: 'mode_change', mode: 'insert' };

      case 'v':
        this.mode = 'visual';
        return { action: 'mode_change', mode: 'visual', start: 'current' };

      case 'V':
        this.mode = 'visual-line';
        return { action: 'mode_change', mode: 'visual-line', start: 'current' };

      case '\x16':  // Ctrl-V via prefix
        this.mode = 'visual-block';
        return { action: 'mode_change', mode: 'visual-block', start: 'current' };

      // Layout prefix
      case 'w':
      case 'W':
        this.layoutPrefix = true;
        return { action: 'layout_prefix' };

      // IPC prefix
      case 'a':
      case 'A':
        this.ipcPrefix = true;
        return { action: 'ipc_prefix' };

      // Focus/create chat pane (don't change mode - chat is now pane-based)
      case 'c':
        return { action: 'focus_chat' };

      // Open the interactive project-dashboard overlay
      case 'd':
        return { action: 'dashboard_overlay' };

      // ACL send mode - uses visual selection if present
      case 's':
        return { action: 'acl_send_start', performative: 'inform' };

      case 'S':
        return { action: 'acl_send_start', performative: 'request' };

      // Tab switching (1-9)
      case '1': case '2': case '3': case '4': case '5':
      case '6': case '7': case '8': case '9':
        return { action: 'switch_tab', index: parseInt(data) - 1 };

      // Tab navigation
      case '[':
        return { action: 'prev_tab' };
      case ']':
        return { action: 'next_tab' };

      // Search
      case '/':
        this.mode = 'search';
        return { action: 'search_start', direction: 'forward' };

      case '?':
        this.mode = 'search';
        return { action: 'search_start', direction: 'backward' };

      // Release/re-take the mouse, so the terminal's own drag-select works
      case 'm':
        return { action: 'mouse_toggle' };

      // Help
      case 'H':
        return { action: 'show_help' };

      // Session management. 'S' is NOT free: the ACL send pair above claims
      // s/S, and this switch takes the first match, so this case had been
      // unreachable ever since — <C-Space>S has always sent an ACL request,
      // never saved. Saving lives at :w (see the bootstrap help); rebinding it
      // here would silently take a key users' fingers already know.
      case 'L':
        return { action: 'load_session' };

      // Quit
      case 'q':
        return { action: 'quit_confirm' };

      case 'Q':
        return { action: 'quit_force' };

      // Command mode
      case ':':
        this.mode = 'command';
        this.commandBuffer = '';
        return { action: 'command_start' };

      default:
        return { action: 'unknown_prefix', key: data };
    }
  }

  /**
   * Handle layout commands (after CTRL+Space w)
   */
  handleLayoutCommand(key) {
    switch (key) {
      // Focus navigation
      case 'h': return { action: 'focus_direction', dir: 'left' };
      case 'j': return { action: 'focus_direction', dir: 'down' };
      case 'k': return { action: 'focus_direction', dir: 'up' };
      case 'l': return { action: 'focus_direction', dir: 'right' };

      // Focus cycling
      case 'w': return { action: 'focus_next' };
      case 'W': return { action: 'focus_prev' };

      // Split operations
      case 's': return { action: 'split_horizontal' };
      case 'v': return { action: 'split_vertical' };

      // Pane management
      case 'c': return { action: 'close_pane' };
      case 'o': return { action: 'close_others' };
      case 'z': return { action: 'zoom_toggle' };

      // Resize
      case '=': return { action: 'equalize' };
      case '+': return { action: 'resize', delta: 5 };
      case '-': return { action: 'resize', delta: -5 };
      case '>': return { action: 'resize_width', delta: 2 };
      case '<': return { action: 'resize_width', delta: -2 };

      // Swap
      case 'x': return { action: 'swap_pane' };
      case 'r': return { action: 'rotate_layout' };

      default:
        return { action: 'unknown_layout', key };
    }
  }

  /**
   * Handle IPC commands (after CTRL+Space a)
   */
  handleIPCCommand(key) {
    switch (key) {
      case 's': return { action: 'ipc_send' };
      case 'b': return { action: 'ipc_broadcast' };
      case 'l': return { action: 'ipc_log' };
      case 'c': return { action: 'ipc_connect' };
      case 'd': return { action: 'ipc_disconnect' };
      default:
        return { action: 'unknown_ipc', key };
    }
  }

  /**
   * Handle chat mode input
   * Chat mode allows composing FIPA ACL messages to other agents
   */
  handleChatMode(data) {
    // Bracketed paste: ESC[200~ ... ESC[201~
    if (data.startsWith('\x1b[200~')) {
      const pasteEnd = data.indexOf('\x1b[201~');
      if (pasteEnd !== -1) {
        const text = data.slice(6, pasteEnd);
        return { action: 'chat_paste', text };
      }
      // Incomplete paste sequence - treat as paste of everything after start
      return { action: 'chat_paste', text: data.slice(6) };
    }

    // Enter (CR) sends the message
    if (data === '\r') {
      return { action: 'chat_send' };
    }

    // Ctrl+J (LF) inserts newline
    if (data === '\n' || data === '\x0a') {
      return { action: 'chat_newline' };
    }

    // Alt/Ctrl/Shift+Enter variants insert newline
    if (
      data === '\x1b\r' || data === '\x1b\n' ||
      data === '\x1b[13;2~' || data === '\x1b[13;5~' || data === '\x1b[13;6~' ||
      data === '\x1b[27;5;13~' || data === '\x1b[27;6;13~'
    ) {
      return { action: 'chat_newline' };
    }

    // ESC exits chat mode (but not if part of a sequence)
    if (data === '\x1b') {
      this.mode = 'insert';
      return { action: 'chat_exit' };
    }

    // Backspace
    if (data === '\x7f' || data === '\b') {
      return { action: 'chat_backspace' };
    }

    // Delete key
    if (data === '\x1b[3~') {
      return { action: 'chat_delete' };
    }

    // Ctrl+W: delete word
    if (data === '\x17') {
      return { action: 'chat_delete_word' };
    }

    // Ctrl+U: clear input
    if (data === '\x15') {
      return { action: 'chat_clear' };
    }

    // Ctrl+A: cursor to start (emacs)
    if (data === '\x01') {
      return { action: 'chat_cursor_home' };
    }

    // Ctrl+E: cursor to end (emacs)
    if (data === '\x05') {
      return { action: 'chat_cursor_end' };
    }

    // Home key
    if (data === '\x1b[H' || data === '\x1bOH' || data === '\x1b[1~') {
      return { action: 'chat_cursor_home' };
    }

    // End key
    if (data === '\x1b[F' || data === '\x1bOF' || data === '\x1b[4~') {
      return { action: 'chat_cursor_end' };
    }

    // Tab: cycle target agent
    if (data === '\t') {
      return { action: 'chat_cycle_agent' };
    }

    // Shift+Tab (ESC [ Z or ESC [ 1;2Z): cycle performative backwards
    if (data === '\x1b[Z' || data === '\x1b[1;2Z') {
      return { action: 'chat_cycle_performative_back' };
    }

    // Ctrl+P: cycle performative forward
    if (data === '\x10') {
      return { action: 'chat_cycle_performative' };
    }

    // Ctrl+N: cycle agent backwards (alternative to lost Shift+Tab)
    if (data === '\x0e') {
      return { action: 'chat_cycle_agent_back' };
    }

    // Word movement (emacs + terminal variants)
    if (data === '\x1bb' || data === '\x1b[1;3D' || data === '\x1b[3D') {
      return { action: 'chat_word_left' };
    }
    if (data === '\x1bf' || data === '\x1b[1;3C' || data === '\x1b[3C') {
      return { action: 'chat_word_right' };
    }
    if (data === '\x1b[1;5D' || data === '\x1b[5D') {
      return { action: 'chat_word_left' };
    }
    if (data === '\x1b[1;5C' || data === '\x1b[5C') {
      return { action: 'chat_word_right' };
    }

    // Up arrow: scroll chat up
    if (data === '\x1b[A') {
      return { action: 'chat_scroll_up' };
    }

    // Down arrow: scroll chat down
    if (data === '\x1b[B') {
      return { action: 'chat_scroll_down' };
    }

    // PageUp: scroll chat up by full page
    if (data === '\x1b[5~') {
      return { action: 'chat_scroll_page_up' };
    }

    // PageDown: scroll chat down by full page
    if (data === '\x1b[6~') {
      return { action: 'chat_scroll_page_down' };
    }

    // Left arrow: cursor left
    if (data === '\x1b[D') {
      return { action: 'chat_cursor_left' };
    }

    // Right arrow: cursor right
    if (data === '\x1b[C') {
      return { action: 'chat_cursor_right' };
    }

    // Ctrl+Up/Down: prev/next conversation
    if (data === '\x1b[1;5A') {
      return { action: 'chat_prev_conversation' };
    }
    if (data === '\x1b[1;5B') {
      return { action: 'chat_next_conversation' };
    }

    // Multi-char input (likely paste without bracketed mode)
    if (data.length > 1) {
      return { action: 'chat_chunk', text: data };
    }

    // Regular character - add to input buffer
    if (data.length === 1 && data.charCodeAt(0) >= 32) {
      return { action: 'chat_char', char: data };
    }

    // Unknown - ignore
    return { action: 'noop' };
  }

  /**
   * Handle ACL send mode - overlay-based message composition
   * Directional targeting with hjkl, Tab cycling, Ctrl+P performative cycling
   */
  handleACLSendMode(data) {
    // hjkl - target agent by direction
    if (data === 'h') return { action: 'acl_target_direction', dir: 'left' };
    if (data === 'j') return { action: 'acl_target_direction', dir: 'down' };
    if (data === 'k') return { action: 'acl_target_direction', dir: 'up' };
    if (data === 'l') return { action: 'acl_target_direction', dir: 'right' };

    // Tab - cycle target agent
    if (data === '\t') return { action: 'acl_cycle_agent' };

    // Shift+Tab - cycle performative backwards
    if (data === '\x1b[Z' || data === '\x1b[1;2Z') return { action: 'acl_cycle_performative_back' };

    // Ctrl+P - cycle performative
    if (data === '\x10') return { action: 'acl_cycle_performative' };

    // Ctrl+N - cycle agent backwards
    if (data === '\x0e') return { action: 'acl_cycle_agent_back' };

    // Enter - send message
    if (data === '\r' || data === '\n') return { action: 'acl_send' };

    // ESC - cancel (handled in main handle())
    // This case won't be reached since ESC is handled at the top

    // Backspace
    if (data === '\x7f' || data === '\b') return { action: 'acl_backspace' };

    // Ctrl+W - delete word
    if (data === '\x17') return { action: 'acl_delete_word' };

    // Ctrl+U - clear input
    if (data === '\x15') return { action: 'acl_clear' };

    // Arrow keys for cursor movement within overlay
    if (data === '\x1b[D') return { action: 'acl_cursor_left' };
    if (data === '\x1b[C') return { action: 'acl_cursor_right' };

    // Regular printable character - add to input buffer
    if (data.length === 1 && data.charCodeAt(0) >= 32) {
      return { action: 'acl_char', char: data };
    }

    return { action: 'noop' };
  }

  /**
   * Handle register selection (after " key)
   */
  handleRegisterSelection(key) {
    this.awaitingRegister = false;

    // Valid register names: a-z, A-Z (append), 0-9, +, *, "
    if (/^[a-zA-Z0-9"+*]$/.test(key)) {
      this.selectedRegister = key;
      return { action: 'register_selected', register: key };
    }

    // Invalid register - cancel
    this.selectedRegister = null;
    return { action: 'invalid_register', key };
  }

  /**
   * Handle operator + motion (e.g., yy, yw, y$)
   */
  handleOperatorMotion(data) {
    const operator = this.pendingOperator;
    const register = this.selectedRegister;
    const count = parseInt(this.pendingCount) || 1;

    // Text-object prefix: yi<obj>, ya<obj>, di<obj>, da<obj>. Stash operator
    // state and wait for the object char (next call to handleData lands here
    // because pendingOperator is still set).
    if (data === 'i' || data === 'a') {
      if (!this.pendingTextObject) {
        this.pendingTextObject = data;
        // Keep operator/register; restore on next call.
        return { action: 'await_text_object', around: data === 'a' };
      }
    }

    if (this.pendingTextObject) {
      const around = this.pendingTextObject === 'a';
      this.pendingTextObject = null;
      this.pendingOperator = null;
      this.selectedRegister = null;
      this.pendingCount = '';
      const actionPrefix = operator === 'y' ? 'yank' : 'delete';
      return { action: `${actionPrefix}_text_object`, kind: data, around, register };
    }

    this.pendingOperator = null;
    this.selectedRegister = null;
    this.pendingCount = '';

    switch (data) {
      // yy - yank line(s)
      case 'y':
        if (operator === 'y') {
          return { action: 'yank_lines', count, register };
        }
        break;

      // dd - delete line(s)
      case 'd':
        if (operator === 'd') {
          return { action: 'delete_lines', count, register };
        }
        break;

      // yw - yank word / dw - delete word
      case 'w': {
        const actionPrefix = operator === 'y' ? 'yank' : 'delete';
        return { action: `${actionPrefix}_word`, count, register };
      }

      // ye - yank to end of word
      case 'e': {
        const actionPrefix = operator === 'y' ? 'yank' : 'delete';
        return { action: `${actionPrefix}_word_end`, count, register };
      }

      // y$ - yank to end of line
      case '$': {
        const actionPrefix = operator === 'y' ? 'yank' : 'delete';
        return { action: `${actionPrefix}_to_eol`, count, register };
      }

      // y0 - yank to start of line
      case '0': {
        const actionPrefix = operator === 'y' ? 'yank' : 'delete';
        return { action: `${actionPrefix}_to_bol`, count, register };
      }

      // y^ - yank to first non-blank
      case '^': {
        const actionPrefix = operator === 'y' ? 'yank' : 'delete';
        return { action: `${actionPrefix}_to_first_nonblank`, count, register };
      }

      // yG - yank to end of buffer
      case 'G': {
        const actionPrefix = operator === 'y' ? 'yank' : 'delete';
        return { action: `${actionPrefix}_to_end`, count, register };
      }

      // ygg - yank to start of buffer (needs another g)
      case 'g':
        // Store pending motion for gg - set pendingMotion so second 'g' is caught
        this.pendingOperator = operator;
        this.selectedRegister = register;
        this.pendingMotion = 'g';  // Will be checked before pendingOperator
        return { action: 'await_motion', pending: `${operator}g` };

      // ESC cancels
      case '\x1b':
        return { action: 'operator_cancelled' };

      default:
        return { action: 'invalid_motion', operator, motion: data };
    }

    return { action: 'invalid_motion', operator, motion: data };
  }

  /**
   * Handle insert mode input - pass directly to agent
   */
  handleInsertMode(data) {
    // PageUp/PageDown scroll the focused buffer instead of reaching the agent,
    // so you can review scrollback without leaving insert mode.
    if (data === '\x1b[5~') {
      return { action: 'scroll_page_up' };
    }
    if (data === '\x1b[6~') {
      return { action: 'scroll_page_down' };
    }
    return this.passToAgent(data);
  }

  /**
   * Handle normal mode (vim-like navigation)
   */
  handleNormalMode(data) {
    // Handle register selection (after " key)
    if (this.awaitingRegister) {
      return this.handleRegisterSelection(data);
    }

    // Handle pending motion (g for gg) - check BEFORE pendingOperator for ygg/dgg
    if (this.pendingMotion === 'g') {
      this.pendingMotion = null;
      if (data === 'g') {
        // If there's a pending operator, this is ygg/dgg
        if (this.pendingOperator) {
          const operator = this.pendingOperator;
          const register = this.selectedRegister;
          this.pendingOperator = null;
          this.selectedRegister = null;
          const actionPrefix = operator === 'y' ? 'yank' : 'delete';
          return { action: `${actionPrefix}_to_start`, register };
        }
        // Standalone gg
        return { action: 'scroll_to_top' };
      }
      // Unknown g-motion, ignore
      return { action: 'noop' };
    }

    // Handle z-prefix (zz, zt, zb) for cursor-line viewport alignment.
    if (this.pendingMotion === 'z') {
      this.pendingMotion = null;
      switch (data) {
        case 'z': return { action: 'scroll_align_middle' };
        case 't': return { action: 'scroll_align_top' };
        case 'b': return { action: 'scroll_align_bottom' };
        default: return { action: 'noop' };
      }
    }

    // Handle operator-pending mode (after y, d, etc.)
    if (this.pendingOperator) {
      return this.handleOperatorMotion(data);
    }

    // Handle pending find (f/F/t/T waiting for character)
    if (this.pendingFind) {
      const findType = this.pendingFind;
      this.pendingFind = null;
      // Store for ; and , repeat
      this.lastFind = { type: findType, char: data };
      return { action: 'find_char', type: findType, char: data, count: parseInt(this.pendingCount) || 1 };
    }

    // Numeric prefix for counts (e.g., "5j" for 5 lines down)
    if (data >= '0' && data <= '9' && (this.pendingCount || data !== '0')) {
      this.pendingCount += data;
      return { action: 'count_pending', count: this.pendingCount };
    }

    const count = parseInt(this.pendingCount) || 1;
    this.pendingCount = '';

    switch (data) {
      // Register selection prefix
      case '"':
        this.awaitingRegister = true;
        return { action: 'await_register' };
      // Cursor movement (moves virtual normal cursor)
      case 'j': return { action: 'cursor_down', count };
      case 'k': return { action: 'cursor_up', count };
      case 'h': return { action: 'cursor_left', count };
      case 'l': return { action: 'cursor_right', count };

      // Word movements
      case 'w': return { action: 'word_forward', count, bigWord: false };
      case 'W': return { action: 'word_forward', count, bigWord: true };
      case 'e': return { action: 'word_end', count, bigWord: false };
      case 'E': return { action: 'word_end', count, bigWord: true };
      case 'b': return { action: 'word_backward', count, bigWord: false };
      case 'B': return { action: 'word_backward', count, bigWord: true };

      // Line position
      case '0': return { action: 'cursor_line_start' };
      case '$': return { action: 'cursor_line_end' };
      case '^': return { action: 'cursor_first_nonblank' };

      // Character find (f/F/t/T)
      case 'f':
        this.pendingFind = 'f';
        return { action: 'await_char', find: 'f' };
      case 'F':
        this.pendingFind = 'F';
        return { action: 'await_char', find: 'F' };
      case 't':
        this.pendingFind = 't';
        return { action: 'await_char', find: 't' };
      case 'T':
        this.pendingFind = 'T';
        return { action: 'await_char', find: 'T' };

      // Viewport position (H/M/L)
      case 'H': return { action: 'cursor_viewport_top', count };
      case 'M': return { action: 'cursor_viewport_middle' };
      case 'L': return { action: 'cursor_viewport_bottom', count };

      // Paragraph navigation
      case '{': return { action: 'paragraph_backward', count };
      case '}': return { action: 'paragraph_forward', count };

      // Match bracket
      case '%': return { action: 'match_bracket' };

      // Search word under cursor
      case '*': return { action: 'search_word_under_cursor', direction: 'forward' };
      case '#': return { action: 'search_word_under_cursor', direction: 'backward' };

      // z-prefix scroll alignment (zz/zt/zb)
      case 'z':
        this.pendingMotion = 'z';
        return { action: 'await_motion', pending: 'z' };

      // Repeat last find
      case ';':
        if (this.lastFind) {
          return { action: 'find_char', type: this.lastFind.type, char: this.lastFind.char, count };
        }
        return { action: 'noop' };
      case ',':
        if (this.lastFind) {
          // Reverse the direction
          const reverseType = { f: 'F', F: 'f', t: 'T', T: 't' }[this.lastFind.type];
          return { action: 'find_char', type: reverseType, char: this.lastFind.char, count };
        }
        return { action: 'noop' };

      // Page navigation
      case '\x04': // Ctrl+D
        return { action: 'scroll_half_down' };
      case '\x15': // Ctrl+U
        return { action: 'scroll_half_up' };
      case '\x06': // Ctrl+F
      case '\x1b[6~': // PageDown
        return { action: 'scroll_page_down' };
      case '\x02': // Ctrl+B
      case '\x1b[5~': // PageUp
        return { action: 'scroll_page_up' };

      // Jump to position
      case 'g':
        this.pendingMotion = 'g';
        return { action: 'await_motion', pending: 'g' };
      case 'G':
        return { action: 'scroll_to_bottom' };

      // Mode changes
      case 'i':
        this.mode = 'insert';
        return { action: 'mode_change', mode: 'insert' };

      case 'v':
        this.mode = 'visual';
        return { action: 'mode_change', mode: 'visual', start: 'cursor' };

      case 'V':
        this.mode = 'visual-line';
        return { action: 'mode_change', mode: 'visual-line', start: 'cursor' };

      case '\x16':  // Ctrl-V
        this.mode = 'visual-block';
        return { action: 'mode_change', mode: 'visual-block', start: 'cursor' };

      // Search
      case '/':
        this.mode = 'search';
        return { action: 'search_start', direction: 'forward' };

      case '?':
        this.mode = 'search';
        return { action: 'search_start', direction: 'backward' };

      case 'n':
        return { action: 'search_next' };

      case 'N':
        return { action: 'search_prev' };

      // Yank operator
      case 'y':
        this.pendingOperator = 'y';
        return { action: 'await_motion', operator: 'y' };

      // Delete operator
      case 'd':
        this.pendingOperator = 'd';
        return { action: 'await_motion', operator: 'd' };

      // Paste after cursor
      case 'p': {
        const pReg = this.selectedRegister;
        this.selectedRegister = null;
        return { action: 'paste', after: true, register: pReg, count };
      }

      // Paste before cursor
      case 'P': {
        const PReg = this.selectedRegister;
        this.selectedRegister = null;
        return { action: 'paste', after: false, register: PReg, count };
      }

      // Command mode
      case ':':
        this.mode = 'command';
        this.commandBuffer = '';
        return { action: 'command_start' };

      default:
        return { action: 'unknown_normal', key: data };
    }
  }

  /**
   * Handle visual mode
   */
  handleVisualMode(data) {
    const isLine = this.mode === 'visual-line';
    const isBlock = this.mode === 'visual-block';

    // Handle register selection in visual mode
    if (data === '"') {
      this.awaitingRegister = true;
      return { action: 'await_register' };
    }

    if (this.awaitingRegister) {
      return this.handleRegisterSelection(data);
    }

    // Handle pending motion (g for gg)
    if (this.pendingMotion === 'g') {
      this.pendingMotion = null;
      if (data === 'g') {
        return { action: 'extend_to_top', line: isLine };
      }
      return { action: 'noop' };
    }

    // z-prefix scroll alignment (zz/zt/zb) — extend selection unaffected,
    // viewport alignment uses the visual cursor (handled by handler).
    if (this.pendingMotion === 'z') {
      this.pendingMotion = null;
      switch (data) {
        case 'z': return { action: 'scroll_align_middle' };
        case 't': return { action: 'scroll_align_top' };
        case 'b': return { action: 'scroll_align_bottom' };
        default: return { action: 'noop' };
      }
    }

    // Text object selection in visual mode: viw, vaw, vi", va(, etc.
    if (this.pendingTextObject) {
      const around = this.pendingTextObject === 'a';
      this.pendingTextObject = null;
      return { action: 'extend_text_object', kind: data, around };
    }

    // Handle pending find (f/F/t/T waiting for character)
    if (this.pendingFind) {
      const findType = this.pendingFind;
      this.pendingFind = null;
      this.lastFind = { type: findType, char: data };
      return { action: 'extend_find_char', type: findType, char: data, count: parseInt(this.pendingCount) || 1, line: isLine };
    }

    // Numeric prefix for counts
    if (data >= '0' && data <= '9' && (this.pendingCount || data !== '0')) {
      this.pendingCount += data;
      return { action: 'count_pending', count: this.pendingCount };
    }

    const count = parseInt(this.pendingCount) || 1;
    this.pendingCount = '';

    switch (data) {
      // Extend selection
      case 'j': return { action: 'extend_selection', dir: 'down', count, line: isLine };
      case 'k': return { action: 'extend_selection', dir: 'up', count, line: isLine };
      case 'h': return { action: isLine ? 'noop' : 'extend_selection', dir: 'left', count };
      case 'l': return { action: isLine ? 'noop' : 'extend_selection', dir: 'right', count };

      // Word movements
      case 'w': return { action: 'extend_word_forward', count, bigWord: false, line: isLine };
      case 'W': return { action: 'extend_word_forward', count, bigWord: true, line: isLine };
      case 'e': return { action: 'extend_word_end', count, bigWord: false, line: isLine };
      case 'E': return { action: 'extend_word_end', count, bigWord: true, line: isLine };
      case 'b': return { action: 'extend_word_backward', count, bigWord: false, line: isLine };
      case 'B': return { action: 'extend_word_backward', count, bigWord: true, line: isLine };

      // Line position
      case '0': return { action: isLine ? 'noop' : 'extend_line_start' };
      case '$': return { action: isLine ? 'noop' : 'extend_line_end' };
      case '^': return { action: isLine ? 'noop' : 'extend_first_nonblank' };

      // Character find (f/F/t/T)
      case 'f':
        this.pendingFind = 'f';
        return { action: 'await_char', find: 'f' };
      case 'F':
        this.pendingFind = 'F';
        return { action: 'await_char', find: 'F' };
      case 't':
        this.pendingFind = 't';
        return { action: 'await_char', find: 't' };
      case 'T':
        this.pendingFind = 'T';
        return { action: 'await_char', find: 'T' };

      // Repeat last find
      case ';':
        if (this.lastFind) {
          return { action: 'extend_find_char', type: this.lastFind.type, char: this.lastFind.char, count, line: isLine };
        }
        return { action: 'noop' };
      case ',':
        if (this.lastFind) {
          const reverseType = { f: 'F', F: 'f', t: 'T', T: 't' }[this.lastFind.type];
          return { action: 'extend_find_char', type: reverseType, char: this.lastFind.char, count, line: isLine };
        }
        return { action: 'noop' };

      // Page navigation while selecting
      case '\x04': return { action: 'extend_half_page', dir: 'down', line: isLine };
      case '\x15': return { action: 'extend_half_page', dir: 'up', line: isLine };
      case '\x06': return { action: 'extend_page', dir: 'down', line: isLine };
      case '\x02': return { action: 'extend_page', dir: 'up', line: isLine };
      case '\x1b[6~': return { action: 'extend_page', dir: 'down', line: isLine };
      case '\x1b[5~': return { action: 'extend_page', dir: 'up', line: isLine };

      // Viewport position (H/M/L)
      case 'H': return { action: 'extend_viewport_top', count, line: isLine };
      case 'M': return { action: 'extend_viewport_middle', line: isLine };
      case 'L': return { action: 'extend_viewport_bottom', count, line: isLine };

      // Paragraph navigation
      case '{': return { action: 'extend_paragraph_backward', count, line: isLine };
      case '}': return { action: 'extend_paragraph_forward', count, line: isLine };

      // Match bracket
      case '%': return { action: 'extend_match_bracket', line: isLine };

      // z-prefix scroll alignment (zz/zt/zb)
      case 'z':
        this.pendingMotion = 'z';
        return { action: 'await_motion', pending: 'z' };

      // Text-object prefix (iw, aw, i", a(, etc.) — block in vline since
      // line-mode selections are line-granular by definition.
      case 'i':
      case 'a':
        if (isLine) return { action: 'noop' };
        this.pendingTextObject = data;
        return { action: 'await_text_object', around: data === 'a' };

      // Search (extend selection to match)
      case '/':
        this.mode = 'search';
        return { action: 'search_start', direction: 'forward' };
      case '?':
        this.mode = 'search';
        return { action: 'search_start', direction: 'backward' };

      // Jump to position
      case 'g':
        this.pendingMotion = 'g';
        return { action: 'await_motion', pending: 'g' };
      case 'G': return { action: 'extend_to_bottom', line: isLine };

      // Yank selection
      case 'y': {
        const reg = this.selectedRegister;
        this.selectedRegister = null;
        this.mode = 'normal';
        return { action: 'yank_selection', register: reg };
      }

      // Delete selection
      case 'd':
      case 'x': {
        const delReg = this.selectedRegister;
        this.selectedRegister = null;
        this.mode = 'normal';
        return { action: 'delete_selection', register: delReg };
      }

      // Cancel selection
      case 'v':
        if (this.mode === 'visual') {
          this.mode = 'normal';
          return { action: 'visual_cancel' };
        }
        // From line/block → switch to char visual
        this.mode = 'visual';
        return { action: 'mode_change', mode: 'visual' };

      case 'V':
        if (isLine) {
          this.mode = 'normal';
          return { action: 'visual_cancel' };
        }
        // From char/block → switch to line visual
        this.mode = 'visual-line';
        return { action: 'mode_change', mode: 'visual-line' };

      case '\x16':  // Ctrl-V
        if (isBlock) {
          this.mode = 'normal';
          return { action: 'visual_cancel' };
        }
        // From char/line → switch to block visual
        this.mode = 'visual-block';
        return { action: 'mode_change', mode: 'visual-block' };

      default:
        return { action: 'unknown_visual', key: data };
    }
  }

  /**
   * Handle search mode
   */
  handleSearchMode(data) {
    // Enter confirms search
    if (data === '\r' || data === '\n') {
      this.mode = 'normal';
      return { action: 'search_confirm' };
    }

    // Backspace
    if (data === '\x7f' || data === '\b') {
      return { action: 'search_backspace' };
    }

    // Ctrl+W: delete word
    if (data === '\x17') {
      return { action: 'search_delete_word' };
    }

    // Ctrl+U: clear
    if (data === '\x15') {
      return { action: 'search_clear' };
    }

    // Regular character
    return { action: 'search_char', char: data };
  }

  /**
   * Handle command mode (ex commands like :q, :sp)
   */
  handleCommandMode(data) {
    if (data === '\t') return this._completeCommand();
    this._completion = null;

    // Enter executes command
    if (data === '\r' || data === '\n') {
      const cmd = this.commandBuffer;
      this.commandBuffer = '';
      this.mode = 'normal';
      return { action: 'command_execute', command: cmd };
    }

    // Backspace
    if (data === '\x7f' || data === '\b') {
      this.commandBuffer = this.commandBuffer.slice(0, -1);
      return { action: 'command_update', buffer: this.commandBuffer };
    }

    // Ctrl+W: delete word
    if (data === '\x17') {
      this.commandBuffer = this.commandBuffer.replace(/\S*\s*$/, '');
      return { action: 'command_update', buffer: this.commandBuffer };
    }

    // Ctrl+U: clear
    if (data === '\x15') {
      this.commandBuffer = '';
      return { action: 'command_update', buffer: this.commandBuffer };
    }

    // Regular character
    this.commandBuffer += data;
    return { action: 'command_update', buffer: this.commandBuffer };
  }

  /** Install the `:` line completer: (buffer) => {base, token, matches}. */
  setCommandCompleter(fn) {
    this.commandCompleter = fn;
  }

  // Tab, shell-like: a single match is filled in, several extend to their
  // common prefix and are listed; a Tab that cannot extend any further cycles
  // through them, wildmenu-style. Any other key ends the cycle.
  _completeCommand() {
    const update = (completions) => ({ action: 'command_update', buffer: this.commandBuffer, completions });
    const c = this._completion;
    if (c && this.commandBuffer === c.shown) {
      c.i = (c.i + 1) % c.matches.length;
      this.commandBuffer = c.shown = c.base + c.matches[c.i];
      return update(c.matches);
    }
    this._completion = null;
    if (!this.commandCompleter) return update(null);
    const { base, token, matches } = this.commandCompleter(this.commandBuffer);
    if (!matches.length) return update(null);
    if (matches.length === 1) {
      const m = matches[0];
      this.commandBuffer = base + m + (m.endsWith('=') ? '' : ' ');
      return update(null);
    }
    const lcp = commonPrefix(matches);
    if (lcp.length > token.length) {
      this.commandBuffer = base + lcp;
      return update(matches);
    }
    this.commandBuffer = base + matches[0];
    this._completion = { base, matches, i: 0, shown: this.commandBuffer };
    return update(matches);
  }

  /**
   * Pass input to focused agent
   */
  passToAgent(data) {
    const pane = this.layout.findPane(this.layout.focusedPaneId);
    if (!pane) return { action: 'no_pane' };

    const agent = this.session.getAgent(pane.agentId);
    if (!agent) return { action: 'no_agent' };

    // Swallow Ctrl+Z (0x1a / SUB). Modern Claude Code and codex bind ^Z to
    // self-suspend (they raise SIGTSTP on seeing the byte). An agent runs under
    // bukowski's PTY, not a job-control shell, so once stopped there is no `fg`
    // to resume it: the pane freezes and only an external `kill -CONT <pid>`
    // revives it. A TUI agent never wants a literal SUB byte, so drop it before
    // it reaches the PTY. (bukowski's own ^Z — suspending the whole app — is a
    // separate path in TerminalManager and is unaffected.)
    if (data.includes('\x1a')) {
      data = data.replace(/\x1a/g, '');
      if (data === '') return { action: 'passthrough', agentId: pane.agentId };
    }

    agent.write(data);
    return { action: 'passthrough', agentId: pane.agentId };
  }

  /**
   * Set mode programmatically
   */
  setMode(mode) {
    this.mode = mode;
  }

  /**
   * Get current mode
   */
  getMode() {
    return this.mode;
  }

  /**
   * Check if in prefix mode
   */
  isPrefixActive() {
    return this.prefixActive || this.layoutPrefix || this.ipcPrefix;
  }

  /**
   * Get prefix state for status bar
   */
  getPrefixState() {
    if (this.prefixActive) return 'prefix';
    if (this.layoutPrefix) return 'layout';
    if (this.ipcPrefix) return 'ipc';
    return null;
  }

  /**
   * Get register state for status bar
   */
  getRegisterState() {
    return {
      awaiting: this.awaitingRegister,
      selected: this.selectedRegister,
      operator: this.pendingOperator
    };
  }
}

module.exports = { InputRouter };
