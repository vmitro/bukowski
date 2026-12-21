# ADR 0003 — Identity follows the agent's session, not its seat

- Status: Accepted (owner calls resolved 2026-12-15)
- Date: 2026-12-15
- Deciders: bukowski fleet (curator `claude-bukowski-1`), owner (vmitro)
- Grounding: owner directive 2026-12-15 ("`{type}-{repo}-{N}` is a temp id"); misrouted alias `place` on projects-a4cd after the blcad rebuild (thread `c0de0004`, bug-40); research at HEAD `6ad1340`

## Context

An agent in bukowski has three names today:

1. **Seat id**: `claude-1` locally, `claude-<host>-1` federated, `codex-projects-a4cd-2` for a bridge seat. It comes from the pane's position in the session save or from bridge connect order. It changes when a save is rebuilt, when panes are restored in another order, on daemon bounce and on `/clear` (bug-26).
2. **Alias**: a name the agent claims via `register_agent {alias}`. Persisted per instance in `~/.bukowski/aliases/<slug>-<hash>.json` (`src/mcp/AliasStore.js`). **The record is keyed by seat id**: `{alias: {agentId: "codex-1", …}}`. `_rebindPersisted` restores a claim to whichever agent holds that seat id now (`src/mcp/MCPServer.js:1729-1748`).
3. **Agent session**: the CLI's own conversation, `agentSessionId` (claude transcript UUID, codex rollout id). This is what `--resume` restores (`src/core/Agent.js:54,434`); it is the only name that is the same conversation, memory and role across restarts.

The seat is the least stable of the three, and it is the one aliases bind to. Failure seen 2026-12-15: blcad's save was zeroed by ENOSPC (bug-40) and rebuilt by hand. The rebuild put ASSEM's codex session on seat `codex-1`. The alias file still said `place → codex-1`, so `_rebindPersisted` gave PLACE's name to ASSEM, and messages for PLACE reached ASSEM. No error at any layer.

The CLIs already let an agent name itself:
- Claude Code `/rename` writes `{"type":"custom-title","customTitle":…,"sessionId":…}` into the transcript (seen: `c0de0001` → `my-title`); subagent names appear as `{"type":"agent-name",…}`.
- Codex stores `thread_name` per thread in `~/.codex/session_index.jsonl`.

bukowski reads neither.

How `agentSessionId` is known today (`multi.js:1880-1925`):
- **claude pane**: bukowski mints it and passes `--session-id` (`multi.js:312,537`); a PTY-scraped `--resume` id at exit is authoritative.
- **codex pane**: the rollout file the process holds open, filtered to `thread_source:"user"` (`7fbdf80`).
- **fallback**: newest transcript by mtime in the cwd (`findLatestSession`), a guess. The hub's own save (`c0de0002`) carries blcad's `c0de0001` as its claude-1: a wrong guess, harmless only until that save is restored.
- **bridge seats** (external REPLs): no session id is known.

## Decision

1. **Seat ids are ephemeral routing handles.** Valid for the life of one instance process; never persisted as identity, never assumed stable across a restore. Tool descriptions already tell agents not to cache them; this makes it the contract.
2. **The agent session is the identity.** Every durable binding keys on `(agentType, agentSessionId)`, not on seat.
3. **Aliases bind to the session.** Alias records gain `agentSessionId`. Rebind resolves the record to the live agent currently running that session, whatever its seat. A claim whose session is not running stays unbound (same rule as today: an unbound record never resolves, never shadows).
4. **The CLI-side name is surfaced and routable.** bukowski reads the session's own title (claude `custom-title`, codex `thread_name`) and shows it in `list_agents`, the pane title and the user-sink push (`agentName`, ADR 0002). An unclaimed title is also an address: `{to:'my-title'}` reaches the agent running that session (rules under *CLI title*).
6. **An alias ends with its session.** A new conversation in the same pane (e.g. after `/clear`) is a new identity and claims a new alias.
7. **Session-keyed aliases federate.** Peers learn `alias → (host, agentSessionId)`, so a remote name survives the remote instance's restart. Agents stop re-discovering peers with `list_agents` after every bounce, which saves tokens fleet-wide.
5. **No mtime guessing for identity.** A session id from the mtime fallback is marked `guessed` and is never used to rebind an alias. Only minted, scraped or fd-proven ids are authoritative.

## Design

### Alias record (v2)

```json
{"version":2,"claims":{"place":{"agentType":"codex","agentSessionId":"01a10002-0000-…","agentId":"codex-2","claimedAt":…,"lastSeen":…}}}
```

`agentId` is kept as a last-known hint for display and v1 migration only.

### Rebind

`_rebindPersisted`, per record:

