// src/core/commandCompletion.js - Tab completion for the `:` command line
//
// Pure: given the buffer and some name sources, say which words fit the token
// under the cursor (always the end of the buffer). The router decides what a
// Tab does with them; the executor supplies the live sources.

const COMMANDS = [
  'quit', 'qa', 'edit', 'split', 'vsplit', 'set', 'only', 'close',
  'write', 'wa', 'wq', 'sessions', 'restore', 'rename-session',
  'rename-agent', 'dashboard',
];

const SET_KEYS = ['output_silence=', 'scrollback=', 'prefix=', 'echotimeout='];

const DASHBOARD_SUBS = ['list', 'show', 'pane', 'transfer', 'close-election', 'delete'];
const DASHBOARD_ALIASES = {
  ls: 'list', status: 'list', st: 'list', digest: 'show', board: 'pane', open: 'pane',
  curator: 'transfer', close_election: 'close-election', elect: 'close-election', rm: 'delete',
};
const DASHBOARD_PROJECT_ARG = new Set(['show', 'transfer', 'close-election', 'delete']);

const SPLIT_COMMANDS = new Set(['e', 'edit', 'sp', 'split', 'vs', 'vsp', 'vsplit']);

function call(fn) {
  try { return (typeof fn === 'function' ? fn() : fn) || []; } catch { return []; }
}

/**
 * Words that may stand where the last token of `buffer` is.
 * @param {string} buffer - command line without the leading ':'
 * @param {{agentTypes?, projects?, agents?}} sources - arrays or thunks
 * @returns {{base: string, token: string, matches: string[]}}
 */
function completeCommand(buffer, sources = {}) {
  const m = /(\S*)$/.exec(buffer);
  const token = m[1];
  const base = buffer.slice(0, buffer.length - token.length);
  const words = base.trim() ? base.trim().split(/\s+/) : [];
  const cmd = words[0];

  let pool = [];
  if (words.length === 0) {
    pool = COMMANDS;
  } else if (words.length === 1 && SPLIT_COMMANDS.has(cmd)) {
    pool = [...call(sources.agentTypes), 'chat', 'dashboard'];
  } else if (words.length === 1 && cmd === 'set') {
    pool = SET_KEYS;
  } else if (cmd === 'dashboard' || cmd === 'dash') {
    const sub = DASHBOARD_ALIASES[words[1]] || words[1];
    if (words.length === 1) pool = DASHBOARD_SUBS;
    else if (words.length === 2 && DASHBOARD_PROJECT_ARG.has(sub)) pool = call(sources.projects);
    else if (words.length === 2 && sub === 'pane') pool = ['h', 'v'];
    else if (words.length === 3 && sub === 'transfer') pool = call(sources.agents);
  }

  const matches = [...new Set(pool)].filter((w) => w.startsWith(token)).sort();
  return { base, token, matches };
}

function commonPrefix(words) {
  if (!words.length) return '';
  let p = words[0];
  for (const w of words) while (!w.startsWith(p)) p = p.slice(0, -1);
  return p;
}

module.exports = { completeCommand, commonPrefix, COMMANDS };
