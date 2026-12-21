// src/mcp/Hints.js - Actionable hints on MCP tool replies (ADR 0004)
//
// One engine, a table of rules. Per agent it keeps a set of facts learned
// from that agent's tool calls; a rule fires when its condition holds and its
// `done` does not, and a fired hint stays quiet for COOLDOWN calls of that
// agent. Agents are keyed by their CLI session (ADR 0003), else by seat.
// State is in memory: after a restart a hint may show once more.

const COOLDOWN = 25;

/**
 * Rule: { code, tools: string[]|null (null = every tool), when(ctx) -> bool,
 *         learn?(ctx, facts), done?(facts) -> bool, hint: {tool, message} }
 * ctx = { tool, args, result, facts }
 */
const RULES = [
  {
    code: 'alias_unset',
    tools: ['whoami'],
    when: ({ result }) => !!result.id && !(result.aliases?.length),
    hint: {
      tool: 'register_agent',
      message: 'Claim a memorable alias with register_agent({type, alias}) so other agents can tell you apart and reach you across seat changes.',
    },
  },
];

class HintEngine {
  constructor({ rules = RULES, cooldown = COOLDOWN } = {}) {
    this.rules = rules;
    this.cooldown = cooldown;
    this.agents = new Map(); // key -> { calls, facts:Set, shownAt:Map<code, call> }
  }

  _state(key) {
    let s = this.agents.get(key);
    if (!s) this.agents.set(key, (s = { calls: 0, facts: new Set(), shownAt: new Map() }));
    return s;
  }

  /**
   * Learn from one tool call and attach `hints` to the result when a rule
   * fires. Only plain-object results get hints; existing fields are kept.
   * @returns the result (same object, or a copy with `hints`)
   */
  apply(key, tool, args, result) {
    const s = this._state(key);
    s.calls++;
    const isObj = result && typeof result === 'object' && !Array.isArray(result);
    const ctx = { tool, args: args || {}, result: isObj ? result : {}, facts: s.facts };
    const hints = [];
    for (const r of this.rules) {
      if (r.tools && !r.tools.includes(tool)) continue;
      r.learn?.(ctx, s.facts);
      if (!isObj || r.done?.(s.facts) || !r.when(ctx)) continue;
      const last = s.shownAt.get(r.code);
      if (last !== undefined && s.calls - last < this.cooldown) continue;
      s.shownAt.set(r.code, s.calls);
      hints.push({ code: r.code, tool: r.hint.tool ?? null, message: r.hint.message });
    }
    return hints.length ? { ...result, hints: [...(result.hints || []), ...hints] } : result;
  }
}

module.exports = { HintEngine, RULES, COOLDOWN };
