#!/usr/bin/env node
// Regression: a FIPA message carries its receiver federated, like its sender
// (bug-33).
//
// MCPServer canonicalizes a send to claude-<host>-2 down to the local
// claude-2, and the room reflector fans out to local ids, so the recipient
// read receiver "claude-2": a name every box has. Routing must still use the
// local id; only the message's own receiver is stamped.
//
// In-process, same harness as smoke 34.

'use strict';

const path = require('path');
const assert = require('assert');

const REPO = path.resolve(__dirname, '..', '..');
const { IPCHub } = require(path.join(REPO, 'src', 'ipc', 'IPCHub'));
const { FIPAHub } = require(path.join(REPO, 'src', 'acl', 'FIPAHub'));

const HOST = 'testbox';
const FED = { 'claude-1': `claude-${HOST}-1`, 'claude-2': `claude-${HOST}-2` };

const agents = new Map([
  ['claude-1', { id: 'claude-1', name: 'Claude', type: 'claude' }],
  ['claude-2', { id: 'claude-2', name: 'Claude', type: 'claude' }],
  ['chat-room', { id: 'chat-room', name: 'Room', type: 'chat' }],
]);
const session = {
  id: 'smoke-receiver-identity', agents,
  getAgent: (id) => agents.get(id) || null,
  getAllAgents: () => [...agents.values()],
};
const ipcHub = new IPCHub(session, '/tmp/bukowski-smoke-receiver-identity');
const local = [];
const forwarded = [];
ipcHub.agentSockets.set('claude-2', { write() {} });
ipcHub.agentSockets.set('chat-room', { write() {} });
ipcHub.deliverToSocket = (_s, m) => local.push(m);
ipcHub.attachFederation({
  resolveRemote: (id) => (id === 'claude-elsewhere-1' ? { via: 'elsewhere' } : null),
  forwardIpcMessage: (m) => { forwarded.push(m); return true; },
  federateSenderId: (id) => FED[id] || id,
});
const fipaHub = new FIPAHub(ipcHub);
const receiverOf = (m) => m?.payload?._fipaMessage?.receiver;

// The reported case: a local recipient, addressed (or canonicalized) bare.
fipaHub.inform('claude-1', 'claude-2', 'local hop');
assert.strictEqual(local.length, 1, 'local recipient still delivered locally');
assert.strictEqual(local[0].to, 'claude-2', 'IPC routes on the local id');
assert.strictEqual(receiverOf(local[0]).name, `claude-${HOST}-2`,
  `delivered receiver federated, got ${receiverOf(local[0]).name}`);
const conv = fipaHub.conversations.getConversation(local[0].payload._fipaMessage.conversationId);
assert.ok(!conv.getSummary().participants.includes('claude-2'), 'index holds no bare receiver');

// A remote recipient is already federated: unchanged, still forwarded.
fipaHub.inform('claude-1', 'claude-elsewhere-1', 'remote hop');
assert.strictEqual(forwarded.length, 1, 'remote recipient forwarded');
assert.strictEqual(receiverOf(forwarded[0]).name, 'claude-elsewhere-1', 'remote receiver untouched');

// Rooms and the human are not federatable: their ids stand (the room
// reflector and the ChatPane match on them).
fipaHub.inform('claude-1', 'chat-room', 'to the room');
assert.strictEqual(receiverOf(local[1]).name, 'chat-room', 'room id untouched');
const sent = [];
fipaHub.on('fipa:sent', ({ message }) => sent.push(message));
fipaHub.inform('claude-1', 'user', 'to the human');
assert.strictEqual(sent.at(-1).receiver.name, 'user', 'user untouched');

// Multi-receiver: each routed on its local id, each stamped.
const before = local.length;
fipaHub.inform('claude-1', ['claude-2', 'chat-room'], 'both');
const both = local.slice(before);
assert.deepStrictEqual(both.map((m) => m.to), ['claude-2', 'chat-room'], 'multi routes on local ids');
assert.deepStrictEqual(receiverOf(both[0]).map((r) => r.name), [`claude-${HOST}-2`, 'chat-room'],
  'multi receivers stamped per name');

console.log('OK: receiver-identity smoke passed');
process.exit(0);
