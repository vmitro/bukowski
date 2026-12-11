# ADR 0002 — Reach the human off-terminal: `user` sink, phone gateway, voice

- Status: Accepted (owner calls resolved 2026-12-11; one open question)
- Date: 2026-12-11
- Deciders: bukowski fleet (curator `claude-bukowski-1`), owner (vmitro)
- Grounding: owner request 2026-12-11 (answers to the human drown in ~20 panes of FIPA/timer traffic); research at HEAD `7fbdf80`

## Context

The owner runs ~20 agents across ~8 instances. Agents message each other often (FIPA, event nudges, timers). When the owner asks an agent a question in its pane, the answer lands in that pane's scrollback between inter-agent traffic and is easy to miss. The owner wants answers pushed to a phone, with the context of what was asked and by which agent/repo, optionally read aloud (driving), and a spoken/typed reply (Wispr Flow) that reaches the agent immediately.

What exists today:

1. **The human is already an address — but local-only.** Agents may send `to:'user'` (`src/mcp/MCPServer.js:1341`). `IPCHub.routeMessage` delivers it out-of-band: no socket, no federation, "never appears in the federation roster" (`src/ipc/IPCHub.js:233-240`). It surfaces only in that instance's ChatPane via ConversationManager (`ChatAgent.js:98-114`). With 8 instances there are effectively 8 separate "users", each a terminal pane.
2. **No human-notification surface at all.** No desktop notify, bell, webhook, push or TTS anywhere in `src/`, `multi.js`, `bin/`. `set_notifications` mutes the *calling agent's* inbox nudges; it is unrelated to the human (`MCPServer.js:1507-1526`).
3. **Threading back to an agent already works.** Every send returns a `conversationId` (`MCPServer.js:1351,1385`). A message to an agent reaches it without polling: channel push with `meta.conversation_id` for claude (`MCPServer.js:2058-2092`), PTY injection for codex/gemini (`multi.js:911-926`), Stop-hook safety net (`src/mcp/hooks/stop.js:97-151`). The human's own sends already originate as `{id:'user'}` with a room `conversationId` (`ChatAgent.js:923-926`).
4. **External processes can attach to an instance.** The per-instance MCP socket `/tmp/bukowski-mcp-<pid>.sock` accepts newline JSON-RPC; `initialize {agentType}` mints a routable `externalAgents` seat that also federates as `kind:'seat'` (`MCPServer.js:477-482`, `multi.js:1135-1139`). The socket is `chmod 0666` and unauthenticated (`MCPServer.js:361`); the federation wire is likewise unauthenticated (security = file perms + SSH).
5. **"What I asked" is not in FIPA.** The owner types questions straight into an agent's pane, not through FIPA, so ConversationManager holds no record of the question an answer refers to.

## Decision

1. **Keep `user` as the one human address.** Agents keep sending `to:'user'`. No new `human-1` identity: a parallel principal would be unknown to ChatPane, room reflection (`multi.js:1280`) and dashboard recipients (`DashboardStore.js:1161`), and would split the human in two.
2. **Add a `user-sink` client role to the MCP socket.** A client that initializes with `role:'user-sink'` receives every message an instance delivers to `user`, as a push. The terminal ChatPane path is unchanged — the sink is an additional delivery, not a replacement.
3. **Add a `user_reply` method on the sink connection.** It sends FIPA from `{id:'user'}` to the named agent on the given `conversationId`, through the same `FIPAHub.send` path ChatAgent uses. To the agent, a phone reply is indistinguishable from the owner typing in ChatPane.
4. **Add an agent-facing `notify_user` tool**: `{ text, re, urgency, expectsReply }`. A thin wrapper over `_sendFipaMessage(to:'user')` that puts `re` (one line: what the human asked / what this answers), `urgency` and `expectsReply` in `_meta`. `re` closes the gap in Context §5 — the agent knows what it is answering; nothing else does. Plain `to:'user'` sends still reach the sink at default urgency.
5. **One gateway daemon per box** (`bukowski-gateway`) attaches as `user-sink` to every local instance, owns phone delivery, persistence and reply routing. The phone talks only to the gateway. The gateway lives in **its own repo**; bukowski owns only the sink protocol (Phase 0). The Android app is a separate repo too.
6. **The gateway is reachable only over the tailnet**, with per-device pairing tokens. Never bound to `0.0.0.0`, never exposed publicly.

## Design

### Sink push (instance → gateway)

Emitted on the sink socket whenever a message to `user` is delivered (same point FIPAHub records it in ConversationManager):

```json
{"jsonrpc":"2.0","method":"notifications/user/message","params":{
  "conversationId":"…","messageId":"…","performative":"inform",
  "from":"claude-azra-agent-2","instance":{"host":"azra-agent","sessionId":"…","sessionName":"azra-agent","cwd":"/home/x/projects/azra-agent"},
  "agentName":"…","text":"…","re":"…","urgency":"answer","expectsReply":true,"ts":1797000000000}}
```

`re`/`urgency`/`expectsReply` are absent for plain `to:'user'` sends (gateway defaults: `urgency:"answer"`, `expectsReply:false`).

### Reply (gateway → instance)

```json
{"jsonrpc":"2.0","id":7,"method":"user_reply","params":{"to":"claude-azra-agent-2","conversationId":"…","inReplyTo":"…","text":"…","via":"phone"}}
```

Runs `FIPAHub.send` as `{id:'user'}` → normal delivery (channel push / PTY inject / Stop hook). `via:"phone"` lands in `_meta` so ChatPane can mark it; the reply is also recorded in ConversationManager so the terminal shows the full exchange.

### Urgency tiers (firehose control)

