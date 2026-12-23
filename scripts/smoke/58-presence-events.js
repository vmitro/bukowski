#!/usr/bin/env node
// Presence events (todo-2): agent:<id>:presence up/down, derived from the
// roster this instance sees, injected locally and never forwarded.
//
// Pure/fast: real EventBus, a hand-fed roster.

'use strict';

const assert = require('assert');
const { EventBus } = require('../../src/events/EventBus');
const { createPresence } = require('../../src/events/presence');

const bus = new EventBus({ host: 'box' });
let roster = [];
const presence = createPresence({ bus, host: 'box', list: () => roster });

let forwarded = 0;
bus.on('published', () => { forwarded++; });
const woken = [];
bus.on('wake', ({ agentId }) => woken.push(agentId));

bus.subscribe('watcher', 'agent:*:presence');

// Boot: agents already present are announced once.
roster = [
  { id: 'claude-azra-1', type: 'claude', kind: 'pane', via: 'azra' },
  { id: 'codex-azra-1', type: 'codex', kind: 'pane', via: 'azra' },
];
assert.strictEqual(presence.refresh(), 2, 'two agents come up');
let evs = bus.poll('watcher').events;
assert.deepStrictEqual(evs.map((e) => [e.topic, e.payload.state]), [
  ['agent:claude-azra-1:presence', 'up'],
  ['agent:codex-azra-1:presence', 'up'],
]);
assert.strictEqual(evs[0].payload.via, 'azra', 'payload carries where it runs');
assert.deepStrictEqual(woken, ['watcher'], 'subscriber is woken once for the burst');
console.log('OK: boot announces the roster once, through the wake path');

// No change, no events.
assert.strictEqual(presence.refresh(), 0, 'a repeat refresh is silent');
assert.strictEqual(bus.poll('watcher').events.length, 0);
console.log('OK: an unchanged roster publishes nothing');

// A peer link drops: its agents go down.
roster = [{ id: 'claude-azra-1', type: 'claude', kind: 'pane', via: 'azra' }];
assert.strictEqual(presence.refresh(), 1);
evs = bus.poll('watcher').events;
assert.deepStrictEqual(evs.map((e) => [e.topic, e.payload.state, e.payload.type]), [
  ['agent:codex-azra-1:presence', 'down', 'codex'],
]);
console.log('OK: an agent leaving the roster publishes down with its last facts');

// It comes back.
roster.push({ id: 'codex-azra-1', type: 'codex', kind: 'pane', via: 'azra' });
presence.refresh();
evs = bus.poll('watcher').events;
assert.deepStrictEqual(evs.map((e) => e.payload.state), ['up']);
console.log('OK: a returning agent publishes up again');

// Late joiner sees the current state in the retained backlog.
const sub = bus.subscribe('late', 'agent:codex-azra-1:presence');
const backlog = (sub.retained || sub.backlog || []).map((e) => e.payload.state);
assert.strictEqual(backlog[backlog.length - 1], 'up', 'last retained presence is the current one');
console.log('OK: a late subscriber reads current presence from the backlog');

// Never forwarded to the federation.
assert.strictEqual(forwarded, 0, 'presence is local-only');
console.log('OK: presence is never forwarded');

// A broken list() or an unpublishable id does not throw.
const bad = createPresence({ bus, host: 'box', list: () => { throw new Error('boom'); } });
assert.strictEqual(bad.refresh(), 0);
roster = [{ id: 'has space', type: 'claude' }];
presence.refresh();
console.log('OK: a broken roster or bad id is skipped, not thrown');

console.log('\nOK: 0 failed');
