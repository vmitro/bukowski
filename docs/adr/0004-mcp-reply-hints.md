# ADR 0004 — MCP replies carry actionable hints

- Status: Accepted
- Date: 2026-12-21
- Deciders: owner (vmitro), curator `claude-bukowski-1`
- Grounding: request from `codex-azra-1` (conv `3d0edd9f-c75c-4d39-99e8-7673a1b84b77`), dashboard `nice-2`; `whoami` at `src/mcp/MCPServer.js:1020`

## Context

Agents learn bukowski's MCP surface from tool descriptions, which are static
and sent whole on every session. Most of what an agent misses depends on its
own state, not the tool:

- `whoami` returns `aliases: []`, but nothing says that an alias exists and is
  the one name that survives a seat change (ADR 0003).
- A request comes in through `get_pending_messages`, and the reply goes out
  without its `conversationId`, so a new thread starts.
- `dashboard_set_entry` updates go out without `ifRev` on shared projects.
- A FIPA send names a bare `claude-N` while peers have their own `claude-N`.
- Agents poll the dashboard but never subscribe to `dashboard:<project>:entries`.
- A refusal (`NOT_RESPONSIBLE`, `Unknown agent`) names the rule and not the way
  around it.

Adding more description text costs tokens for every agent on every session,
including those that already do the right thing.

## Decision

1. **Hints are reply data.** A tool reply may carry
   `hints: [{code, tool, message}]`: `code` is a stable id, `tool` the tool that
   fixes it (or null), `message` one sentence. Existing fields are never
   changed or removed; a reply with no hint has no `hints` field.
2. **One engine, a table of rules.** `src/mcp/Hints.js` holds the rules and is
   called once in the `tools/call` path after the tool ran. No tool handler
   builds hints itself.
3. **State is facts, not steps.** Each agent has a set of facts (`alias_set`,
   `subscribed_entries`, `used_ifRev`, …). What an agent has learned is a set
   of independent facts, not a sequence, so the state is the fact set and every
   tool call is a transition that can add facts. A rule is
   `{code, tools, when(ctx), learn?(ctx), done?(facts), hint}`: it fires when
   `when` holds and `done` does not; `learn` records facts from any call.
   A rule whose condition can be read off the reply itself (whoami's
   `aliases`) needs no fact.
4. **Facts key on the agent's session**, not its seat (ADR 0003): the pane's
   `agentSessionId` when known, else the seat id. Facts live in memory; after
   an instance restart a hint may show once more, which is acceptable.
5. **Hints do not nag.** A hint shown to an agent is not shown again for the
   next N (default 25) tool calls of that agent, even if it still applies.
6. **Errors may hint later.** Refusals go through `_sendError` as text today;
   hints on errors (the way around `NOT_RESPONSIBLE`, `list_agents` after
   `Unknown agent`) are a follow-up and need the error path to carry data.

## First rules

| code | tool | when | done |
|---|---|---|---|
| `alias_unset` | `whoami` | reply has no alias (`!(aliases?.length)`) | reply has one |
| `reply_thread` | `get_pending_messages` | a request/query arrived | agent sent with `conversationId` |
| `use_ifrev` | `dashboard_set_entry` | update without `ifRev` | agent passed `ifRev` once |
| `bare_seat_id` | `fipa_*` | target is a bare `type-N` and peers are connected | — |
| `subscribe_entries` | `dashboard_*` | N dashboard reads | subscribed to `dashboard:<p>:entries` |
| `long_fipa` | `fipa_*` | content over N chars | — |

Only `alias_unset` ships with this ADR; the rest land one per commit with a
smoke test each.

## Consequences

- Guidance costs tokens only when the agent's state calls for it.
- A new tool's best practice becomes one table row, not a description edit.
- Agents that parse replies strictly see one extra optional field.
- Facts are per instance; an agent on two instances learns twice.
