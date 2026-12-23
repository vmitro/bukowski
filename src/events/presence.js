// src/events/presence.js - agent:<id>:presence events, derived from the roster.
//
// Agents kept learning that a peer had gone by messaging it and getting
// "Unknown agent", or that it had come back by polling list_agents. The join
// and leave facts already exist (session agent:added/removed, federation
// roster deltas, a dropped peer link); this turns them into coordination
// events, so an agent can event_subscribe "agent:*:presence" and be woken
// through the bus's normal wake path instead of polling (todo-2).
//
// Each instance DERIVES presence from its own view of the roster and injects
// the events locally, never forwarding them:
//   - a dead instance cannot publish its own "down"; its peers notice the
//     dropped link and say it for it
//   - an instance that boots restores its agents before federation is wired;
//     a diff against the roster it can see does not depend on that order
//   - a full mesh forwarding every instance's view would deliver each fact
//     once per instance
// The cost is that presence is "as this instance sees it": an agent behind a
// dropped link is "down" here even if it runs fine elsewhere. That is exactly
// what matters to a subscriber on this instance: it cannot reach it.

'use strict';

/**
 * @param {object} opts
 * @param {import('./EventBus').EventBus} opts.bus
 * @param {string} opts.host  this instance's host tag (the events' origin)
 * @param {() => Array<{id: string, type?: string, kind?: string, via?: string}>} opts.list
 *   every agent this instance can reach right now, keyed by federated id
 * @returns {{refresh: () => number, live: () => Map}}
 */
function createPresence({ bus, host, list }) {
  const live = new Map();  // federated id -> { type, kind, via }

  const publish = (id, state, info) => {
    try {
      bus.injectRemote({
        topic: `agent:${id}:presence`,
        payload: { state, type: info.type || null, kind: info.kind || null, via: info.via || null },
        actor: host,
        host,
        ts: Date.now(),
      });
    } catch { /* an id the topic grammar refuses just has no presence */ }
  };

  /** Diff the roster against the last one seen; publish the changes. */
  const refresh = () => {
    let now;
    try { now = new Map(list().filter((a) => a && a.id).map((a) => [a.id, a])); }
    catch { return 0; }
    let changes = 0;
    for (const [id, info] of now) {
      if (live.has(id)) continue;
      live.set(id, info);
      publish(id, 'up', info);
      changes++;
    }
    for (const [id, info] of Array.from(live)) {
      if (now.has(id)) continue;
      live.delete(id);
      publish(id, 'down', info);
      changes++;
    }
    return changes;
  };

  return { refresh, live: () => live };
}

module.exports = { createPresence };
