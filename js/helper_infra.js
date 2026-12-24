/**
 * Helper-strategy infrastructure for agent turns.
 *
 * Holds the registration and application machinery the helper strategies use but the agent
 * needs: the `HookSet` returned by `AgentBuilder#getHooks()`, the immutable contexts handed to
 * strategies at the two seams, the outcome of the model-response seam and the phases the two
 * seams run in. The pre-provided strategies live in `helper_strategies.js`; see DEVELOPING.md
 * for the strategy contract.
 *
 * @license BSD, see LICENSE.md.
 */

import {isPlainObject} from "./validation.js";

/**
 * Pieces of the error messages the helper-strategy layer throws, joined at the throw
 * site with the label of the offending strategy.
 *
 * @private
 */
const HELPER_STRATEGY_NOT_PLAIN_OBJECT = " must be a plain object.";
const HELPER_HOOK_FUNCTION_START = "'s \"";
const HELPER_HOOK_FUNCTION_END = "\" must be a function.";
const HELPER_NEEDS_A = " needs a ";
const HELPER_METHOD = " method.";
const HELPER_NON_EMPTY_STRING_START = ": \"";
const HELPER_NON_EMPTY_STRING_END = "\" must be a non-empty string.";
const HELPER_REWRITE_NOT_PLAIN_OBJECT = " must be a plain object with content and/or toolCalls.";
const HELPER_CONTENT_TYPE = ": \"content\" must be a string or null.";
const HELPER_TOOLCALLS_TYPE = ": \"toolCalls\" must be an array of ToolCall.";
const HELPER_ANSWER_NOT_PLAIN_OBJECT = " must be a plain object with callId and text.";
const HELPER_UNKNOWN_CALL_ID_START = ": \"answer\" names unknown call id \"";
const HELPER_UNKNOWN_CALL_ID_END = "\".";
const HELPER_CHECKPOINT_SHAPE = " must be true or an object with a non-empty \"error\" string.";
const HELPER_ON_MODEL_RESPONSE_FAILED = " (onModelResponse) failed: ";
const HELPER_ON_TOOL_ROUND_FAILED = " (onToolRound) failed: ";

/**
 * Calculate the tool calls the turn may still answer.
 *
 * @private
 * @param {Optional<number>} turnMaxTools Most tool calls allowed in the turn, if any.
 * @param {TurnState} state State holding the count of tool calls answered.
 * @return {number} The remaining tool calls, or Infinity when there is no maximum.
 */
function calculateToolCallsRemaining(turnMaxTools, state) {
  if (turnMaxTools.getIsPresent()) {
    return Math.max(0, turnMaxTools.getValue() - state.getToolCallCount());
  } else {
    return Infinity;
  }
}

/**
 * Require a non-empty string from a hook return value.
 *
 * @private
 * @param {*} value The value to check.
 * @param {string} what What the value is, for the error message.
 * @param {string} label Label for error messages.
 * @return {string} The string.
 * @throws {Error} If the value is not a non-empty string.
 */
function requireHookString(value, what, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      [label, HELPER_NON_EMPTY_STRING_START, what, HELPER_NON_EMPTY_STRING_END]
        .join(""));
  }
  return value;
}

/**
 * Immutable snapshot of the turn budget handed to helper strategies.
 *
 * Taken when the context is built, so strategies see a consistent view of the turn even as
 * the round proceeds. `toolCallsRemaining` is Infinity when no cap is set.
 *
 * @private
 */
class HelperStrategyBudgetState {
  /**
   * @param {Optional<number>} turnMaxTools Most tool calls allowed in the turn, if any.
   * @param {TurnState} state State holding the counts of the turn.
   */
  constructor(turnMaxTools, state) {
    const self = this;
    /**
     * Tool calls the turn may still answer, or Infinity when there is no maximum.
     *
     * @private
     * @type {number}
     */
    self._toolCallsRemaining = calculateToolCallsRemaining(turnMaxTools, state);
    /**
     * Consecutive rounds in which every answered call failed.
     *
     * @private
     * @type {number}
     */
    self._failedRoundStreak = state.getFailedRounds();
    Object.freeze(self);
  }

  /**
   * Get the tool calls the turn may still answer.
   *
   * @return {number} The remaining tool calls, or Infinity when there is no maximum.
   */
  getToolCallsRemaining() {
    const self = this;
    return self._toolCallsRemaining;
  }

  /**
   * Get the running streak of all-failed rounds.
   *
   * @return {number} The streak length, 0 for no streak.
   */
  getFailedRoundStreak() {
    const self = this;
    return self._failedRoundStreak;
  }
}

