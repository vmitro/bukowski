// src/dashboard/repoTasks.js — dashboard entries in their repo's ./tasks (ADR 0005).
//
// A repo opts in by having a tatr `tasks/` dir in its root (`tatr init`). Every
// entry whose `repo` maps to that root is written there as
// `tasks/<huid>/TASK.md` in tatr format, with `- PROJECT: <pid>` beside our
// `- DID:`, so `tatr ls` in the repo shows it and the file is committed with
// the code. Project meta stays in the central store.
//
// Edits made outside the dashboard (tatr, an editor, git checkout/pull) are
// read back: a file whose REV is not older than the entry's and whose content
// differs from what we would write is adopted (audit op `tatr-edit`). A stale
// file (lower REV) is overwritten. Files without our PROJECT+DID (tasks the
// humans wrote) are never touched.

const fs = require('fs');
const path = require('path');
const { atomicWrite } = require('./atomicWrite');

const HUID_RE = /^[0-9]{8}-[0-9]{6}(-[a-zA-Z0-9-]*)?$/;

// The fields a tatr user edits. Structure (repo, owner, archive, category)
// stays with the dashboard.
const ADOPTED = ['oneliner', 'status', 'priority', 'tags', 'body', 'refs', 'links'];

// `tasks/` counts only when it looks like tatr's: HUID dirs, README.md, the
// tags file, dotfiles. A code dir named tasks/ is left alone.
function repoTasksDir(root) {
  if (!root || process.env.BUKOWSKI_REPO_TASKS === '0') return null;
  const dir = path.join(root, 'tasks');
  let names;
  try {
    if (!fs.statSync(dir).isDirectory()) return null;
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch { return null; }
  const tatrish = (d) => d.name.startsWith('.') || d.name === 'README.md' || d.name === 'tags'
    || (d.isDirectory() && HUID_RE.test(d.name));
  return names.every(tatrish) ? dir : null;
}

// root -> tasks dir, for the project's opted-in repos.
function repoRoots(p) {
  const out = new Map(); // repo name -> tasks dir
  for (const r of p.repos || []) {
    const dir = repoTasksDir(r.root);
    if (dir) out.set(r.repo, dir);
  }
  return out;
}

function scan(dir) {
  const out = [];
  let dirents = [];
  try { dirents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of dirents) {
    if (!d.isDirectory()) continue;
    let text = null;
    try { text = fs.readFileSync(path.join(dir, d.name, 'TASK.md'), 'utf-8'); } catch { /* none */ }
    const prop = (k) => (text && (new RegExp(`^- ${k}:\\s*(\\S+)\\s*$`, 'm').exec(text) || [])[1]) || null;
    out.push({ name: d.name, text, project: prop('PROJECT'), did: prop('DID') });
  }
  return out;
}

/**
 * Write the project's entries into their repos' tasks/ dirs.
 * @param {object} p project
 * @param {{serializeTask, mintHuid}} fmt
 * @param {string} suffix HUID suffix (host)
 */
function writeRepoTasks(p, { serializeTask, mintHuid }, suffix) {
  const dirs = repoRoots(p);
  if (!dirs.size) return;
  const byDir = new Map(); // tasks dir -> [{e, cat}]
  for (const dir of dirs.values()) byDir.set(dir, []);
  for (const [cat, list] of Object.entries(p.categories)) {
    for (const e of list || []) {
      const dir = e.repo && dirs.get(e.repo);
      if (dir) byDir.get(dir).push({ e, cat });
    }
  }
  for (const [dir, items] of byDir) {
    const files = scan(dir);
    const taken = new Set(files.map((f) => f.name));
    const dirOf = new Map();
    for (const f of files) {
      if (f.project === p.id && f.did && !dirOf.has(f.did)) dirOf.set(f.did, f);
    }
    const want = new Set();
    for (const { e, cat } of items) {
      const text = serializeTask(e, cat, [['PROJECT', p.id]]);
      let f = dirOf.get(e.id);
      if (!f) {
        const name = mintHuid(e.ts || Date.now(), suffix, taken);
        taken.add(name);
        f = { name, text: null };
      }
      want.add(e.id);
      if (f.text === text) continue; // unchanged: leave the working tree clean
      fs.mkdirSync(path.join(dir, f.name), { recursive: true });
      atomicWrite(path.join(dir, f.name, 'TASK.md'), text);
    }
    // Ours, but gone from the project (deleted, promoted, moved to another
    // repo): remove. Duplicates of a live id (e.g. after a merge) stay.
    for (const f of files) {
      if (f.project !== p.id || !f.did || want.has(f.did) || !HUID_RE.test(f.name)) continue;
      try { fs.rmSync(path.join(dir, f.name), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

// Absent and empty are the same value (old entries carry no priority/tags).
const norm = (k, v) => (k === 'priority' ? Number(v) || 0
  : k === 'tags' || k === 'refs' || k === 'links' ? v || [] : v ?? null);
const same = (k, a, b) => JSON.stringify(norm(k, a)) === JSON.stringify(norm(k, b));

/**
 * Read external edits back into the project, in memory.
 * @returns {Array<{category, entry, before}>} entries changed
 */
function readRepoTasks(p, { serializeTask, parseTask }) {
  const dirs = repoRoots(p);
  const changed = [];
  if (!dirs.size) return changed;
  const find = (id) => {
    for (const [cat, list] of Object.entries(p.categories)) {
      const e = (list || []).find((x) => x.id === id);
      if (e) return { cat, e };
    }
    return null;
  };
  const done = new Set();
  for (const [repo, dir] of dirs) {
    for (const f of scan(dir)) {
      if (f.project !== p.id || !f.did || !f.text || done.has(f.did)) continue;
      const hit = find(f.did);
      if (!hit || hit.e.repo !== repo) continue;
      done.add(f.did);
      const { cat, e } = hit;
      if (f.text === serializeTask(e, cat, [['PROJECT', p.id]])) continue;
      const { entry } = parseTask(f.text);
      if (!entry || (entry.rev || 0) < (e.rev || 0)) continue; // stale copy: ours wins on next write
      const diff = ADOPTED.filter((k) => !same(k, entry[k], e[k]));
      if (!diff.length) continue;
      const before = diff.map((k) => `${k}=${JSON.stringify(e[k])}`).join(' ');
      for (const k of diff) e[k] = entry[k];
      changed.push({ category: cat, entry: e, before, fields: diff });
    }
  }
  return changed;
}

module.exports = { repoTasksDir, writeRepoTasks, readRepoTasks };