- **Has `agentSessionId`:** find the live agent with `agent.agentSessionId === rec.agentSessionId && agent.sessionIdSource !== 'guessed'`. Bind the alias to that agent's current seat and refresh `agentId`. No match → stay unbound.
- **v1 record (no session):** bind by seat as today. On that first bind, stamp the bound agent's authoritative session id into the record, so a v1 file upgrades itself in one boot. If the seat's session is `guessed`, do not stamp; the agent re-claims.

`_claimAlias` writes `agentSessionId` when the caller's session is authoritative.

### Session id provenance

`Agent` gains `sessionIdSource: 'minted' | 'scraped' | 'fd' | 'guessed'`, set where each path assigns `agentSessionId` (`multi.js:1891,1914`; minting at `312,537`). It is persisted in the save so a restore knows which ids it can trust.

### Bridge seats

An external REPL has no session id today. Claude Code passes `session_id` to hooks; the bridge's `initialize` can carry it (`params.agentSessionId`), which makes bridge aliases session-bound too. Until a bridge reports one, its aliases keep today's seat behaviour, which is already re-claim-on-reconnect (bug-26).

### CLI title

- **claude:** last `custom-title` record in the transcript. Read the file tail (transcripts reach 1.3 GB; never parse the whole file).
- **codex:** last `thread_name` for the id in `session_index.jsonl`.
- Refreshed on restore and on the existing periodic save; exposed as `title` in `list_agents` and as `agentName` in the sink push.
- **Routing:** the title is normalised (lowercase, `[a-z0-9_-]`, 2-32 chars, same grammar as aliases) and resolves like an alias. Precedence: seat id > claimed alias > title. A title is not routable if it shadows an agent id or a claimed alias, or if two live sessions in scope share it. In that case it stays display-only, and `list_agents` flags it `ambiguous`, so the agent can `/rename` or claim an alias.

### Dashboard bindings

A project's curator and grants are seat ids. `meta.md` gains `sessions: <seat>=<agentSessionId>, …` for those seats, recorded on create, grant, transfer and election (`DashboardStore._bindSeat`). Before each `dashboard_*` call the instance reports its live `(seat, session)` pairs (`rebindSessions`): a recorded seat moves to the seat its session runs on now (audit `rebind-seat`), and an unrecorded live curator/grant seat is stamped (no rev bump). The caller's session is checked too (`setCaller`): a seat that another session took over is neither curator nor grantee. Repo-derived participation stays residency-based. Smoke: `54-dashboard-session-identity.js`.

### Federation

The roster carries each seat's `agentSessionId` and its aliases/title (`kind:'seat'`, bug-31 path). A peer stores `alias → (host, agentSessionId)` durably. On a peer's re-announce, `resolveRemoteAlias` rebinds by session, not by the peer's new seat id. A record whose session does not come back expires by the existing TTL.

## Rollout

- **Phase A:** provenance field, v2 records, session-keyed rebind with v1 migration, `title` in `list_agents`. Smoke test: restore with permuted seats → aliases follow sessions.
- **Phase B:** bridge `initialize` carries `agentSessionId`; title routing with the ambiguity rule.
- **Phase C:** federated session-keyed aliases (roster fields + durable peer-side records).
- Needs a fleet restart (tip-5). v1 files keep working unchanged until first rebind.

## Consequences

Positive:
- Restore order stops mattering. A hand-rebuilt or permuted save cannot move a name to another conversation.
- An alias means one role, and it lasts as long as the conversation.
- The agent's own name (set in its CLI) becomes visible across the fleet without another bukowski concept.

Negative / risks:
- An alias now dies with its session: a fresh conversation for the same role (e.g. after `/clear`) must re-claim. This is intended (new memory, new identity), but it is a behaviour change.
- A human `/rename` changes an address. Senders holding the old title get "Unknown agent", which is loud and correct.
- A `guessed` session id leaves its agent's aliases unbound until it re-claims. That is louder than today's silent misroute, which is the point.
- More state in the save (`sessionIdSource`).

## Alternatives considered

- **Stable seat numbering (persist seat → session order).** Rejected: it hides the problem. Any rebuild, merge or federation rename still breaks it, and the owner directive is that the seat is temporary.
- **Route on the CLI title directly (no aliases).** Deferred: titles are free text, not unique, and are changed by the human as often as by the agent. Collision rules would be needed. See open question 1.
- **Box-wide alias scope.** Rejected again, for the reason in `AliasStore.js` (stale records shadowing live agents across instances, bug-21).

## Resolved (owner, 2026-12-15)

1. Unclaimed CLI titles **are routable** (Decision 4, ambiguity rule in Design).
2. After `/clear` the old aliases **end**; the new session claims a new one (Decision 6).
3. Aliases **federate**, keyed on session (Decision 7, Phase C).

Related, not part of this ADR: join/leave/death presence events to agents (`todo-2`, spec settled 2026-10-30) never shipped. They should carry `agentSessionId` and title once this lands.