/**
 * Collect the values returned by a hook into a flat list.
 *
 * A hook may return nothing (undefined/null), a single value or an array of values.
 *
 * @private
 * @param {*} value The value the strategy returned.
 * @return {Array<*>} The values to apply.
 */
function hookValues(value) {
  if (value === null || value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value.slice() : [value];
}

/**
 * Phases helper strategies run in, at each hook; later phases see the output of earlier ones.
 *
 * @private
 */
const PHASE_REWRITE = "repair";
const PHASE_ANSWER = "answer";
const PHASE_REPROMPT = "reprompt";
const PHASE_ADDITION = "addition";
const PHASE_CHECKPOINT = "checkpoint";

/**
 * Adder name per phase, used in error messages.
 *
 * @private
 */
const PHASE_ADDERS = Object.freeze({
  [PHASE_REWRITE]: "addRewriteStrategy",
  [PHASE_ANSWER]: "addAnswerStrategy",
  [PHASE_REPROMPT]: "addRepromptStrategy",
  [PHASE_ADDITION]: "addAdditionStrategy",
  [PHASE_CHECKPOINT]: "addCheckpointStrategy",
});

/**
 * Registration order of the phases at the model-response hook.
 *
 * @private
 */
const MODEL_RESPONSE_PHASES = Object.freeze([
  PHASE_REWRITE,
  PHASE_ANSWER,
  PHASE_REPROMPT,
  PHASE_ADDITION,
  PHASE_CHECKPOINT,
]);

/**
 * Registration order of the phases at the tool-round hook.
 *
 * @private
 */
const TOOL_ROUND_PHASES = Object.freeze([PHASE_ADDITION, PHASE_CHECKPOINT]);

/**
 * Stacks helper strategies for the agent to run at its two seams.
 *
 * Returned by AgentBuilder#getHooks. Each adder registers one strategy at one phase of one
 * hook; later phases see the output of earlier ones, at the model-response seam
 * in the order repair → answer → reprompt → addition → checkpoint, and at the tool-round seam in
 * the order addition → checkpoint. A strategy may implement just one of the two seams. See
 * DEVELOPING.md for the context and return contracts.
 *
 * @example
 * const hooks = agentBuilder.getHooks();
 * hooks
 *   .addRewriteStrategy(argumentRepair)
 *   .addRepromptStrategy(emptyReply)
 *   .addAdditionStrategy(allFailsNudge)
 *   .addCheckpointStrategy(stopOnFailedTurns);
 */
class HookSet {
  /**
   * Create an empty set of helper strategies.
   */
  constructor() {
    const self = this;
    /**
     * Registered strategies, in registration order, tagged with their phase and index.
     *
     * @private
     * @type {Array<Object>}
     */
    self._entries = [];
    /**
     * Number of strategies registered per phase, for error labels and getHelperStrategies.
     *
     * @private
     * @type {Object<string, number>}
     */
    self._counters = {};
  }

  /**
   * Register one strategy at one phase.
   *
   * @private
   * @param {string} phase Phase to register at.
   * @param {Array<string>} hooks Hook methods the strategy may implement; at least one must be
   *     present and every one present must be a function.
   * @param {Object} strategy The strategy to stack.
   * @return {HookSet} The set, for chaining.
   * @throws {Error} If the strategy is not an object with the required function methods.
   */
  _add(phase, hooks, strategy) {
    const self = this;
    const counters = self._counters;
    const counter = counters[phase];
    const index = counter === undefined ? 1 : counter + 1;
    self._counters[phase] = index;
    const label = `${PHASE_ADDERS[phase]} strategy ${index}`;
    if (!isPlainObject(strategy)) {
      throw new Error([label, HELPER_STRATEGY_NOT_PLAIN_OBJECT].join(""));
    }
    let present = 0;
    for (const hook of hooks) {
      const method = strategy[hook];
      if (method !== undefined && typeof method !== "function") {
        throw new Error(
          [label, HELPER_HOOK_FUNCTION_START, hook, HELPER_HOOK_FUNCTION_END].join(""));
      }
      if (typeof method === "function") {
        present += 1;
      }
    }
    if (present === 0) {
      const names = hooks.map((x) => `"${x}"`).join(" or ");
      throw new Error([label, HELPER_NEEDS_A, names, HELPER_METHOD].join(""));
    }
    self._entries.push(Object.freeze({phase, index, label, strategy}));
    return self;
  }

  /**
   * Stack a strategy which rewrites the reply or its tool calls (model-response seam).
   *
   * The strategy's `onModelResponse(context)` may return nothing, a rewrite object
   * `{content?, toolCalls?}`, or an array of them. See DEVELOPING.md.
   *
   * @param {Object} strategy The rewrite strategy to stack.
   * @return {HookSet} The set, for chaining.
   * @throws {Error} If the strategy is not an object with a function `onModelResponse`.
   */
  addRewriteStrategy(strategy) {
    const self = this;
    return self._add(PHASE_REWRITE, ["onModelResponse"], strategy);
  }

  /**
   * Stack a strategy which answers a tool call without running it (model-response seam).
   *
   * The strategy's `onModelResponse(context)` may return nothing, an answer object
   * `{callId, text}`, or an array of them (one per call it answers). See DEVELOPING.md.
   *
   * @param {Object} strategy The answer strategy to stack.
   * @return {HookSet} The set, for chaining.
   * @throws {Error} If the strategy is not an object with a function `onModelResponse`.
   */
  addAnswerStrategy(strategy) {
    const self = this;
    return self._add(PHASE_ANSWER, ["onModelResponse"], strategy);
  }

  /**
   * Stack a strategy which asks the model to try again (model-response seam).
   *
   * The strategy's `onModelResponse(context)` may return nothing, a message string to re-ask the
   * model with, or an array of them; the first non-empty message takes effect. The wrap-up
   * round ignores re-prompt strategies. See DEVELOPING.md.
   *
   * @param {Object} strategy The re-prompt strategy to stack.
   * @return {HookSet} The set, for chaining.
   * @throws {Error} If the strategy is not an object with a function `onModelResponse`.
   */
  addRepromptStrategy(strategy) {
    const self = this;
    return self._add(PHASE_REPROMPT, ["onModelResponse"], strategy);
  }

  /**
   * Stack a strategy which adds a transient user message (both seams).
   *
   * The strategy may implement `onModelResponse` (message added before tools run), `onToolRound`
   * (message added after the round, e.g. the all-failed-round nudge), or both; each returns
   * nothing, a message string or an array of message strings. The message never enters the
   * stored history. See DEVELOPING.md.
   *
   * @param {Object} strategy The addition strategy to stack.
   * @return {HookSet} The set, for chaining.
   * @throws {Error} If the strategy provides neither a function `onModelResponse` nor a function
   *     `onToolRound`.
   */
  addAdditionStrategy(strategy) {
    const self = this;
    return self._add(PHASE_ADDITION, ["onModelResponse", "onToolRound"], strategy);
  }

  /**
   * Stack a strategy which ends the turn as a resumable checkpoint (both seams).
   *
   * The strategy may implement `onModelResponse`, `onToolRound` or both; each returns nothing,
   * `true` (wrap up and resolve as a resumable checkpoint) or `{error: string}` (reject the
   * turn immediately with that error, without another model call). At most one checkpoint takes
   * effect per turn; the turn-max-tools limit wins a tie. See DEVELOPING.md.
   *
   * @param {Object} strategy The checkpoint strategy to stack.
   * @return {HookSet} The set, for chaining.
   * @throws {Error} If the strategy provides neither a function `onModelResponse` nor a function
   *     `onToolRound`.
   */
  addCheckpointStrategy(strategy) {
    const self = this;
    return self._add(PHASE_CHECKPOINT, ["onModelResponse", "onToolRound"], strategy);
  }

  /**
   * Get the strategies on the set, flattened across phases, in registration order per phase.
   *
   * @return {Array<Object>} A copy of the registered strategies.
   */
  getStrategies() {
    const self = this;
    return self._entries.map((x) => x.strategy);
  }

  /**
   * Get the entries registered on the set, frozen, in phase order.
   *
   * @private
   * @return {Array<Object>} Frozen entries.
   */
  _getEntries() {
    const self = this;
    return Object.freeze(self._entries.slice());
  }

  /**
   * Remove every strategy on the set.
   */
  clear() {
    const self = this;
    self._entries = [];
    self._counters = {};
  }
}

/**
 * Immutable context passed to helper strategies before the model's reply is logged or run.
 *
 * @private
 */
class HelperModelResponseContext {
  /**
   * @param {TurnState} state State of the turn.
   * @param {number} round Number of the round starting at 1.
   * @param {RoundPlan} plan Plan of the round.
   * @param {Optional<string>} content Reply text, if any.
   * @param {Array<ToolCall>} toolCalls Effective tool calls after earlier helper strategies ran.
   * @param {Optional<string>} finishReason Provider finish reason, if reported.
   * @param {Optional<number>} turnMaxTools Most tool calls allowed in the turn, if any.
   * @param {function(string): boolean} isLookup True when a tool is marked as a lookup.
   */
  constructor(state, round, plan, content, toolCalls, finishReason, turnMaxTools, isLookup) {
    const self = this;
    /**
     * Reply text, if any.
     *
     * @private
     * @type {Optional<string>}
     */
    self._content = content;
    /**
     * Effective tool calls for the round.
     *
     * @private
     * @type {Array<ToolCall>}
     */
    self._toolCalls = Object.freeze(toolCalls.slice());
    /**
     * Provider finish reason, if reported.
     *
     * @private
     * @type {Optional<string>}
     */
    self._finishReason = finishReason;
    /**
     * Plan of the round.
     *
     * @private
     * @type {RoundPlan}
     */
    self._plan = plan;
    /**
     * Number of the round starting at 1.
     *
     * @private
     * @type {number}
     */
    self._round = round;
    /**
     * Snapshot of the turn budget, taken when the context was built.
     *
     * @private
     * @type {HelperStrategyBudgetState}
     */
    self._budget = new HelperStrategyBudgetState(turnMaxTools, state);
    /**
     * Lookup probe for the tools on the turn.
     *
     * @private
     * @type {function(string): boolean}
     */
    self._isLookup = isLookup;
    /**
     * Per-turn mutable bag for helper strategies.
     *
     * @private
     * @type {Object}
     */
    self._state = state.getHelperState();
    /**
     * Frozen view of the lookup probe handed out to strategies.
     *
     * @private
     * @type {{isLookup: function(string): boolean}}
     */
    self._tools = Object.freeze({isLookup: self._isLookup});
    Object.freeze(self);
  }

  /**
   * Get the reply text.
   *
   * @return {Optional<string>} The content, empty if the model wrote none.
   */
  getContent() {
    const self = this;
    return self._content;
  }

  /**
   * Get the effective tool calls of the round.
   *
   * @return {Array<ToolCall>} The calls, possibly rewritten by earlier helper strategies.
   */
  getToolCalls() {
    const self = this;
    return self._toolCalls.slice();
  }

  /**
   * Get the provider finish reason.
   *
   * @return {Optional<string>} The finish reason, empty if the provider reported none.
   */
  getFinishReason() {
    const self = this;
    return self._finishReason;
  }

  /**
   * Get the plan of the round.
   *
   * @return {RoundPlan} The plan.
   */
  getPlan() {
    const self = this;
    return self._plan;
  }

  /**
   * Get the number of the round.
   *
   * @return {number} The round, starting at 1.
   */
  getRound() {
    const self = this;
    return self._round;
  }

  /**
   * Get a snapshot of the turn budget.
   *
   * `getToolCallsRemaining()` is Infinity when the turn has no cap.
   *
   * @return {HelperStrategyBudgetState} The snapshot taken when the context was built.
   */
  getBudget() {
    const self = this;
    return self._budget;
  }

  /**
   * Get the lookup probe for the tools on the turn.
   *
   * @return {Object} Frozen object with `isLookup(name): boolean`; unknown names are false.
   */
  getTools() {
    const self = this;
    return self._tools;
  }

  /**
   * Get the per-turn state bag.
   *
   * @return {Object} The mutable bag, fresh for this turn.
   */
  getState() {
    const self = this;
    return self._state;
  }
}

/**
 * Immutable context passed to helper strategies after a round of tool calls is answered.
 *
 * @private
 */
class HelperToolRoundContext {
  /**
   * @param {TurnState} state State of the turn.
   * @param {number} round Number of the round starting at 1.
   * @param {Array<Object>} entries Frozen log entries of the round.
   * @param {Optional<number>} turnMaxTools Most tool calls allowed in the turn, if any.
   */
  constructor(state, round, entries, turnMaxTools) {
    const self = this;
    /**
     * Frozen copy of the entries.
     *
     * @private
     * @type {Array<Object>}
     */
    self._entries = Object.freeze(entries.slice());
    /**
     * Number of the round starting at 1.
     *
     * @private
     * @type {number}
     */
    self._round = round;
    /**
     * Snapshot of the turn budget, taken when the context was built.
     *
     * @private
     * @type {HelperStrategyBudgetState}
     */
    self._budget = new HelperStrategyBudgetState(turnMaxTools, state);
    /**
     * Per-turn mutable bag for helper strategies.
     *
     * @private
     * @type {Object}
     */
    self._state = state.getHelperState();
    Object.freeze(self);
  }

  /**
   * Get the log entries of the round.
   *
   * Entries are frozen objects with `id`, `name`, `arguments`, `result`, `error` and
   * `fromHelper`.
   *
   * @return {Array<Object>} Frozen copy of the entries.
   */
  getEntries() {
    const self = this;
    return self._entries.slice();
  }

  /**
   * Get the number of the round.
   *
   * @return {number} The round, starting at 1.
   */
  getRound() {
    const self = this;
    return self._round;
  }

  /**
   * Get a snapshot of the turn budget.
   *
   * `getToolCallsRemaining()` is Infinity when the turn has no cap.
   *
   * @return {HelperStrategyBudgetState} The snapshot taken when the context was built.
   */
  getBudget() {
    const self = this;
    return self._budget;
  }

  /**
   * Get the per-turn state bag.
   *
   * @return {Object} The mutable bag, fresh for this turn.
   */
  getState() {
    const self = this;
    return self._state;
  }
}

/**
 * Outcome of running the model-response helper strategies of one round.
 *
 * @private
 */
class HelperModelResponseOutcome {
  /**
   * @param {AgentTurnResponse} response The rebuilt response to settle the round with.
   * @param {Array<ToolCall>} toolCalls The effective calls for the round.
   * @param {Map<string, string>} answers Synthetic answers by call id, in call order of the
   *     strategies which set them.
   * @param {Optional<string>} reprompt Message to re-ask the model with, if any.
   * @param {Array<string>} additions User messages to append before the round proceeds.
   */
  constructor(response, toolCalls, answers, reprompt, additions = []) {
    const self = this;
    /**
     * The rebuilt response.
     *
     * @private
     * @type {AgentTurnResponse}
     */
    self._response = response;
    /**
     * Effective calls for the round.
     *
     * @private
     * @type {Array<ToolCall>}
     */
    self._toolCalls = Object.freeze(toolCalls.slice());
    /**
     * Synthetic answers by call id.
     *
     * @private
     * @type {Map<string, string>}
     */
    self._answers = new Map(answers);
    /**
     * Message to re-ask the model with, if any.
     *
     * @private
     * @type {Optional<string>}
     */
    self._reprompt = reprompt;
    /**
     * User messages to append before the round proceeds.
     *
     * @private
     * @type {Array<string>}
     */
    self._additions = Object.freeze(additions.slice());
    Object.freeze(self);
  }

  /**
   * Get the rebuilt response.
   *
   * @return {AgentTurnResponse} The response to settle the round with.
   */
  getResponse() {
    const self = this;
    return self._response;
  }

  /**
   * Get the effective tool calls.
   *
   * @return {Array<ToolCall>} The effective calls.
   */
  getToolCalls() {
    const self = this;
    return self._toolCalls.slice();
  }

  /**
   * Get the synthetic answers by call id.
   *
   * @return {Map<string, string>} A copy of the map.
   */
  getAnswers() {
    const self = this;
    return new Map(self._answers);
  }

  /**
   * Get the re-prompt message, if any.
   *
   * @return {Optional<string>} The message, empty when the round is not being re-asked.
   */
  getReprompt() {
    const self = this;
    return self._reprompt;
  }

  /**
   * Get the user messages to append before the round proceeds.
   *
   * @return {Array<string>} The additions, in the order the strategies returned them.
   */
  getAdditions() {
    const self = this;
    return self._additions.slice();
  }
}

export {
  HookSet,
  HelperModelResponseContext,
  HelperModelResponseOutcome,
  HelperToolRoundContext,
  MODEL_RESPONSE_PHASES,
  TOOL_ROUND_PHASES,
  PHASE_ADDITION,
  PHASE_ANSWER,
  PHASE_CHECKPOINT,
  PHASE_REPROMPT,
  PHASE_REWRITE,
  HELPER_ANSWER_NOT_PLAIN_OBJECT,
  HELPER_CHECKPOINT_SHAPE,
  HELPER_CONTENT_TYPE,
  HELPER_ON_MODEL_RESPONSE_FAILED,
  HELPER_ON_TOOL_ROUND_FAILED,
  HELPER_REWRITE_NOT_PLAIN_OBJECT,
  HELPER_TOOLCALLS_TYPE,
  HELPER_UNKNOWN_CALL_ID_END,
  HELPER_UNKNOWN_CALL_ID_START,
  hookValues,
  requireHookString,
};
