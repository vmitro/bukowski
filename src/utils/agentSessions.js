// src/utils/agentSessions.js - Agent session directory utilities

const os = require('os');
const path = require('path');
const fs = require('fs');

/**
 * Escape a path for Claude's project directory naming scheme
 * e.g., /home/user/foo → -home-user-foo
 * Note: Claude keeps the leading dash from the root /
 */
function escapePathForClaude(p) {
  return p.replace(/\//g, '-');
}

/**
 * Get the session directory for an agent type
 * Checks multiple platform-specific locations
 * @param {string} agentType - 'claude', 'codex', or 'gemini'
 * @param {string} cwd - Current working directory (used by Claude)
 * @returns {string|null} Path to session directory or null if not found
 */
function getSessionDir(agentType, cwd) {
  const home = os.homedir();
  const appData = process.env.APPDATA;

  const candidates = {
    claude: [
      path.join(home, '.claude', 'projects', escapePathForClaude(cwd)),
      appData && path.join(appData, 'Claude', 'projects', escapePathForClaude(cwd))
    ].filter(Boolean),
    codex: [
      path.join(home, '.codex', 'sessions'),
      appData && path.join(appData, 'codex', 'sessions')
    ].filter(Boolean),
    gemini: [
      path.join(home, '.gemini', 'tmp'),
      appData && path.join(appData, 'gemini', 'tmp')
    ].filter(Boolean)
  };

  const paths = candidates[agentType];
  if (!paths) return null;

  for (const p of paths) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // Ignore access errors
    }
  }

  return null;
}

/**
 * Extract session UUID from a session filename
 * @param {string} agentType - Agent type
 * @param {string} filename - Session filename
 * @returns {string|null} Session UUID or null
 */
function extractSessionId(agentType, filename) {
  switch (agentType) {
    case 'claude': {
      // {uuid}.jsonl → uuid (validate UUID format)
      if (filename.endsWith('.jsonl')) {
        const id = path.basename(filename, '.jsonl');
        // Validate it's a proper UUID
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
          return id;
        }
      }
      return null;
    }

    case 'codex':
      // rollout-2025-09-03T10-24-19-{uuid}.jsonl → uuid
      const codexMatch = filename.match(/-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.jsonl$/i);
      return codexMatch?.[1] || null;

    case 'gemini':
      // session-2025-12-13T08-25-{id}.json → id
      const geminiMatch = filename.match(/-([a-f0-9]+)\.json$/i);
      return geminiMatch?.[1] || null;

    default:
      return null;
  }
}

/**
 * Extract creation timestamp from session filename
 * @param {string} agentType - Agent type
 * @param {string} filename - Session filename
 * @returns {number|null} Timestamp in ms or null
 */
