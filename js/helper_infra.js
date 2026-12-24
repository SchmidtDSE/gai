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

import {AgentTurnResponseBuilder} from "./agent.js";
import {Optional, makeEmpty, makeOptionalOf} from "./support.js";
import {ToolCall} from "./tool.js";
import {isPlainObject, requireArray, requireNonEmptyString} from "./validation.js";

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
const HELPER_REWRITE_VALUE = " must be a RewriteValue.";
const HELPER_ANSWER_VALUE = " must be an AnswerValue.";
const HELPER_UNKNOWN_CALL_ID_START = ": \"answer\" names unknown call id \"";
const HELPER_UNKNOWN_CALL_ID_END = "\".";
const HELPER_CHECKPOINT_VALUE = " must be a CheckpointValue.";
const HELPER_HOOK_RETURN_NOT_ARRAY = " must return an array (possibly empty).";
const HELPER_ON_MODEL_RESPONSE_FAILED = " (onModelResponse) failed: ";
const HELPER_ON_TOOL_ROUND_FAILED = " (onToolRound) failed: ";
const HELPER_REWRITE_LABEL = "(rewrite)";
const HELPER_ANSWER_LABEL = "(answer)";
const HELPER_REPROMPT_LABEL = "(reprompt)";
const HELPER_ADDITION_LABEL = "(addition)";
const HELPER_CHECKPOINT_LABEL = "(checkpoint)";

/**
 * Calculate the tool calls the turn may still answer.
 *
 * @private
 * @param {Optional<number>} turnMaxTools Most tool calls allowed in the turn, if any.
 * @param {TurnState} state State holding the count of tool calls answered.
 * @return {number} The remaining tool calls, or Infinity when there is no maximum.
 */
