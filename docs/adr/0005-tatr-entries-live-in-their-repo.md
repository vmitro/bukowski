# ADR 0005 — tatr entries live in their repo, on a ref of their own

- Status: Proposed
- Date: 2026-12-21
- Deciders: owner (vmitro), bukowski fleet (curator `claude-bukowski-1`)
- Grounding: ADR 0001 (tatr backend, Phase 4 open); bug-4 (no cross-host dashboard); owner calls 2026-12-21 (below)

## Context

The fleet runs `BridgedTatrStore` (`~/.bashrc`: `BUKOWSKI_WITH_TATR=1`, `BUKOWSKI_TATR_MODE=bridge`). The truth is the shared `~/.bukowski/dashboard`; `~/.bukowski/dashboard-tatr` is a write-only per-entry mirror. Neither travels with the code, neither crosses hosts (bug-4).

Tsoding's tatr idea is that a repo carries its own issues: portable, offline, versioned beside the commits it talks about. ADR 0001 adopted the per-entry layout but put every project in one box-local store.

Putting entries into the repo collides with four facts:

1. **Agents commit in these repos all day.** A tracker that writes the working tree or index races their `git add`/`commit` and dirties their tree.
2. **Branches.** Files on the code branches mean a bug is closed on a feature branch and open on `main`. The fleet runs whatever branch is checked out (tip-5).
3. **Projects span repos** (blcad-*, azra-shared-mordor-migration). Project meta has no single repo.
4. **The board is not public.** Entries hold tailnet IPs, home paths, infra notes. A `git push` of a tracker ref publishes them.
5. Some repos are not ours (blender). We do not write trackers into them.

## Decision

1. **Entries live in their repo on a dedicated ref, never on a branch.** `refs/tatr/local` in the repo the entry belongs to. Written with plumbing only (`hash-object`, `mktree`, `commit-tree`, `update-ref` with the old value as compare-and-swap). The working tree, index and `HEAD` are never touched, so agents' commits and the checked-out branch are unaffected (facts 1, 2).
2. **Local first.** `refs/tatr/*` is outside `refs/heads` and `refs/tags`: a plain `git push`, `push --all`, clone or fetch does not carry it; only `push --mirror` would, and the pre-push hook (Hygiene) refuses that. Nothing leaves the box unless rule 4 says so.
3. **Project meta stays central.** `goal`, `roadmap`, `repos`, `curator`, `grants`, `sessions`, elections stay in `~/.bukowski/dashboard/<project>/meta.md` (fact 3). An entry records its `project`; a project's board is the union of its repos' refs.
4. **Publishing is opt-in per entry and filtered.** Every entry carries `visibility: local | public`, default `local`. A deterministic projection builds `refs/tatr/public` from `refs/tatr/local`: public entries only, then scrubbed. Only `refs/tatr/public` is ever pushed, and only for repos whose config allows it. The scrubber **blocks** (does not redact silently) on: RFC1918/CGNAT addresses (`100.64.0.0/10`), `/home/<user>/` paths, `~/.bukowski`, e-mail addresses, token-shaped strings, hostnames in a deny list. A blocked entry stays local and is reported.
5. **Not our repo → central store.** A repo without opt-in keeps its entries in the central tatr store as today. Default is opt-out; we never write a ref into a repo we do not own (fact 5).

## Design

### Config

`~/.bukowski/tatr-repos.json` (box-local, never in a repo):

```json
{"repos":{"/home/sheemeh/projects/azra-agent":{"mode":"in-repo","push":{"remote":"origin","allowed":false}},
          "/home/sheemeh/projects/blender":{"mode":"central"}}}
```

`mode`: `in-repo` | `central` (default). `push.allowed` defaults to false. Env `BUKOWSKI_TATR_REPOS` overrides the path.

### Ref layout

```
refs/tatr/local                 all entries of this repo (truth)
refs/tatr/public                projection of rule 4 (derived, rebuildable)
refs/tatr/remote/<remote>       last fetched public ref of a peer
tree:
  entries/<huid>-<host>/TASK.md   ADR 0001 frontmatter + visibility, project
```

### Write

