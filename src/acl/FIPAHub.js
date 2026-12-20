// src/acl/FIPAHub.js - FIPA ACL integration with IPCHub
// Provides FIPA ACL messaging layer on top of existing Unix socket IPC

const { EventEmitter } = require('events');
const { FIPAMessage, AgentIdentifier, request, inform, queryIf, queryRef, cfp, subscribe, propose, agree, refuse } = require('./FIPAMessage');
const { Performatives, getSemantics, getExpectedResponses } = require('./FIPAPerformatives');
const { ConversationManager } = require('./ConversationManager');
const { structuredFormatter, naturalFormatter, minimalFormatter, parseLLMResponse } = require('./FIPAPromptFormatter');
const { States } = require('./FIPAProtocols');

/**
 * FIPA Hub
 *
 * Wraps IPCHub to provide FIPA ACL messaging semantics:
 * - Structured performative-based messages
 * - Conversation tracking and protocol state machines
 * - LLM-friendly message formatting
 * - Automatic response guidance
 *
 * Maintains backward compatibility with existing IAC envelope system.
 */
class FIPAHub extends EventEmitter {
  constructor(ipcHub, options = {}) {
    super();

    this.ipcHub = ipcHub;
    this.session = ipcHub.session;

    // Conversation tracking
    this.conversations = new ConversationManager({
      defaultTimeout: options.defaultTimeout || 30000,
      maxConversations: options.maxConversations || 1000,
      formatter: options.formatter || structuredFormatter,
      agents: this.session.agents,
    });

    // Message formatter for LLM output
    this.formatter = new (require('./FIPAPromptFormatter').FIPAPromptFormatter)({
        style: 'structured',
        includeProtocol: true,
        includeGuidance: true,
        includeConversationContext: true,
        agents: this.session.agents,
    });


    // Pending FIPA requests (by message ID)
    this.pendingFIPA = new Map();

    // Subscribe to IPC messages
    this._setupIPCListeners();

    // Forward conversation events
    this._setupConversationListeners();
  }

  /**
   * Setup listeners for incoming IPC messages
   * @private
   */
  _setupIPCListeners() {
    this.ipcHub.on('message', (iacMessage) => {
      // Check if this is a FIPA ACL message
      if (this._isFIPAMessage(iacMessage)) {
        this._handleFIPAMessage(iacMessage);
      }
    });

    this.ipcHub.on('agent:connected', (agentId) => {
      this.emit('agent:connected', agentId);
    });

    this.ipcHub.on('agent:disconnected', (agentId) => {
      this.emit('agent:disconnected', agentId);
    });
  }

  /**
   * Setup conversation event forwarding
   * @private
   */
  _setupConversationListeners() {
    this.conversations.on('conversation:started', (conv) => {
      this.emit('conversation:started', conv);
    });

    this.conversations.on('conversation:completed', (conv) => {
      this.emit('conversation:completed', conv);
    });

    this.conversations.on('message:received', ({ message, conversation }) => {
      this.emit('fipa:message', { message, conversation });
    });
  }

  /**
   * Check if an IPC message is a FIPA ACL message
   * @private
   */
  _isFIPAMessage(message) {
    return (
      message.payload?.performative ||
      message.payload?._fipa === true ||
      message.method?.startsWith('fipa:')
    );
  }

