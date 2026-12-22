// src/dashboard/TatrStore.js — tatr-style backend for the dashboard (spike).
//
// A DashboardStore whose on-disk canonical form is ONE DIRECTORY PER ENTRY
// (`<project>/tasks/<huid>/TASK.md`, real tatr format: `# title` + `- KEY: value`), git-
// committed on every mutation, instead of one Markdown file per category.
//
// Why: per-entry files merge conflict-free across branches/hosts (git IS the
// cross-host sync — the intended fix for dashboard bug-4), and advisory-only
// ownership removes the owner-offline write deadlock (meddaemon-azra todo-50).
// See docs/adr/0001-tatr-backed-dashboard-store.md.
//
// Entries whose repo has a tatr ./tasks dir are also written there and read
// back from there (ADR 0005, ./repoTasks.js).
//
// SPIKE SCOPE (isolated mode, single host):
//   - Reuses the base in-memory model, all mutators, validation, id-gen, events.
//   - Overrides ONLY persistence layout + load + the residency gate; adds git.
//   - Still writes the legacy <category>.md via super (dual-write) so rollback
//     to JsonMarkdownStore is trivial and `tatr ls` in the project dir both work.
//   - Entry dir = the entry id (bug-4). Cross-host HUID `-<host>` suffixing to
//     avoid independent-mint collisions is the Phase-3 (bridged) change.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { atomicWrite } = require('./atomicWrite');
const { DashboardStore, CATEGORIES } = require('./DashboardStore');
const { hostFromCwd } = require('../utils/host');
const { writeRepoTasks, readRepoTasks } = require('./repoTasks');

const HUID_RE = /^[0-9]{8}-[0-9]{6}(-[a-zA-Z0-9-]*)?$/;

// ─── TASK.md (de)serialization ──────────────────────────────────────────────
// Frontmatter carries every structured field; the one-liner is the H1 and the
// body (tips) is the markdown after it. Round-trips to the base entry shape.

function parseLink(s) {
  const i = s.indexOf(':');
  if (i === -1) return { rel: 'blocked-on', target: s };
  return { rel: s.slice(0, i), target: s.slice(i + 1) };
}

// Real tatr format (github.com/tsoding/tatr): `# title`, then `- KEY: value`
// properties, then the description. tatr knows STATUS (OPEN|CLOSED),
// PRIORITY and TAGS and leaves every other property alone, so ours ride along
// as extra properties. The category is also a tag, so `tatr ls :bugs` works.
const OUR_STATES = new Set(['in_progress', 'wontfix', 'promoted']);

function serializeTask(e, category, extra = []) {
  const closed = e.status === 'closed' || e.status === 'wontfix' || e.status === 'promoted';
  // A project's entries also carry `project:<pid>` (from the PROJECT extra),
  // so `tatr ls :project:<pid>` selects them in a repo several projects share.
  const pid = (extra.find(([k]) => k === 'PROJECT') || [])[1];
  const auto = pid ? [category, `project:${pid}`] : [category];
  const tags = [...auto, ...(e.tags || []).filter((t) => !auto.includes(t))];
  const props = [
    ['STATUS', closed ? 'CLOSED' : 'OPEN'],
    ['PRIORITY', e.priority ?? 0],
    ['TAGS', tags.join(', ')],
    ['DID', e.id],
    ['CATEGORY', category],
    ...extra,
  ];
  if (OUR_STATES.has(e.status)) props.push(['STATE', e.status]);
  if (e.owner) props.push(['OWNER', e.owner]);
  if (e.repo) props.push(['REPO', e.repo]);
  if (e.refs && e.refs.length) props.push(['REFS', e.refs.join(', ')]);
  if (e.links && e.links.length) props.push(['LINKS', e.links.map((l) => `${l.rel}:${l.target}`).join(', ')]);
  if (e.causal_parent) props.push(['CAUSAL_PARENT', e.causal_parent]);
  if (e.archived) props.push(['ARCHIVED', 'true']);
  props.push(['TS', e.ts]);
  if (e.rev) props.push(['REV', e.rev]);
  const oneline = (v) => String(v).replace(/\s*\n\s*/g, ' ');
  let s = `# ${oneline(e.oneliner)}\n\n${props.map(([k, v]) => `- ${k}: ${oneline(v)}`).join('\n')}\n`;
  if (e.body) s += `\n${e.body}\n`;
  return s;
}