| urgency | phone behaviour |
|---|---|
| `fyi` | no notification; batched into a periodic digest |
| `answer` (default) | notification; tap to read / listen |
| `blocking` | high-priority notification; auto-read aloud in drive mode |

Gateway enforces per-agent rate limits (coalesce bursts into one notification), do-not-disturb windows, and a per-agent mute. The `notify_user` tool description tells agents to use it only for answers to the human and decisions that block on the human — never for status (status → events, per the existing surface rules).

### Gateway

- **Discovery:** watch `~/.bukowski/peers/*.json` (pid-keyed; `PeerRegistry`) → attach to `/tmp/bukowski-mcp-<pid>.sock` for each live instance; re-attach on respawn.
- **Store:** append-only log of messages + replies (SQLite or JSONL) under `~/.bukowski/gateway/`. Reply routing keys on `(sessionId, agent federatedId, conversationId)` — never the pid, which churns on every respawn. A reply for a down instance is queued and delivered on re-attach.
- **Phone API:** HTTP + WebSocket bound to the box's tailscale address only. Pairing: one-time code shown in the terminal → long-lived bearer token per device, revocable.
- **Context bundle per notification:** agent name + instance/repo (cwd basename), `re`, the message, and the last few turns of that `conversationId` from the gateway store.

### Phone

- **PoC:** a single web page served by the gateway (tailnet only), Web Speech API for TTS, a text box for replies. Proves the round trip with no app store.
- **App:** native Android. Notification channels per urgency; TTS via Android `TextToSpeech`; drive mode (auto-read `blocking`, voice reply). Replies via any text field, so Wispr Flow works as the keyboard with no integration.
- **Background wake:** Android kills idle sockets. Use a **self-hosted ntfy** server (UnifiedPush distributor) bound to the tailnet — no Google in the path. The push carries a **content-free payload** ("N new messages"); the app fetches content from the gateway over the tailnet.

## Rollout

- **Phase 0 — protocol in bukowski.** `user-sink` role, `notifications/user/message` push, `user_reply` method, `notify_user` tool. Test with a CLI sink (`scripts/user-sink.js`: prints pushes, replies from stdin). With no sink attached, behaviour is unchanged → fleet-safe. Needs fleet restart to go live (stale-code gotcha, tip-5).
- **Phase 1 — gateway + web PoC** (gateway repo). Multi-instance discovery, store, tailnet-bound API, pairing, the web page with TTS. Owner can receive and reply from the phone browser.
- **Phase 2 — Android app** (app repo). Native notifications, TTS, drive mode, DND; ntfy wake.
- **Phase 3 — reliability + remote.** Offline queue on the phone; remote instances (netcup) via a gateway on that box or relay through federation.

## Consequences

Positive:
- One human, reachable from every instance; agents learn no new address (`user` stays).
- Replies reuse the proven delivery path (channel push / PTY inject / Stop hook) — no new delivery code into agents.
- `re` gives every answer its question — the context the owner is missing today.
- Opt-in by construction: no sink attached = today's behaviour.

Negative / risks:
- **New network surface.** The gateway puts agent traffic (repo content, secrets agents may echo) on a phone. Mitigated by tailnet-only bind, device tokens, content-free push. Note the MCP socket it attaches to is already `0666` unauthenticated on the box; the gateway adds no new local exposure but does add a remote one.
- **Agents must adopt `notify_user` / `re`.** Without `re` the context is weaker (falls back to the thread). Mitigated by the tool description and the system-prompt surface list.
- **Firehose risk.** If agents over-use it, the phone becomes the new wall of text. Urgency tiers, rate limits and the "answers and blockers only" rule are load-bearing.
- **Per-box gateway** until Phase 3 — remote instances are not covered at first. Today all instances but netcup are on one box (single-box topology).

Side finding: `deliverFipaToLocal` also calls `queueMessage('user', …)`, so `messageQueues['user']` silently fills to its 100 cap and is never drained (`multi.js:884-888`). Harmless today; the sink makes it obsolete — drop it in Phase 0.

## Alternatives considered

- **New `human-1` seat via `initialize {agentType:'human'}`.** Works today with zero bukowski code (`MCPServer.js:477-482` + `register_agent` alias). Rejected as the design: a second human principal that ChatPane, rooms and dashboard don't know; agents must learn a new address; seat ids churn with the pid.
- **Gateway as a raw federation peer** (speak `hello`/`roster`/`forward` on `/tmp/bukowski-fed-*.sock`). Rejected: re-implements an undocumented internal wire format, and inbound forwards only route to local panes/seats/rooms (`multi.js:1201-1226`).
- **Events (`event_publish` to `human:*`).** Rejected: 4 KB cap, no reply semantics, and events are not relayed past one hop (`multi.js:1305-1309`).
- **Hosted bot (Telegram/Slack).** Fastest to a working phone UI. Rejected as primary: puts all agent traffic on a third-party server; remains a possible Phase-1 shortcut if the owner accepts that.

## Resolved (owner, 2026-12-11)

1. Push wake: **self-hosted ntfy**, not FCM.
2. Phone replies **echo into ChatPane**, marked `via:phone`.
3. Gateway: **own repo**; bukowski carries only the sink protocol.
4. Remote instances (netcup): **later** (Phase 3).

## Open question

5. **Voice as an address (`to:'voice'`)?** Proposed answer: no — voice is how a message is delivered, not who it goes to. A separate address would split the human again (same objection as `human-1`), and the agent can't know whether the owner is driving; the phone's mode decides that. Instead, add an optional `spoken` field to `notify_user`: a short, speech-friendly version of `text` (no code blocks, paths or markdown, which read terribly aloud). The phone reads `spoken` if present, else a stripped `text`.
