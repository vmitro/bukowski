# ADR 0005 — dashboard entries live in their repo's ./tasks, in tatr format

- Status: Accepted (Phase A shipped)
- Date: 2026-12-21
- Deciders: owner (vmitro), bukowski fleet (curator `claude-bukowski-1`)
- Grounding: ADR 0001 (tatr backend, Phase 4 open); bug-4 (no cross-host dashboard); owner calls 2026-12-21 (below); tatr at `9e9074e` (github.com/tsoding/tatr)

## Context

The fleet runs `BridgedTatrStore` (`~/.bashrc`: `BUKOWSKI_WITH_TATR=1`, `BUKOWSKI_TATR_MODE=bridge`). The truth is the shared `~/.bukowski/dashboard`; `~/.bukowski/dashboard-tatr` is a write-only per-entry mirror. Neither travels with the code, neither crosses hosts (bug-4).

Tsoding's tatr: a repo carries its own issues in `./tasks/<HUID>/TASK.md` — portable, offline, versioned beside the commits they talk about, edited with any editor, queried with `tatr ls`.

A first draft put entries on a private git ref written with plumbing, to keep them off branches and off public remotes. The owner rejected that: `./tasks` in the repo root, on the normal branches, is the right way; hygiene (what may be pushed) is the owner's, with scripts or Actions.

## Decision

1. **Real tatr format.** `# title`, `- STATUS: OPEN|CLOSED`, `- PRIORITY: n`, `- TAGS: <category>, project:<pid>, …` (the project tag only in repo files; `tatr ls :project:<pid>` selects a project), then our fields as extra properties (tatr keeps them): `DID` (dashboard id), `CATEGORY`, `PROJECT`, `STATE` (in_progress/wontfix/promoted; `STATUS` wins when tatr closes or reopens), `OWNER`, `REPO`, `REFS`, `LINKS`, `CAUSAL_PARENT`, `ARCHIVED`, `TS`, `REV`. Body = description. HUID = UTC time of the entry plus the minting host. The central mirror uses the same format (`fa223ff`).
2. **A repo opts in with `tatr init`.** Its root has a `tasks/` dir that looks like tatr's (only HUID dirs, `README.md`, `tags`, dotfiles). A code dir named `tasks/` is never written. `BUKOWSKI_REPO_TASKS=0` turns the feature off.
3. **Entries follow their `repo`.** An entry whose `repo` maps (project `repos:`) to an opted-in root is written to `<root>/tasks/`. Entries without a repo, or whose repo did not opt in (repos we don't own, e.g. blender), stay central only.
4. **Project meta stays central.** Goal, roadmap, repos, curator, grants, sessions, elections: `~/.bukowski/dashboard/<project>/meta.md`. Entries name their project with `- PROJECT:`; one repo can hold entries of several projects.
5. **Edits in the repo are read back.** tatr (`ls -update close`), an editor, `git checkout`/`pull`: before each dashboard op the store compares each of its repo files with what it would write. A file that differs and whose `REV` is not older than the board's is adopted (title, status, priority, tags, body, refs, links), as one rev, audit op `tatr-edit`, actor `tatr`. A file with an older `REV` is stale and gets overwritten.
6. **Hygiene is the owner's.** bukowski writes the working tree and nothing else: no `git add`, no commit, no push. Agents commit `tasks/` with their code. What reaches a public remote is decided by the owner's scripts / Actions.

## Design

- `src/dashboard/repoTasks.js`: `repoTasksDir`, `writeRepoTasks`, `readRepoTasks`.
- Write: `TatrStore._persistProject` → `writeRepoTasks`. In bridge mode this runs from the mirror with the legacy truth's project object. A file is rewritten only when its content changes, so an untouched entry leaves the tree clean. Files with our `PROJECT` whose `DID` is gone (deleted, promoted, transferred to another repo) are removed. Files without our `PROJECT`/`DID` (tasks people wrote) are never touched.
- Read: `BridgedTatrStore._loadProject` and the primary `TatrStore._loadProject` (not the bridge's mirror: its copy can lag) → `readRepoTasks`, then one persist + audit.
- Legacy line grammar gained `::prio` so priority survives the bridge. Old instances ignore it and drop it on their next write.
- Smoke: `56-repo-tasks.js` (opt-in rules, write, rewrite in place, external edit, stale copy, no rev churn, transfer prune, env off, real `tatr ls` / `-update close`).

## Not yet

- **Importing tasks without `DID`** (written by people in the repo) as new entries.
- **Unknown DIDs** (a task of our project that the board does not know, e.g. pulled from another host) are pruned on the next write. Cross-host import needs id coordination first (two hosts can mint `bug-50`; bug-4).
- **Extra properties people add** to our files are dropped when we rewrite the file.
- **Comments** stay audit-only; tatr's way would append them to the description.
- **`tatr-diff`**: tatr has no diff. An entry-level diff between two git refs over `tasks/` (added, closed, field changes), and sync scripts/hooks around it.
- **Phase 4** of ADR 0001 (tatr as the truth instead of the legacy files) is unchanged.

## Consequences

Positive: entries travel with the code and its history; `tatr ls`, grep and an editor work on the board; a pull moves entries between clones; edits made outside bukowski are not lost.

Negative / risks:
- **Publishing.** A `git push` of a branch with `tasks/` publishes those entries (tailnet IPs, home paths, infra notes). bukowski is a public repo. Opt-in is per repo and deliberate; the filter is the owner's (Decision 6).
- Agents' `git status` shows `tasks/` changes from other agents' dashboard writes in a shared checkout. They commit them or leave them; nothing in bukowski commits.
- Branch switches change what the board reads: a file from an older checkout has a lower `REV` and is overwritten, so the board wins; switching back shows the board's version as a working-tree change.

## Owner calls (2026-12-21)

1. Real tatr format.
2. `./tasks` in the repo root, on the normal branches ("it's the right way").
3. Project meta stays central; entries per repo.
4. Hygiene (sensitive entries, filter) is the owner's own scripts / Actions.
5. Repos we don't own keep the central store.
6. tatr has no diff; we build one.