`setEntry` → blob → tree (replace one path in the parent tree) → `commit-tree -p <old>` → `update-ref refs/tatr/local <new> <old>`. CAS failure (a sibling instance wrote first) → re-read, re-apply, retry. Author = the agent's federated seat plus session (ADR 0003) in the commit trailer, so `git log refs/tatr/local` is the audit.

### Sync (the "diff of sorts")

Per-entry files make most merges trivial. `scripts/tatr-sync.sh <repo>`:

1. `git fetch <remote> +refs/tatr/public:refs/tatr/remote/<remote>` (explicit refspec; nothing default).
2. `git merge-tree --write-tree <base> refs/tatr/local refs/tatr/remote/<remote>` — a three-way merge on trees with no worktree (git ≥ 2.38; box has 2.53).
3. Conflicts happen only when both sides edited one `TASK.md`. Resolver: frontmatter merged field by field, newest `ts` wins per field; body newest wins; comments union by id. Deterministic, so every host converges on the same commit.
4. `commit-tree` with both parents, CAS `update-ref`.
5. Rebuild `refs/tatr/public`; push it only if `push.allowed`.

Triggers: the existing `dashboard:<project>:entries` event, a timer, and an optional `post-commit`/`pre-push` hook installed by `bukowski tatr install-hooks <repo>`. `tatr-diff <repo> [<a> <b>]` prints entry-level changes between two refs (added, closed, field changes), built on `git diff-tree` over `entries/`.

### Hygiene enforcement

- Client-side, before any push: projection + scrubber (rule 4). This is the gate.
- A pre-push hook rejects a push of any ref under `refs/tatr/` other than `refs/tatr/public`.
- A CI job (GitHub Action) on public remotes re-runs the scrubber over `refs/tatr/public`. It is a tripwire, not the gate: once pushed, it is published.

### Reading

`TatrStore` grows a per-repo reader: a project's entries = for each mapped repo, `git ls-tree -r refs/tatr/local entries/` + `cat-file --batch`, else the central store. Cached by ref sha, so an unchanged ref costs one `rev-parse`.

## Rollout

- **Phase A:** config, plumbing writer/reader, `in-repo` for one repo we own and that has no public remote (gateway, local-only). Central store unchanged for the rest. Smoke: concurrent writes from two instances + an agent committing on the same repo → no lost entry, no dirty tree.
- **Phase B:** `tatr-sync.sh` + merge resolver + `tatr-diff`; two clones on the box as the cross-host test.
- **Phase C:** `visibility`, projection, scrubber, pre-push hook, CI tripwire. Only after C may any `push.allowed` be true.
- **Phase D:** migrate in-repo-eligible entries from the central store (one commit per project, `visibility: local`). Flip default for repos with `mode: in-repo`.

Needs a fleet restart per phase (tip-5).

## Consequences

Positive: entries travel with the code; cross-host sync is git (bug-4); history is `git log` on a ref; agents' trees untouched.

Negative / risks:
- Plumbing code is ours to get right; a bug there corrupts a ref, not a branch. `refs/tatr/local` is backed up by reflog (`core.logAllRefUpdates=always` set on opt-in).
- A projects board needs N repos readable; a missing clone hides its entries (reported, not silent).
- A forgotten `visibility: public` on a sensitive entry is caught only by the scrubber's patterns. Default local keeps the blast radius to entries someone chose to publish.

## Alternatives considered

- **Files in a `tatr/` dir on the code branches.** Rejected: facts 1 and 2.
- **Separate worktree on an orphan branch.** Works, but a second checkout per repo, branch names visible to agents and tools, `git branch -a` noise; plumbing gets the same with no checkout.
- **git notes.** Notes attach to commits, not to free-standing issues.
- **git-bug.** Same ref idea, own data model and identity; would duplicate the dashboard's semantics.

## Owner calls (2026-12-21)

1. Write via careful git plumbing, not the working tree.
2. Sync via scripts/hooks; tatr should offer a diff.
3. Project meta stays central; entries per repo.
4. Local first; mandatory hygiene with a sensitive/visibility flag and a filter script/Action.
5. Repos we don't own keep the central store.