function extractCreationTime(agentType, filename) {
  switch (agentType) {
    case 'codex': {
      // rollout-2025-12-13T11-18-09-{uuid}.jsonl
      const match = filename.match(/rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-/);
      if (match) {
        const [, year, month, day, hour, min, sec] = match;
        return new Date(`${year}-${month}-${day}T${hour}:${min}:${sec}`).getTime();
      }
      return null;
    }
    case 'gemini': {
      // session-2025-12-13T08-25-{id}.json
      const match = filename.match(/session-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-/);
      if (match) {
        const [, year, month, day, hour, min] = match;
        return new Date(`${year}-${month}-${day}T${hour}:${min}:00`).getTime();
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Find ALL Codex session directories (not just today's)
 * Codex organizes sessions as: ~/.codex/sessions/{year}/{month}/{day}/
 * We need to search all directories because resumed sessions may be in older date folders
 * @param {string} baseDir - Base sessions directory
 * @returns {Promise<string[]>} Array of all date directory paths
 */
async function findAllCodexDateDirs(baseDir) {
  const dirs = [];
  try {
    const years = await fs.promises.readdir(baseDir);
    for (const year of years) {
      const yearPath = path.join(baseDir, year);
      try {
        const months = await fs.promises.readdir(yearPath);
        for (const month of months) {
          const monthPath = path.join(yearPath, month);
          try {
            const days = await fs.promises.readdir(monthPath);
            for (const day of days) {
              dirs.push(path.join(monthPath, day));
            }
          } catch {
            // Ignore errors for individual month dirs
          }
        }
      } catch {
        // Ignore errors for individual year dirs
      }
    }
  } catch {
    // Ignore errors
  }
  return dirs;
}

/**
 * Find Gemini's chat directory (inside tmp/{hash}/chats/)
 * @param {string} baseDir - Base tmp directory
 * @returns {Promise<string|null>} Path to chats directory or null
 */
async function findGeminiChatDir(baseDir) {
  try {
    const entries = await fs.promises.readdir(baseDir);
    for (const entry of entries) {
      const chatDir = path.join(baseDir, entry, 'chats');
      try {
        await fs.promises.access(chatDir);
        return chatDir;
      } catch {
        // Not this one
      }
    }
  } catch {
    // Ignore errors
  }
  return null;
}

/**
 * Extract full session ID from Gemini session file content
 * @param {string} filepath - Path to session JSON file
 * @returns {Promise<string|null>} Full session UUID or null
 */
async function extractGeminiSessionIdFromFile(filepath) {
  try {
    const content = await fs.promises.readFile(filepath, 'utf-8');
    const data = JSON.parse(content);
    return data.sessionId || null;
  } catch {
    return null;
  }
}

/**
 * Extract cwd from Codex session file (first line contains SessionMeta)
 * @param {string} filepath - Path to session JSONL file
 * @returns {Promise<string|null>} Working directory or null
 */
async function extractCodexSessionCwd(filepath) {
  try {
    const readline = require('readline');
    const stream = fs.createReadStream(filepath, { encoding: 'utf-8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    for await (const line of rl) {
      rl.close();
      stream.destroy();
      const data = JSON.parse(line);
      return data.cwd || null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Find the most recently modified session file after startTime
 * Searches all relevant directories for the agent type
 * @param {string} agentType - Agent type
 * @param {string} cwd - Current working directory
 * @param {number} startTime - Timestamp (ms) - only consider files modified after this
 * @param {Set<string>} excludeIds - Session IDs to exclude (already assigned to other agents)
 * @returns {Promise<string|null>} Session UUID or null
 */
async function findLatestSession(agentType, cwd, startTime, excludeIds = new Set()) {
  const baseDir = getSessionDir(agentType, cwd);
  if (!baseDir) return null;

  // Get all directories to search
  let searchDirs;
  switch (agentType) {
    case 'claude':
      searchDirs = [baseDir];
      break;
    case 'codex':
      // Search ALL date directories - resumed sessions may be in older folders
      searchDirs = await findAllCodexDateDirs(baseDir);
      break;
    case 'gemini': {
      const geminiDir = await findGeminiChatDir(baseDir);
      searchDirs = geminiDir ? [geminiDir] : [];
      break;
    }
    default:
      return null;
  }

  if (searchDirs.length === 0) return null;

  let newestFile = null;
  let newestFilePath = null;
  let newestMtime = 0;

  // Search all directories for the most recently modified session
  for (const searchDir of searchDirs) {
    try {
      const files = await fs.promises.readdir(searchDir);

      for (const file of files) {
        // Skip non-session files
        if (agentType === 'claude' && !file.endsWith('.jsonl')) continue;
        if (agentType === 'codex' && !file.endsWith('.jsonl')) continue;
        if (agentType === 'gemini' && !file.endsWith('.json')) continue;

        // Extract session ID early to check exclusion
        const sessionId = extractSessionId(agentType, file);
        if (sessionId && excludeIds.has(sessionId)) continue;

        // Use mtime (last modified) to find the active session
        // This handles both new sessions AND resumed older sessions
        const filepath = path.join(searchDir, file);
        let mtime;
        try {
          const stat = await fs.promises.stat(filepath);
          mtime = stat.mtimeMs;
        } catch {
          continue;
        }

        // For Codex, filter by cwd to scope sessions to current directory
        if (agentType === 'codex') {
          const sessionCwd = await extractCodexSessionCwd(filepath);
          if (sessionCwd && sessionCwd !== cwd) {
            continue; // Skip sessions from other directories
          }
        }

        // Find the session most recently MODIFIED after startTime
        if (mtime > startTime && mtime > newestMtime) {
          newestMtime = mtime;
          newestFile = file;
          newestFilePath = filepath;
        }
      }
    } catch {
      // Ignore errors for individual directories
      continue;
    }
  }

  if (!newestFile) return null;

  // For Gemini, read the file to get full UUID (filename only has short prefix)
  if (agentType === 'gemini') {
    return await extractGeminiSessionIdFromFile(newestFilePath);
  }

  // For Claude/Codex, extract from filename
  return extractSessionId(agentType, newestFile);
}

const TITLE_TAIL_BYTES = 256 * 1024;
const titleCache = new Map(); // file -> { size, mtimeMs, titles }

/** Read the last `bytes` of a file. Transcripts reach >1 GB; never read them whole. */
function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** stat-keyed memo so the roster can ask on every list_agents for free. */
function cachedByStat(file, compute) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = titleCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.value;
  let value = null;
  try { value = compute(); } catch { value = null; }
  titleCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, value });
  return value;
}

/**
 * The name the agent's own CLI gives this session, or null (ADR 0003).
 *  - claude: last {"type":"custom-title"} record (/rename). Claude Code
 *    re-appends it as the transcript grows, so the tail always holds it.
 *  - codex: last thread_name for the id in ~/.codex/session_index.jsonl.
 * Never throws: a title is display sugar, never a reason to fail a call.
 */
function readSessionTitle(agentType, cwd, sessionId) {
  if (!sessionId || !/^[0-9a-f-]{8,64}$/i.test(sessionId)) return null;
  const home = os.homedir();
  if (agentType === 'claude') {
    const dirs = [...new Set([escapePathForClaude(cwd), cwd.replace(/[^a-zA-Z0-9]/g, '-')])];
    for (const d of dirs) {
      const file = path.join(home, '.claude', 'projects', d, `${sessionId}.jsonl`);
      const title = cachedByStat(file, () => {
        const tail = readTail(file, TITLE_TAIL_BYTES);
        const i = tail.lastIndexOf('"type":"custom-title"');
        if (i < 0) return null;
        const start = tail.lastIndexOf('\n', i) + 1;
        const end = tail.indexOf('\n', i);
        const rec = JSON.parse(tail.slice(start, end < 0 ? undefined : end));
        return rec.sessionId === sessionId && rec.customTitle ? String(rec.customTitle) : null;
      });
      if (title) return title;
    }
    return null;
  }
  if (agentType === 'codex') {
    const file = path.join(home, '.codex', 'session_index.jsonl');
    const all = cachedByStat(file, () => {
      const map = new Map();
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const rec = JSON.parse(line);
          if (rec.id && rec.thread_name) map.set(rec.id, String(rec.thread_name));
        } catch { /* skip torn line */ }
      }
      return map;
    });
    return all?.get(sessionId) || null;
  }
  return null;
}

/** The transcript file of one agent session, or null if none is found. */
async function findTranscript(agentType, cwd, sessionId) {
  if (!sessionId || !/^[0-9a-f-]{8,64}$/i.test(sessionId)) return null;
  const home = os.homedir();
  if (agentType === 'claude') {
    for (const d of new Set([escapePathForClaude(cwd), cwd.replace(/[^a-zA-Z0-9]/g, '-')])) {
      const file = path.join(home, '.claude', 'projects', d, `${sessionId}.jsonl`);
      if (fs.existsSync(file)) return file;
    }
    return null;
  }
  if (agentType === 'codex') {
    // rollout-<date>-<id>.jsonl under sessions/YYYY/MM/DD (or archived_sessions).
    const suffix = `-${sessionId}.jsonl`;
    const walk = async (dir, depth) => {
      let ents;
      try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return null; }
      for (const e of ents) {
        if (e.isFile() && e.name.endsWith(suffix)) return path.join(dir, e.name);
      }
      if (depth === 0) return null;
      for (const e of ents.filter((x) => x.isDirectory()).reverse()) {
        const hit = await walk(path.join(dir, e.name), depth - 1);
        if (hit) return hit;
      }
      return null;
    };
    return (await walk(path.join(home, '.codex', 'sessions'), 3))
      || (await walk(path.join(home, '.codex', 'archived_sessions'), 0));
  }
  return null;
}

// A register_agent tool call as each CLI writes it. Only the structured call
// record counts: the name appearing in conversation text ("run register_agent
// alias X") is not a claim.
const CLAIM_PATTERNS = {
  claude: /"name":"[^"]*register_agent","input":(\{[^{}]*\})/g,
  codex: /"tool":"register_agent","arguments":(\{[^{}]*\})/g,
};

/**
 * Did this agent session itself call register_agent with this alias? (bug-42)
 * Resolves true/false, or null when there is no transcript to ask. Streams:
 * transcripts reach >1 GB, and this runs inside the multiplexer process.
 */
async function transcriptClaimsAlias(agentType, cwd, sessionId, alias) {
  const re = CLAIM_PATTERNS[agentType];
  if (!re) return null;
  const file = await findTranscript(agentType, cwd, sessionId);
  if (!file) return null;
  const want = String(alias).toLowerCase();
  const check = (line) => {
    if (!line.includes('register_agent') || !line.toLowerCase().includes(want)) return false;
    for (const m of line.matchAll(re)) {
      try {
        const args = JSON.parse(m[1]);
        if (String(args.alias || '').trim().toLowerCase() === want) return true;
      } catch { /* not a parseable call */ }
    }
    return false;
  };
  return new Promise((resolve) => {
    let carry = '';
    let done = false;
    const stream = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 });
    const finish = (v) => { if (!done) { done = true; stream.destroy(); resolve(v); } };
    stream.on('data', (chunk) => {
      const lines = (carry + chunk).split('\n');
      carry = lines.pop();
      if (lines.some(check)) finish(true);
    });
    stream.on('end', () => finish(check(carry)));
    stream.on('error', () => finish(null));
  });
}