// Pre-tatr mirror files carried a YAML block; read them so an old mirror
// loads, and rewrite them in tatr format on the next persist.
function parseYamlTask(lines) {
  let i = 1;
  const fm = {};
  for (; i < lines.length; i++) {
    if (lines[i].trim() === '---') { i++; break; }
    const idx = lines[i].indexOf(':');
    if (idx === -1) continue;
    fm[lines[i].slice(0, idx).trim().toUpperCase()] = lines[i].slice(idx + 1).trim();
  }
  let title = '';
  for (; i < lines.length; i++) {
    if (lines[i].startsWith('# ')) { title = lines[i].slice(2).trim(); i++; break; }
  }
  const status = fm.STATUS || 'open';
  return { fm: { ...fm, STATUS: status === 'closed' ? 'CLOSED' : 'OPEN', STATE: OUR_STATES.has(status) ? status : fm.STATE }, title, rest: lines.slice(i) };
}

function parseTask(text) {
  const lines = text.split('\n');
  let fm = {};
  let title = '';
  let rest;
  if (lines[0].trim() === '---') {
    ({ fm, title, rest } = parseYamlTask(lines));
  } else {
    if (!lines[0].startsWith('# ')) return { entry: null, category: null };
    title = lines[0].slice(2).trim();
    let i = 1;
    while (i < lines.length && !lines[i].trim()) i++;
    for (; i < lines.length; i++) {
      const m = /^- ([A-Za-z_][A-Za-z0-9_]*):\s?(.*)$/.exec(lines[i]);
      if (!m) break;
      fm[m[1].toUpperCase()] = m[2].trim(); // duplicates: the last one wins (tatr spec)
    }
    rest = lines.slice(i);
  }
  const body = rest.join('\n').trim() || null;
  const list = (v) => (v ? v.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean) : []);
  const csv = (v) => (v ? v.split(',').map((x) => x.trim()).filter(Boolean) : []);
  const category = fm.CATEGORY || null;
  // STATUS is what tatr edits; STATE refines it only while the two agree, so
  // `tatr ls -update close` on an in_progress task closes it.
  const closed = (fm.STATUS || 'OPEN').toUpperCase() === 'CLOSED';
  const state = fm.STATE;
  const status = closed
    ? (state === 'wontfix' || state === 'promoted' ? state : 'closed')
    : (state === 'in_progress' ? 'in_progress' : 'open');
  const entry = {
    id: fm.DID || fm.ID,
    status,
    oneliner: title,
    refs: csv(fm.REFS),
    links: csv(fm.LINKS).map(parseLink),
    causal_parent: fm.CAUSAL_PARENT || null,
    repo: fm.REPO || null,
    tags: list(fm.TAGS).filter((t) => t !== category && t !== `project:${fm.PROJECT}`),
    body,
    ts: fm.TS ? Number(fm.TS) : Date.now(),
    rev: fm.REV ? Number(fm.REV) : 0,
    owner: fm.OWNER || null,
    priority: fm.PRIORITY != null && fm.PRIORITY !== '' ? Number(fm.PRIORITY) : 0,
    archived: fm.ARCHIVED === 'true' || fm.ARCHIVED === '1',
  };
  return { entry, category };
}