function calculateToolCallsRemaining(turnMaxTools, state) {
  return turnMaxTools.doIf(
    (max) => Math.max(0, max - state.getToolCallCount()),
    () => Infinity,
  );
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
function requireHookReturnString(value, what, label) {
  if (typeof value !== "string" || value.trim() === "") {
    const contents = [
      label,
      HELPER_NON_EMPTY_STRING_START,
      what,
      HELPER_NON_EMPTY_STRING_END,
    ].join("");
    throw new Error(contents);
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
 * Require the return value of a hook to be an array.
 *
 * Hooks must return an array of their phase's narrow values, possibly empty.
 *
 * @private
 * @param {*} value The value the strategy returned.
 * @param {string} label Label for error messages.
 * @param {string} hook Hook the strategy implements ("onModelResponse" or "onToolRound").
 * @return {Array<*>} The values to apply.
 * @throws {Error} If the value is not an array.
 */
function requireHookReturnArray(value, label, hook) {
  if (!Array.isArray(value)) {
    throw new Error(
      [label, " (", hook, ")", HELPER_HOOK_RETURN_NOT_ARRAY].join(""));
  }
  return value.slice();
}

/**
 * Require an Optional of string.
 *
 * @private
 * @param {*} value The value to require.
 * @param {string} name Name of the value, for error messages.
 * @return {Optional<string>} The Optional.
 * @throws {Error} If not an Optional of string.
 */
function requireOptionalString(value, name) {
  if (!(value instanceof Optional)) {
    throw new Error(`${name} must be an Optional of string.`);
  }
  if (value.getIsPresent() && typeof value.getValue() !== "string") {
    throw new Error(`${name} must be an Optional of string.`);
  }
  return value;
}

/**
 * Require an Optional of an array of tool calls.
 *
 * @private
 * @param {*} value The value to require.
 * @param {string} name Name of the value, for error messages.
 * @return {Optional<Array<ToolCall>>} The Optional.
 * @throws {Error} If not an Optional of an array of ToolCall.
 */
function requireOptionalToolCalls(value, name) {
  if (!(value instanceof Optional)) {
    throw new Error(`${name} must be an Optional of an array of ToolCall.`);
  }
  if (value.getIsPresent() &&
      (!Array.isArray(value.getValue()) ||
       !value.getValue().every((x) => x instanceof ToolCall))) {
    throw new Error(`${name} must be an Optional of an array of ToolCall.`);
  }
  return value;
}

/**
 * Builder for the value a hook hands back to the agent.
 *
 * Hooks must return an array of their phase's narrow values (possibly empty); this builder
 * keeps the common cases (return nothing, one value or many) readable for strategy authors.
 *
 * @example
 * const result = new HookReturnValueBuilder()
 *   .setReturnValue(new AnswerValue("call_1", "cached"))
 *   .build();
 * return result;
 */
class HookReturnValueBuilder {
  /**
   * Create an empty builder.
   */
  constructor() {
    const self = this;
    /**
     * The values to return, in order.
     *
     * @private
     * @type {Array<*>}
     */
    self._values = [];
  }

  /**
   * Return nothing.
   *
   * @return {HookReturnValueBuilder} The builder, for chaining.
   */
  setNoReturn() {
    const self = this;
    self._values = [];
    return self;
  }

  /**
   * Return exactly one value.
   *
   * @param {*} value The value to return.
   * @return {HookReturnValueBuilder} The builder, for chaining.
   */
  setReturnValue(value) {
    const self = this;
    self._values = [value];
    return self;
  }

  /**
   * Return several values, in order.
   *
   * @param {Array<*>} values The values to return, applied in order.
   * @return {HookReturnValueBuilder} The builder, for chaining.
   * @throws {Error} If the value is not an array.
   */
  setReturnValues(values) {
    const self = this;
    requireArray(values, "Values");
    self._values = values.slice();
    return self;
  }

  /**
   * Build the value to return.
   *
   * @return {Array<*>} A frozen copy of the values.
   */
  build() {
    const self = this;
    return Object.freeze(self._values.slice());
  }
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
 * Make the per-phase registration counters, pre-initialized to zero.
 *
 * @private
 * @return {Object<string, number>} The counters.
 */
function makePhaseCounters() {
  return {
    [PHASE_REWRITE]: 0,
    [PHASE_ANSWER]: 0,
    [PHASE_REPROMPT]: 0,
    [PHASE_ADDITION]: 0,
    [PHASE_CHECKPOINT]: 0,
  };
}

/**
 * A rewrite of the reply or its tool calls requested by a helper strategy.
 *
 * An empty `RewriteValue` changes nothing. `content` and `toolCalls` are independent:
 * `content` present replaces the text (use `makeOptionalOf("")` to clear it), and
 * `toolCalls` present replaces the calls of the round.
 *
 * @example
 * // Change only the text of the reply.
 * return [new RewriteValue(makeOptionalOf("Answer rewritten."))];
 * // Change only the calls.
 * return [new RewriteValue(makeEmpty(), makeOptionalOf([new ToolCall("call_1", "echo", "{}")]))];
 */
class RewriteValue {
  /**
   * @param {Optional<string>} content New content, or empty for no change.
   * @param {Optional<Array<ToolCall>>} toolCalls New tool calls, or empty for no change.
   * @throws {Error} If the values are of the wrong type.
   */
  constructor(content = makeEmpty(), toolCalls = makeEmpty()) {
    const self = this;
    /**
     * New content, or empty for no change.
     *
     * @private
     * @type {Optional<string>}
     */
    self._content = requireOptionalString(content, "Content");
    /**
     * New tool calls, or empty for no change.
     *
     * @private
     * @type {Optional<Array<ToolCall>>}
     */
    self._toolCalls = requireOptionalToolCalls(toolCalls, "Tool calls");
    Object.freeze(self);
  }

  /**
   * Get the new content, if any.
   *
   * @return {Optional<string>} The content, empty for no change.
   */
  getContent() {
    const self = this;
    return self._content;
  }

  /**
   * Get the new tool calls, if any.
   *
   * @return {Optional<Array<ToolCall>>} The calls, empty for no change.
   */
  getToolCalls() {
    const self = this;
    return self._toolCalls;
  }
}

/**
 * A synthetic answer to a tool call requested by a helper strategy.
 *
 * The strategy answers the call on the model's behalf without executing it; the result
 * flows through the normal tool-result path and the log entry carries `fromHelper: true`.
 *
 * @example
 * return [new AnswerValue("call_1", "Cached result from earlier in this turn.")];
 */
class AnswerValue {
  /**
   * @param {string} callId Id of the call to answer.
   * @param {string} text The synthetic result text.
   * @throws {Error} If the call id or text is empty.
   */
  constructor(callId, text) {
    const self = this;
    /**
     * Id of the call to answer.
     *
     * @private
     * @type {string}
     */
    requireNonEmptyString(callId, "Call id");
    self._callId = callId;
    /**
     * The synthetic result text.
     *
     * @private
     * @type {string}
     */
    requireNonEmptyString(text, "Text");
    self._text = text;
    Object.freeze(self);
  }

  /**
   * Get the id of the call to answer.
   *
   * @return {string} The call id.
   */
  getCallId() {
    const self = this;
    return self._callId;
  }

  /**
   * Get the synthetic result text.
   *
   * @return {string} The text.
   */
  getText() {
    const self = this;
    return self._text;
  }
}

/**
 * A request to end the turn, from a checkpoint-phase strategy.
 *
 * An empty `CheckpointValue` ends the turn via the wrap-up round as a resumable checkpoint
 * (like the turn max tools limit). A `CheckpointValue` with a non-empty error rejects the
 * turn immediately with that error, without another model call.
 *
 * @example
 * return [new CheckpointValue()];                    // resumable checkpoint
 * return [new CheckpointValue(makeOptionalOf("stop"))];  // reject with "stop"
 */
class CheckpointValue {
  /**
   * @param {Optional<string>} error Empty for a resumable checkpoint, or a non-empty
   *     message to reject the turn with.
   * @throws {Error} If the error is present but empty.
   */
  constructor(error = makeEmpty()) {
    const self = this;
    /**
     * Empty for a resumable checkpoint, or the message to reject the turn with.
     *
     * @private
     * @type {Optional<string>}
     */
    self._error = requireOptionalString(error, "Error");
    if (self._error.getIsPresent() && self._error.getValue().trim() === "") {
      throw new Error("Error must be a non-empty string when present.");
    }
    Object.freeze(self);
  }

  /**
   * Get the error to reject the turn with, if any.
   *
   * @return {Optional<string>} The error, empty for a resumable checkpoint.
   */
  getError() {
    const self = this;
    return self._error;
  }
}

/**
 * One strategy registered on the set, tagged with its phase and registration index.
 *
 * @private
 */
class HookEntry {
  /**
   * @param {string} phase Phase the strategy is registered at.
   * @param {number} index 1-based index within the phase.
   * @param {string} label Human-readable label used in error messages.
   * @param {Object} strategy The registered strategy.
   */
  constructor(phase, index, label, strategy) {
    const self = this;
    /**
     * Phase the strategy is registered at.
     *
     * @private
     * @type {string}
     */
    self._phase = phase;
    /**
     * 1-based index within the phase.
     *
     * @private
     * @type {number}
     */
    self._index = index;
    /**
     * Label used in error messages.
     *
     * @private
     * @type {string}
     */
    self._label = label;
    /**
     * The registered strategy.
     *
     * @private
     * @type {Object}
     */
    self._strategy = strategy;
    Object.freeze(self);
  }

  /**
   * Get the phase the strategy is registered at.
   *
   * @return {string} The phase.
   */
  getPhase() {
    const self = this;
    return self._phase;
  }

  /**
   * Get the 1-based index of the strategy within its phase.
   *
   * @return {number} The index.
   */
  getIndex() {
    const self = this;
    return self._index;
  }

  /**
   * Get the label used in error messages.
   *
   * @return {string} The label.
   */
  getLabel() {
    const self = this;
    return self._label;
  }

  /**
   * Get the registered strategy.
   *
   * @return {Object} The strategy.
   */
  getStrategy() {
    const self = this;
    return self._strategy;
  }
}

/**
 * Stacks helper strategies for the agent to run at its two seams.
 *
 * Returned by AgentBuilder#getHooks. Each adder registers one strategy at one phase of one
 * hook; later phases see the output of earlier ones, at the model-response seam
 * in the order repair -> answer -> reprompt -> addition -> checkpoint, and at the tool-round
 * seam in the order addition -> checkpoint. A strategy may implement one seam only. See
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
     * @type {Array<HookEntry>}
     */
    self._entries = [];
    /**
     * Number of strategies registered per phase, for error labels and getHelperStrategies.
     *
     * Pre-initialized to zero for every phase.
     *
     * @private
     * @type {Object<string, number>}
     */
    self._counters = makePhaseCounters();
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
    const index = self._counters[phase] + 1;
    self._counters[phase] = index;
    const label = `${PHASE_ADDERS[phase]} strategy ${index}`;
    if (!isPlainObject(strategy)) {
      throw new Error([label, HELPER_STRATEGY_NOT_PLAIN_OBJECT].join(""));
    }
    let present = 0;
    for (const hook of hooks) {
      const method = strategy[hook];
      const isFunction = typeof method === "function";
      if (method !== undefined && !isFunction) {
        throw new Error(
          [label, HELPER_HOOK_FUNCTION_START, hook, HELPER_HOOK_FUNCTION_END].join(""));
      }
      if (isFunction) {
        present += 1;
      }
    }
    if (present === 0) {
      const names = hooks.map((x) => `"${x}"`).join(" or ");
      throw new Error([label, HELPER_NEEDS_A, names, HELPER_METHOD].join(""));
    }
    self._entries.push(new HookEntry(phase, index, label, strategy));
    return self;
  }

  /**
   * Stack a strategy which rewrites the reply or its tool calls (model-response seam).
   *
   * The strategy's `onModelResponse(context)` returns an array of rewrite objects
   * `RewriteValue`, or an empty array to do nothing. See DEVELOPING.md.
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
   * The strategy's `onModelResponse(context)` returns an array of answer objects
   * `AnswerValue` (one per call it answers), or an empty array to do nothing. See
   * DEVELOPING.md.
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
   * The strategy's `onModelResponse(context)` returns an array of message strings to re-ask the
   * model with, or an empty array to do nothing; the first non-empty message takes effect. The
   * wrap-up round ignores re-prompt strategies. See DEVELOPING.md.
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
   * (message added after the round, e.g. the all-failed-round nudge), or both; each returns an
   * array of message strings, or an empty array to do nothing. The message never enters the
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
   * The strategy may implement `onModelResponse`, `onToolRound` or both; each returns an array of
   * `CheckpointValue` (resumable checkpoint, or reject the turn with the value's error without
   * another model call), or an empty array to do nothing.
   * At most one checkpoint takes effect per turn; the turn-max-tools limit wins a tie. See
   * DEVELOPING.md.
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
    return self._entries.map((x) => x.getStrategy());
  }

  /**
   * Get the entries registered on the set, frozen, in phase order.
   *
   * @private
   * @return {Array<HookEntry>} Frozen entries.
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
    self._counters = makePhaseCounters();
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
   * @param {function(string): boolean} isReadOnly True when a tool is marked as read-only.
   */
  constructor(state, round, plan, content, toolCalls, finishReason, turnMaxTools, isReadOnly) {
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
     * Read-only probe for the tools on the turn.
     *
     * @private
     * @type {function(string): boolean}
     */
    self._isReadOnly = isReadOnly;
    /**
     * Per-turn mutable bag for helper strategies.
     *
     * @private
     * @type {Object}
     */
    self._state = state.getHelperState();
    /**
     * Frozen view of the read-only probe handed out to strategies.
     *
     * @private
     * @type {{isReadOnly: function(string): boolean}}
     */
    self._tools = Object.freeze({isReadOnly: self._isReadOnly});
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
   * Get the read-only probe for the tools on the turn.
   *
   * @return {Object} Frozen object with `isReadOnly(name): boolean`; unknown names are false.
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
 * Builder for one round's model-response helper strategies.
 *
 * The appliers set the strategy values onto this builder while the phases run; when the
 * phases finish, `build` produces the `HelperModelResponseOutcome` the round settles with.
 *
 * @private
 */
class HelperModelResponseBuilder {
  /**
   * @param {TurnState} state State of the turn.
   * @param {number} round Number of the round starting at 1.
   * @param {RoundPlan} plan Plan of the round.
   * @param {Optional<string>} finishReason Provider finish reason, if reported.
   * @param {Optional<string>} content Reply text, if any.
   * @param {Array<ToolCall>} toolCalls Effective tool calls of the round.
   */
  constructor(state, round, plan, finishReason, content, toolCalls) {
    const self = this;
    /**
     * State of the turn.
     *
     * @private
     * @type {TurnState}
     */
    self._state = state;
    /**
     * Number of the round, starting at 1.
     *
     * @private
     * @type {number}
     */
    self._round = round;
    /**
     * Plan of the round.
     *
     * @private
     * @type {RoundPlan}
     */
    self._plan = plan;
    /**
     * True for the wrap-up round.
     *
     * @private
     * @type {boolean}
     */
    self._isFinal = plan.isFinal();
    /**
     * Provider finish reason, if reported.
     *
     * @private
     * @type {Optional<string>}
     */
    self._finishReason = finishReason;
    /**
     * Effective reply text of the round.
     *
     * @private
     * @type {Optional<string>}
     */
    self._content = content;
    /**
     * Effective tool calls of the round.
     *
     * @private
     * @type {Array<ToolCall>}
     */
    self._toolCalls = toolCalls.slice();
    /**
     * Synthetic answers by call id.
     *
     * @private
     * @type {Map<string, string>}
     */
    self._answers = new Map();
    /**
     * Transient user messages to add before the round proceeds.
     *
     * @private
     * @type {Array<string>}
     */
    self._additions = [];
    /**
     * Message to re-ask the model with, if any.
     *
     * @private
     * @type {Optional<string>}
     */
    self._reprompt = makeEmpty();
  }

  /**
   * Get the state of the turn.
   *
   * @return {TurnState} The state.
   */
  getState() {
    const self = this;
    return self._state;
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
   * Get the plan of the round.
   *
   * @return {RoundPlan} The plan.
   */
  getPlan() {
    const self = this;
    return self._plan;
  }

  /**
   * Get the provider finish reason.
   *
   * @return {Optional<string>} The finish reason, empty if unreported.
   */
  getFinishReason() {
    const self = this;
    return self._finishReason;
  }

  /**
   * Get the effective reply text.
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
   * @return {Array<ToolCall>} The calls, possibly rewritten by earlier strategies.
   */
  getToolCalls() {
    const self = this;
    return self._toolCalls.slice();
  }

  /**
   * Replace the reply text.
   *
   * @param {Optional<string>} content The new content, empty for no text.
   */
  setContent(content) {
    const self = this;
    self._content = content;
  }

  /**
   * Replace the tool calls of the round.
   *
   * @param {Array<ToolCall>} toolCalls The new calls.
   */
  setToolCalls(toolCalls) {
    const self = this;
    self._toolCalls = toolCalls.slice();
  }

  /**
   * Record a synthetic answer for a call. The first answer per call wins.
   *
   * @param {string} callId The call to answer.
   * @param {string} text The synthetic result text.
   */
  addAnswer(callId, text) {
    const self = this;
    if (!self._answers.has(callId)) {
      self._answers.set(callId, text);
    }
  }

  /**
   * Ask the model again this round, or skip when the round is the wrap-up round or an
   * earlier strategy already re-asked.
   *
   * @param {*} value The value the strategy returned, required to be a non-empty string.
   * @param {string} label Label for the error message when the value is invalid.
   * @throws {Error} If the value is not a non-empty string.
   */
  setReprompt(value, label) {
    const self = this;
    if (self._isFinal || self._reprompt.getIsPresent()) {
      return;
    }
    self._reprompt = makeOptionalOf(requireHookReturnString(value, "message", label));
  }

  /**
   * Add a transient user message.
   *
   * @param {string} message The message to add.
   */
  addAddition(message) {
    const self = this;
    self._additions.push(message);
  }

  /**
   * Build the outcome the round settles with.
   *
   * @param {AgentTurnResponse} modelResponse The response from the model call.
   * @return {HelperModelResponseOutcome} The effective response, calls, answers and additions.
   */
  build(modelResponse) {
    const self = this;
    const turnResponseBuilder = new AgentTurnResponseBuilder();
    turnResponseBuilder.setPlan(self._plan);
    modelResponse.getPrompt().doIfPresent((x) => turnResponseBuilder.setPrompt(x));
    self._content.doIfPresent((x) => turnResponseBuilder.setContent(x));
    modelResponse.getError().doIfPresent((x) => turnResponseBuilder.setError(x));
    turnResponseBuilder.setToolCalls(self._toolCalls);
    self._reprompt.doIfPresent(() => turnResponseBuilder.setIsReprompt(true));
    return new HelperModelResponseOutcome(
      turnResponseBuilder.build(),
      self._toolCalls,
      self._answers,
      self._reprompt,
      self._additions,
    );
  }
}

/**
 * Accumulator for one round's tool-round helper strategies.
 *
 * @private
 */
class HelperToolRoundBuilder {
  /**
   * @param {TurnState} state State of the turn.
   * @param {Array<Object>} messages Conversation to extend.
   */
  constructor(state, messages) {
    const self = this;
    /**
     * State of the turn.
     *
     * @private
     * @type {TurnState}
     */
    self._state = state;
    /**
     * Conversation to extend.
     *
     * @private
     * @type {Array<Object>}
     */
    self._messages = messages;
  }

  /**
   * Get the state of the turn.
   *
   * @return {TurnState} The state.
   */
  getState() {
    const self = this;
    return self._state;
  }

  /**
   * Add a transient user message.
   *
   * @param {string} message The message to add.
   */
  addAddition(message) {
    const self = this;
    const addition = {role: "user", content: message};
    self._messages.push(addition);
    self._state.addAddition(addition);
  }
}

/**
 * Apply one rewrite value returned at the repair phase.
 *
 * @private
 * @param {RewriteValue} value The rewrite to apply.
 * @param {HookEntry} entry The strategy entry, for error messages.
 * @param {HelperModelResponseBuilder} builder The round accumulator.
 * @throws {Error} If the value is not a RewriteValue.
 */
function applyRewrite(value, entry, builder) {
  const label = [entry.getLabel(), HELPER_REWRITE_LABEL].join(" ");
  if (!(value instanceof RewriteValue)) {
    throw new Error([label, HELPER_REWRITE_VALUE].join(""));
  }
  value.getContent().doIfPresent((x) => builder.setContent(makeOptionalOf(x)));
  value.getToolCalls().doIfPresent((x) => builder.setToolCalls(x));
}

/**
 * Apply one answer value returned at the answer phase.
 *
 * @private
 * @param {AnswerValue} value The answer to apply.
 * @param {HookEntry} entry The strategy entry, for error messages.
 * @param {HelperModelResponseBuilder} builder The round accumulator.
 * @throws {Error} If the value is not an AnswerValue or names an unknown call.
 */
function applyAnswer(value, entry, builder) {
  const label = [entry.getLabel(), HELPER_ANSWER_LABEL].join(" ");
  if (!(value instanceof AnswerValue)) {
    throw new Error([label, HELPER_ANSWER_VALUE].join(""));
  }
  const callId = value.getCallId();
  if (!builder.getToolCalls().some((x) => x.getId() === callId)) {
    throw new Error(
      [
        label,
        HELPER_UNKNOWN_CALL_ID_START,
        callId,
        HELPER_UNKNOWN_CALL_ID_END,
      ].join(""),
    );
  }
  builder.addAnswer(callId, value.getText());
}

/**
 * Apply one re-prompt value returned at the reprompt phase.
 *
 * @private
 * @param {string} value The returned value: a message string.
 * @param {HookEntry} entry The strategy entry, for error messages.
 * @param {HelperModelResponseBuilder} builder The round accumulator.
 * @throws {Error} If the value is not a non-empty string.
 */
function applyReprompt(value, entry, builder) {
  builder.setReprompt(value, [entry.getLabel(), HELPER_REPROMPT_LABEL].join(" "));
}

/**
 * Apply one addition value returned at the addition phase.
 *
 * @private
 * @param {string} value The returned value: a message string.
 * @param {HookEntry} entry The strategy entry, for error messages.
 * @param {HelperModelResponseBuilder|HelperToolRoundBuilder} builder The round accumulator.
 * @throws {Error} If the value is not a non-empty string.
 */
function applyAddition(value, entry, builder) {
  const label = [entry.getLabel(), HELPER_ADDITION_LABEL].join(" ");
  builder.addAddition(requireHookReturnString(value, "message", label));
}

/**
 * Apply one checkpoint value returned at the checkpoint phase.
 *
 * @private
 * @param {CheckpointValue} value The checkpoint request to apply.
 * @param {HookEntry} entry The strategy entry, for error messages.
 * @param {HelperModelResponseBuilder|HelperToolRoundBuilder} builder The round accumulator.
 * @throws {Error} If the value is not a CheckpointValue.
 */
function applyCheckpoint(value, entry, builder) {
  const label = [entry.getLabel(), HELPER_CHECKPOINT_LABEL].join(" ");
  const state = builder.getState();
  if (state.getHelperCheckpointRequested() || state.getHelperStopError().getIsPresent()) {
    return;
  }
  if (!(value instanceof CheckpointValue)) {
    throw new Error([label, HELPER_CHECKPOINT_VALUE].join(""));
  }
  value.getError().doIf(
    (message) => state.setHelperStopError(new Error(message)),
    () => state.setHelperCheckpointRequested(),
  );
}

/** Applier per phase of the model-response seam. */
const MODEL_RESPONSE_APPLIERS = Object.freeze({
  [PHASE_REWRITE]: applyRewrite,
  [PHASE_ANSWER]: applyAnswer,
  [PHASE_REPROMPT]: applyReprompt,
  [PHASE_ADDITION]: applyAddition,
  [PHASE_CHECKPOINT]: applyCheckpoint,
});

/** Applier per phase of the tool-round seam. */
const TOOL_ROUND_APPLIERS = Object.freeze({
  [PHASE_ADDITION]: applyAddition,
  [PHASE_CHECKPOINT]: applyCheckpoint,
});

/**
 * Automaton which runs the helper strategies registered at one seam of a round.
 *
 * Mirrors how `RoundProcessor` drives a round: the phases of the seam are the states, run in
 * the seam's fixed order and never revisited. Each state runs every strategy registered at
 * its phase, in registration order, and applies each returned value with the phase's applier.
 * A strategy throwing fails the turn with a descriptive error.
 *
 * @private
 */
class HelperRunner {
  /**
   * @param {Array<HookEntry>} entries The entries registered at this seam.
   * @param {Array<string>} phases The seam's phases, in run order.
   * @param {Object<string, function(*, HookEntry, Object): void>} appliers
   *     Applier per phase, taking the returned value, the entry (for error labels) and the
   *     builder.
   * @param {string} hook Hook the strategies implement ("onModelResponse" or "onToolRound").
   * @param {string} failureLabel Suffix of the error thrown when a strategy throws.
   */
  constructor(entries, phases, appliers, hook, failureLabel) {
    const self = this;
    /**
     * Applier per phase.
     *
     * @private
     * @type {Object<string, function(*, HookEntry, Object): void>}
     */
    self._appliers = appliers;
    /**
     * Hook the strategies implement.
     *
     * @private
     * @type {string}
     */
    self._hook = hook;
    /**
     * Suffix of the error thrown when a strategy throws.
     *
     * @private
     * @type {string}
     */
    self._failureLabel = failureLabel;
    /**
     * Entries per phase (in run order), in registration order within each phase.
     *
     * @private
     * @type {Array<Array<HookEntry>>}
     */
    self._states = phases.map((phase) => entries.filter((entry) =>
      entry.getPhase() === phase && typeof entry.getStrategy()[hook] === "function"));
    /**
     * Phase names, in run order.
     *
     * @private
     * @type {Array<string>}
     */
    self._phases = phases;
  }

  /**
   * Run every phase against the builder.
   *
   * @param {Object} builder The round accumulator the appliers set values on.
   * @param {function(): Object} makeContext Make the context for one strategy call.
   */
  run(builder, makeContext) {
    const self = this;
    self._phases.forEach((phase, index) => {
      const apply = self._appliers[phase];
      for (const entry of self._states[index]) {
        let raw;
        try {
          raw = entry.getStrategy()[self._hook](makeContext());
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error([entry.getLabel(), self._failureLabel, message].join(""));
        }
        requireHookReturnArray(raw, entry.getLabel(), self._hook)
          .forEach((value) => apply(value, entry, builder));
      }
    });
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
  AnswerValue,
  CheckpointValue,
  HookSet,
  HelperModelResponseBuilder,
  RewriteValue,
  HelperModelResponseContext,
  HelperModelResponseOutcome,
  HelperRunner,
  HelperToolRoundBuilder,
  HelperToolRoundContext,
  MODEL_RESPONSE_APPLIERS,
  MODEL_RESPONSE_PHASES,
  TOOL_ROUND_APPLIERS,
  TOOL_ROUND_PHASES,
  HELPER_ON_MODEL_RESPONSE_FAILED,
  HELPER_ON_TOOL_ROUND_FAILED,
  PHASE_ADDITION,
  PHASE_ANSWER,
  PHASE_CHECKPOINT,
  PHASE_REPROMPT,
  PHASE_REWRITE,
  HookReturnValueBuilder,
  requireHookReturnString,
};