// Start time of a process in clock ticks (field 22 of /proc/<pid>/stat), or
// null. comm (field 2) may contain spaces and parens, so split after the last ')'.
function procStartTime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
  } catch {
    return null;
  }
}

/**
 * The session a live claude process is running right now (bug-45). Claude
 * registers each interactive process in ~/.claude/sessions/<pid>.json and
 * keeps sessionId current; that beats both scraping (any `--resume <uuid>`
 * text on screen matched) and mtime guessing (a sibling REPL in the same cwd
 * won). procStart must match /proc, or the file belongs to a dead process
 * whose pid was reused. Returns the uuid or null.
 */
function readClaudeLiveSession(pid) {
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'sessions', `${pid}.json`), 'utf8'));
  } catch {
    return null;
  }
  if (!rec || typeof rec.sessionId !== 'string') return null;
  if (rec.procStart != null && String(rec.procStart) !== procStartTime(pid)) return null;
  return rec.sessionId;
}

/** Every live claude process's session: Map<pid, sessionId>. */
function liveClaudeSessions() {
  const out = new Map();
  let files;
  try {
    files = fs.readdirSync(path.join(os.homedir(), '.claude', 'sessions'));
  } catch {
    return out;
  }
  for (const f of files) {
    const m = f.match(/^(\d+)\.json$/);
    if (!m) continue;
    const sid = readClaudeLiveSession(Number(m[1]));
    if (sid) out.set(Number(m[1]), sid);
  }
  return out;
}

module.exports = {
  procStartTime,
  readClaudeLiveSession,
  liveClaudeSessions,
  findTranscript,
  transcriptClaimsAlias,
  readSessionTitle,
  getSessionDir,
  extractSessionId,
  extractCreationTime,
  findLatestSession,
  escapePathForClaude
};