// HUID (tatr task id): UTC YYYYMMDD-HHMMSS plus a suffix. Ours is the minting
// host, so two boxes minting in the same second do not collide.
function mintHuid(ts, suffix, taken) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  const base = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  const sfx = String(suffix || '').replace(/[^a-zA-Z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  let id = sfx ? `${base}-${sfx}` : base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${sfx ? sfx + '-' : ''}${n}`;
  return id;
}

// Repo tasks (ADR 0005): edits made in a repo's ./tasks with tatr or an
// editor become dashboard changes, one rev for the batch.
function adoptRepoEdits(store, p) {
  let changed = [];
  try { changed = readRepoTasks(p, { serializeTask, parseTask }); } catch { /* unreadable repo */ }
  if (!changed.length) return;
  const ts = Date.now();
  p.rev += 1;
  for (const c of changed) c.entry.rev = p.rev;
  store._persistProject(p);
  for (const c of changed) {
    store._appendAudit(p, { ts, actor: 'tatr', conv: null, msg_id: null, op: 'tatr-edit', project: p.id,
      category: c.category, entry_id: c.entry.id, before: c.before, after: c.fields.join(','), causal_parent: null });
  }
}

function hostSuffix() {
  return process.env.BUKOWSKI_HOST || hostFromCwd(process.cwd());
}

// ─── Store ──────────────────────────────────────────────────────────────────

class TatrStore extends DashboardStore {
  constructor(opts = {}) {
    // Isolate from the default JsonMarkdownStore root: a --with-tatr session
    // uses its OWN dashboard tree (~/.bukowski/dashboard-tatr) so it never
    // co-mingles with / git-inits the shared live dashboard. Override via
    // opts.root (tests) or BUKOWSKI_TATR_ROOT.
    const root = opts.root
      || process.env.BUKOWSKI_TATR_ROOT
      || path.join(os.homedir(), '.bukowski', 'dashboard-tatr');
    super({ ...opts, root }); // base ctor runs _loadAll → our overridden _loadProject
    // A bridge's mirror writes repo tasks but never reads them back: its copy
    // can lag the shared truth. Unset during the base ctor's _loadAll, so
    // adoption waits until here.
    this._isMirror = !!opts.mirror;
    this._gitInit();
    if (!this._isMirror) for (const p of this.projects.values()) adoptRepoEdits(this, p);
  }

  // `tasks/` so `cd <project> && tatr ls` works. Older mirrors used entries/.
  _entriesDir(id) {
    const dir = path.join(this._projDir(id), 'tasks');
    const old = path.join(this._projDir(id), 'entries');
    if (!fs.existsSync(dir) && fs.existsSync(old)) {
      try { fs.renameSync(old, dir); } catch { /* a sibling moved it first */ }
    }
    return dir;
  }

  // Advisory ownership: no host-residency write-gate. Concurrency is resolved
  // by git merge (per-entry files), not single-writer routing — this is what
  // dissolves the todo-50 owner-offline deadlock. `owner` still rides the
  // frontmatter and git-blame for provenance.
  _sameResidency() { return true; }

  // Load: prefer the native per-entry dirs; if absent, the base loader has
  // already read the legacy <category>.md files into memory — the EXPLODE then
  // happens on the next _persistProject (they fan out to tasks/). That is the
  // migration path, no separate import step.
  _loadProject(id) {
    const p = super._loadProject(id);
    const edir = this._entriesDir(id);
    if (fs.existsSync(edir)) {
      for (const cat of CATEGORIES) p.categories[cat] = [];
      let dirents = [];
      try { dirents = fs.readdirSync(edir, { withFileTypes: true }); } catch { /* none */ }
      const seen = new Set();
      for (const d of dirents) {
        if (!d.isDirectory()) continue;
        const f = path.join(edir, d.name, 'TASK.md');
        if (!fs.existsSync(f)) continue;
        try {
          const { entry, category } = parseTask(fs.readFileSync(f, 'utf-8'));
          if (!entry || !entry.id || !CATEGORIES.includes(category)) continue;
          // An old id-named dir next to its HUID successor: keep one.
          if (seen.has(entry.id) && !HUID_RE.test(d.name)) continue;
          if (seen.has(entry.id)) {
            for (const c of CATEGORIES) p.categories[c] = p.categories[c].filter((x) => x.id !== entry.id);
          }
          seen.add(entry.id);
          p.categories[category].push(entry);
        } catch { /* skip malformed TASK.md */ }
      }
      this.projects.set(id, p);
    }
    if (this._isMirror === false) adoptRepoEdits(this, p);
    return p;
  }

  // Persist: keep the base writes (meta/roadmap/election/audit + legacy
  // <category>.md mirror for rollback), then fan out every entry to its own
  // dir, prune removed/promoted ids, and git-commit the whole project.
  _persistProject(p) {
    super._persistProject(p);
    const edir = this._entriesDir(p.id);
    fs.mkdirSync(edir, { recursive: true, mode: 0o700 });
    // Entry dirs are HUIDs; the dashboard id is the DID property. Map by
    // reading the dirs on disk, not a cache: sibling instances share this tree.
    const dirOf = new Map();
    const taken = new Set();
    let dirents = [];
    try { dirents = fs.readdirSync(edir, { withFileTypes: true }); } catch { /* none */ }
    for (const d of dirents) {
      if (!d.isDirectory()) continue;
      taken.add(d.name);
      let did = null;
      try {
        const text = fs.readFileSync(path.join(edir, d.name, 'TASK.md'), 'utf-8');
        did = (/^- DID:\s*(\S+)/m.exec(text) || [])[1] || parseTask(text).entry?.id || null;
      } catch { /* no TASK.md */ }
      // Pre-HUID dirs were named by the id; they are re-minted below.
      if (did && HUID_RE.test(d.name) && !dirOf.has(did)) dirOf.set(did, d.name);
    }
    const suffix = hostSuffix();
    const want = new Set();
    for (const cat of CATEGORIES) {
      for (const e of p.categories[cat] || []) {
        let name = dirOf.get(e.id);
        if (!name) {
          name = mintHuid(e.ts || Date.now(), suffix, taken);
          taken.add(name);
          dirOf.set(e.id, name);
        }
        want.add(name);
        const d = path.join(edir, name);
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        atomicWrite(path.join(d, 'TASK.md'), serializeTask(e, cat));
      }
    }
    // prune dirs for entries that no longer exist (deleted / promoted away)
    for (const name of taken) {
      if (!want.has(name)) {
        try { fs.rmSync(path.join(edir, name), { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
    this._gitCommit(p.id);
    try { writeRepoTasks(p, { serializeTask, mintHuid }, suffix); } catch { /* a repo is best-effort */ }
  }

  // ── git (best-effort; a missing git binary must never break the dashboard) ──

  _git(args) {
    return execFileSync('git', ['-C', this.root, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
  }

  _gitInit() {
    try {
      if (!fs.existsSync(path.join(this.root, '.git'))) {
        this._git(['init', '-q']);
      }
      // Ensure a commit identity exists (commit fails otherwise on fresh boxes).
      try { this._git(['config', 'user.email']); } catch { this._git(['config', 'user.email', 'bukowski@localhost']); }
      try { this._git(['config', 'user.name']); } catch { this._git(['config', 'user.name', 'bukowski-dashboard']); }
    } catch { /* git absent → run without version control */ }
  }

  _gitCommit(projectId) {
    try {
      this._git(['add', '-A']);
      this._git(['commit', '-q', '-m', `dashboard(${projectId}): sync`]);
    } catch { /* nothing to commit, or git absent — fine */ }
  }
}

// ─── Bridged store (Phase 3: interop with legacy peers) ─────────────────────
//
// The primary store is the SHARED legacy dashboard (~/.bukowski/dashboard) — so
// same-box legacy (JsonMarkdown) peers see this session's writes natively via
// the shared filesystem + per-op re-read, and this session sees theirs. On top,
// every mutation is mirrored to an isolated per-entry git-backed TatrStore at
// ~/.bukowski/dashboard-tatr, so the git history / future-federation form is
// maintained alongside. Ownership is advisory here too, so a bridged session
// can write an owner-offline entry (todo-50) INTO the shared store that legacy
// peers then read — the deadlock fix reaches the shared board, not just tatr.
//
// This is the migration bridge: interop now, tatr-primary later (Phase 4).
class BridgedTatrStore extends DashboardStore {
  constructor(opts = {}) {
    super(opts); // root defaults to the SHARED ~/.bukowski/dashboard (interop bus)
    // Private write-only mirror in the isolated tatr root.
    this._mirror = new TatrStore({ root: opts.mirrorRoot, mirror: true });
  }

  _loadProject(id) {
    const p = super._loadProject(id);
    adoptRepoEdits(this, p);
    return p;
  }

  // Advisory ownership on the shared store: no host-residency write-gate, so an
  // owner-offline entry can be curated and legacy peers just read the result.
  _sameResidency() { return true; }

  _persistProject(p) {
    super._persistProject(p); // shared legacy dir → legacy peers interop
    try {
      // Mirror the same project state into the isolated per-entry git store.
      this._mirror.projects.set(p.id, p);
      this._mirror._persistProject(p);
    } catch { /* mirror is best-effort; never block the primary write */ }
  }
}

module.exports = { TatrStore, BridgedTatrStore, _internals: { serializeTask, parseTask, mintHuid } };