  /**
   * Handle incoming FIPA message
   * @private
   */
  _handleFIPAMessage(iacMessage) {
    try {
      // Extract FIPA message from IPC payload
      const fipaData = iacMessage.payload._fipaMessage || iacMessage.payload;

      // Reconstruct FIPAMessage
      const fipaMessage = FIPAMessage.fromJSON({
        performative: fipaData.performative,
        sender: fipaData.sender || iacMessage.from,
        receiver: fipaData.receiver || iacMessage.to,
        content: fipaData.content,
        language: fipaData.language,
        encoding: fipaData.encoding,
        ontology: fipaData.ontology,
        protocol: fipaData.protocol,
        conversationId: fipaData.conversationId || iacMessage.id,
        replyWith: fipaData.replyWith,
        inReplyTo: fipaData.inReplyTo || iacMessage.replyTo,
        replyBy: fipaData.replyBy,
        _id: fipaData._id || iacMessage.id,
        _timestamp: fipaData._timestamp || iacMessage.timestamp,
      });

      // Route to conversation manager
      const conversation = this.conversations.handleMessage(fipaMessage);

      // Check for pending requests to resolve
      if (fipaMessage.inReplyTo && this.pendingFIPA.has(fipaMessage.inReplyTo)) {
        const pending = this.pendingFIPA.get(fipaMessage.inReplyTo);
        clearTimeout(pending.timeout);
        pending.resolve(fipaMessage);
        this.pendingFIPA.delete(fipaMessage.inReplyTo);
      }

      // Emit for external handling
      this.emit('fipa:received', { message: fipaMessage, conversation });

    } catch (err) {
      this.emit('error', err);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // FIPA ACL Message Sending
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Send a FIPA ACL message
   * @param {FIPAMessage} message
   * @returns {Promise<FIPAMessage|null>} - Response if expecting one
   */
  async send(message) {
    // Stamp the sender into its federated form before ANYTHING reads it: the
    // formatter, the IPC payload's _fipaMessage, and the conversation index
    // all take the name as it stands right here.
    //
    // IPCHub rewrote it too, but only on the federation-handoff branch
    // (IPCHub.js:197-226) — so a same-instance delivery arrived carrying a
    // bare seat ordinal, and the index recorded one on EVERY hop, since it is
    // written before routing. A bare ordinal is correct inside its own
    // instance, which is why there was no local victim; the harm is that the
    // string travels. A peer reading it resolves local-wins against its own
    // seat of that number, so one seat could also appear twice in its own
    // thread, bare from its send and federated from the inbound copy (bug-32).
    //
    // The IPC-level `from` stays LOCAL below: IPCHub routes and skips
    // broadcast echoes by local id, and its handoff branch federates `from`
    // itself for the wire.
    const localSender = message.sender?.name;
    const federatedSender = this._federatedSender(localSender);
    if (federatedSender && federatedSender !== localSender) {
      message.sender.name = federatedSender;
    }

    // Routing takes the receiver names as addressed (IPCHub routes on the
    // local id); the message itself carries them federated, like the sender.
    // A send to claude-<host>-1 is canonicalized to the local claude-1 before
    // it gets here, and the room reflector fans out to local ids, so the
    // recipient read receiver "claude-1", a name every box has (bug-33).
    const receivers = Array.isArray(message.receiver)
      ? message.receiver.map(r => r.name)
      : [message.receiver.name];
    for (const r of [].concat(message.receiver)) {
      const federated = this._federatedSender(r?.name);
      if (federated && federated !== r.name) r.name = federated;
    }

    // Format for LLM consumption
    const formatted = this.formatter.format(message);

    // Create IPC payload
    const payload = {
      _fipa: true,
      _fipaMessage: message.toJSON(),
      _formatted: formatted,
      // Include content at top level for backward compatibility
      ...message.content,
    };

    // Track outgoing message in conversation (for chat display)
    // This creates or updates the conversation and emits message:received
    const conversation = this.conversations.handleMessage(message);

    // Determine if we should wait for response
    const expectsResponse = message.expectsResponse();

    if (receivers.length === 1) {
      // Single recipient
      if (expectsResponse) {
        return this._sendAndWait(message, payload, receivers[0], conversation, localSender);
      } else {
        this.ipcHub.send(
          localSender,
          receivers[0],
          `fipa:${message.performative}`,
          payload,
          this._getSummary(message)
        );
        // Emit for MCP message queue (external agents)
        this.emit('fipa:sent', { message, to: receivers[0], conversation });
        return null;
      }
    } else {
      // Broadcast to multiple recipients
      for (const receiver of receivers) {
        this.ipcHub.send(
          localSender,
          receiver,
          `fipa:${message.performative}`,
          payload,
          this._getSummary(message)
        );
        // Emit for MCP message queue (external agents)
        this.emit('fipa:sent', { message, to: receiver, conversation });
      }
      return null;
    }
  }

  /**
   * Send message and wait for response
   * @private
   */
  _sendAndWait(message, payload, to, conversation, localSender = message.sender?.name) {
    const timeout = message.replyBy
      ? message.replyBy - Date.now()
      : 30000;

    // Emit for MCP message queue and PTY injection
    this.emit('fipa:sent', { message, to, conversation });

    return new Promise((resolve) => {
      const timeoutHandle = setTimeout(() => {
        this.pendingFIPA.delete(message.replyWith || message._id);
        // Don't reject - just resolve with null and emit timeout event
        this.emit('timeout', { message, to });
        resolve(null);
      }, timeout);

      const waitId = message.replyWith || message._id;
      this.pendingFIPA.set(waitId, {
        resolve,
        reject: () => {}, // No-op reject to avoid crashes
        timeout: timeoutHandle,
        message,
      });

      this.ipcHub.send(
        localSender,
        to,
        `fipa:${message.performative}`,
        payload,
        this._getSummary(message)
      );
    });
  }

  /**
   * A local agent id in its federated form (claude-1 -> claude-<host>-1).
   * Returns the id unchanged when there is no federation attached, when the
   * sender is not one of our federatable agents ('user', 'system', a chat
   * room), or when it is already federated — the router handles all three.
   * Same router IPCHub uses for the wire hop, so both paths agree on the name.
   * @private
   */
  _federatedSender(localId) {
    if (!localId) return localId;
    const router = this.ipcHub?.federation;
    if (typeof router?.federateSenderId !== 'function') return localId;
    try {
      // Called on the router so a method-style one keeps its receiver.
      return router.federateSenderId(localId) || localId;
    } catch {
      return localId;  // advisory: never fail a send over a naming lookup
    }
  }

  /**
   * Get summary for IAC envelope
   * @private
   */
  _getSummary(message) {
    const summaries = {
      [Performatives.REQUEST]: 'request that you perform an action',
      [Performatives.INFORM]: 'share information with you',
      [Performatives.QUERY_IF]: 'ask you a yes/no question',
      [Performatives.QUERY_REF]: 'ask you for specific information',
      [Performatives.CFP]: 'call for proposals on a task',
      [Performatives.PROPOSE]: 'submit a proposal',
      [Performatives.AGREE]: 'confirm they will do what you asked',
      [Performatives.REFUSE]: 'decline your request',
      [Performatives.SUBSCRIBE]: 'subscribe to notifications',
      [Performatives.FAILURE]: 'report that an action failed',
    };

    return summaries[message.performative] || `send a ${message.performative} message`;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Convenience Methods - Common FIPA Patterns
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Normalize a `to` argument into an AgentIdentifier or array of them.
   * Each convenience method accepts either a single id string or an array
   * of id strings — passing an array produces a single multi-receiver
   * FIPAMessage (the chat pane renders it once with `@{a, b, c}` instead
   * of one duplicate per recipient).
   * @private
   */
  _toReceiver(to) {
    return Array.isArray(to)
      ? to.map(id => new AgentIdentifier(id))
      : new AgentIdentifier(to);
  }

  /**
   * Send a REQUEST message
   * @param {string} from - Sender agent ID
   * @param {string} to - Receiver agent ID
   * @param {string|Object} action - Action to request
   * @param {Object} [options]
   * @returns {Promise<FIPAMessage>}
   */
  async request(from, to, action, options = {}) {
    const message = request(
      new AgentIdentifier(from),
      this._toReceiver(to),
      action,
      options
    );
    return this.send(message);
  }

  /**
   * Send an INFORM message
   * @param {string} from
   * @param {string} to
   * @param {*} information
   * @param {Object} [options]
   */
  async inform(from, to, information, options = {}) {
    const message = inform(
      new AgentIdentifier(from),
      this._toReceiver(to),
      information,
      options
    );
    return this.send(message);
  }

  /**
   * Send a QUERY-IF message (yes/no question)
   * @param {string} from
   * @param {string} to
   * @param {string} question
   * @param {Object} [options]
   * @returns {Promise<FIPAMessage>}
   */
  async queryIf(from, to, question, options = {}) {
    const message = queryIf(
      new AgentIdentifier(from),
      this._toReceiver(to),
      question,
      options
    );
    return this.send(message);
  }

  /**
   * Send a QUERY-REF message (ask for value)
   * @param {string} from
   * @param {string} to
   * @param {string} reference
   * @param {Object} [options]
   * @returns {Promise<FIPAMessage>}
   */
  async queryRef(from, to, reference, options = {}) {
    const message = queryRef(
      new AgentIdentifier(from),
      this._toReceiver(to),
      reference,
      options
    );
    return this.send(message);
  }

  /**
   * Send a CFP (Call For Proposals) to multiple agents
   * @param {string} from
   * @param {string[]} to - Array of potential bidders
   * @param {Object} task - Task specification
   * @param {number} [deadline] - Response deadline (ms from now)
   * @param {Object} [options]
   */
  async cfp(from, to, task, deadline = 30000, options = {}) {
    const message = cfp(
      new AgentIdentifier(from),
      to.map(id => new AgentIdentifier(id)),
      task,
      Date.now() + deadline,
      options
    );
    return this.send(message);
  }

  /**
   * Send a SUBSCRIBE message
   * @param {string} from
   * @param {string} to
   * @param {Object} subscription - What to subscribe to
   * @param {Object} [options]
   * @returns {Promise<FIPAMessage>}
   */
  async subscribe(from, to, subscription, options = {}) {
    const message = subscribe(
      new AgentIdentifier(from),
      this._toReceiver(to),
      subscription,
      options
    );
    return this.send(message);
  }

  /**
   * Send a PROPOSE message (response to CFP)
   * @param {string} from
   * @param {string} to
   * @param {*} proposal
   * @param {Object} [options]
   */
  async propose(from, to, proposal, options = {}) {
    const message = propose(
      new AgentIdentifier(from),
      this._toReceiver(to),
      proposal,
      options
    );
    return this.send(message);
  }

  /**
   * Send an AGREE message (accept a request)
   * @param {string} from
   * @param {string} to
   * @param {*} [content] - Optional confirmation content
   * @param {Object} [options]
   */
  async agree(from, to, content = {}, options = {}) {
    const message = agree(
      new AgentIdentifier(from),
      this._toReceiver(to),
      content,
      options
    );
    return this.send(message);
  }

  /**
   * Send a REFUSE message (decline a request)
   * @param {string} from
   * @param {string} to
   * @param {string} reason
   * @param {Object} [options]
   */
  async refuse(from, to, reason, options = {}) {
    const message = refuse(
      new AgentIdentifier(from),
      this._toReceiver(to),
      reason,
      options
    );
    return this.send(message);
  }

  /**
   * Respond to a FIPA message
   * @param {FIPAMessage} originalMessage - The message to respond to
   * @param {string} performative - Response performative
   * @param {*} content - Response content
   * @param {string} senderId - ID of responding agent
   */
  async respond(originalMessage, performative, content, senderId) {
    const response = originalMessage.createReply(
      performative,
      content,
      new AgentIdentifier(senderId)
    );
    return this.send(response);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Conversation and State Management
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Get pending messages for an agent
   * @param {string} agentId
   * @returns {Object[]}
   */
  getPendingFor(agentId) {
    return this.conversations.getPendingFor(agentId);
  }

  /**
   * Get active conversations for an agent
   * @param {string} agentId
   * @returns {Conversation[]}
   */
  getActiveConversationsFor(agentId) {
    return this.conversations.getActiveConversationsFor(agentId);
  }

  /**
   * Get conversation by ID
   * @param {string} conversationId
   * @returns {Conversation|null}
   */
  getConversation(conversationId) {
    return this.conversations.getConversation(conversationId);
  }

  /**
   * Get conversation statistics
   * @returns {Object}
   */
  getStats() {
    return this.conversations.getStats();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Format for LLM Output
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Format a message for display to an LLM agent
   * @param {FIPAMessage} message
   * @param {Object} [context]
   * @returns {string}
   */
  formatForLLM(message, context = {}) {
    return this.formatter.format(message, context);
  }

  /**
   * Parse an LLM's response into a FIPA message
   * @param {string} llmResponse
   * @param {FIPAMessage} originalMessage
   * @returns {Object}
   */
  parseLLMResponse(llmResponse, originalMessage) {
    return parseLLMResponse(llmResponse, originalMessage);
  }

  /**
   * Set formatter style
   * @param {'structured'|'natural'|'minimal'} style
   */
  setFormatterStyle(style) {
    switch (style) {
      case 'natural':
        this.formatter = naturalFormatter;
        break;
      case 'minimal':
        this.formatter = minimalFormatter;
        break;
      case 'structured':
      default:
        this.formatter = structuredFormatter;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Lifecycle
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Fail any in-flight requests whose target lives on the now-gone host.
   * Called by the federation glue on peer:disconnected so the user doesn't
   * wait out the default 30s timeout for a peer that's already gone.
   * @param {string} host - the disconnected peer's host segment
   */
  failPendingForHost(host) {
    if (!host) return 0;
    const fedRe = /^[A-Za-z][A-Za-z0-9]*-([A-Za-z0-9_-]+)-\d+$/;
    let failed = 0;
    for (const [id, pending] of Array.from(this.pendingFIPA.entries())) {
      const target = pending.message?.receiver?.name || '';
      const m = fedRe.exec(target);
      if (!m || m[1] !== host) continue;
      clearTimeout(pending.timeout);
      this.pendingFIPA.delete(id);
      this.emit('peer_lost', { message: pending.message, host });
      try { pending.resolve(null); } catch { /* ignore */ }
      failed++;
    }
    return failed;
  }

  /**
   * Shutdown FIPA hub
   */
  shutdown() {
    // Clear pending requests
    for (const [id, pending] of this.pendingFIPA) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('FIPA hub shutdown'));
    }
    this.pendingFIPA.clear();

    // Shutdown conversation manager
    this.conversations.shutdown();

    this.removeAllListeners();
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Export everything needed for FIPA ACL usage
// ═══════════════════════════════════════════════════════════════════════════════

module.exports = {
  FIPAHub,
  // Re-export core components for convenience
  FIPAMessage,
  AgentIdentifier,
  Performatives,
  States,
  // Formatters
  structuredFormatter,
  naturalFormatter,
  minimalFormatter,
  // Utilities
  parseLLMResponse,
  getSemantics,
  getExpectedResponses,
};
