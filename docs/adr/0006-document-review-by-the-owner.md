# ADR 0006 — Documents go to the owner for review through the phone app

- Status: Accepted
- Date: 2026-12-28
- Deciders: owner (vmitro), curator `claude-bukowski-1`
- Grounding: owner request (conv `9d285f6f-5402-457d-b504-f96cc0238583`); `notify_user` (ADR 0002) at `src/mcp/MCPServer.js`; HedgeDoc whiteboard `azra-agent/ops/hedgedoc`

## Context

ADRs are the owner's main review loop. Agents write them, then ask for a read
through a chat message with a path or a HedgeDoc link. The owner reviews on the
phone, away from the terminal, and answers in free text. Nothing ties a
comment to the paragraph it is about, revisions arrive as new links with no
"what changed", and HedgeDoc's editor is hard to use on a phone.

HedgeDoc 1.x has no update API and no comments: `POST /new/<alias>` creates a
note, and nothing else is scriptable.

## Decision

1. **`submit_for_review` is a user tool** beside `notify_user`:
   `{title, markdown | path, kind: adr|plan|doc, summary?, conversationId?}`.
   It sends the owner one inform whose `meta.review` carries the whole
   Markdown (max 256 KiB) plus `kind`, `title` and `summary`. The text names
   the document, so every surface (ChatPane, speech) still shows something.
2. **HedgeDoc is a mirror, not a dependency.** With `BUKOWSKI_HEDGEDOC_URL` set,
   each submission is posted as its own note `<kind>-<slug>-<stamp>`, and the
   message carries its `url`. If HedgeDoc is unset or down, the review still
   goes out without a link. No HedgeDoc address lives in the repo.
3. **The app is where review happens.** The gateway keeps `meta.review`. Its
   page renders the Markdown. The owner taps a paragraph to comment on it,
   adds an optional overall note, and sends APPROVED, CHANGES REQUESTED or
   COMMENTS. An "Edit in HedgeDoc" link opens the mirror for larger edits.
   Drafts survive closing the app.
4. **The verdict is an ordinary reply.** It goes back as text over
   `user_reply` on the review's conversation, so any harness can read it. The
   first line is `REVIEW <VERDICT>: <title>`. Then come the overall note and
   numbered comments. Each comment carries its section (`§ Decision`), the
   quoted paragraph, and the remark. With a mirror, the gateway also posts the
   review as `<alias>-review-<stamp>` and appends that link.
5. **Revisions thread.** The agent resubmits with the same `conversationId`.
   The app marks the paragraphs that are new or changed against the previous
   submission in that thread, and says how many there are.

## Consequences

- An agent needs no review UI of its own and no knowledge of HedgeDoc. One
  call is enough, and the answer arrives where FIPA replies always arrive.
- Quoting is by text, not by position, so it survives the agent re-flowing
  the file. The block-level diff is coarse: an edit anywhere in a paragraph
  marks the whole paragraph.
- Each document sits in the gateway's history (capped at 2000 items) once per
  revision. That is fine at ADR sizes.
- HedgeDoc notes pile up, because 1.x cannot update or delete by API. Aliases
  carry a timestamp so they never collide.
- Instances run the code they started with, so the tool exists only after a
  restart (tip-5).
