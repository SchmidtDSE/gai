/**
 * An agent which sends user messages to a model, runs the tools it asks for and records the
 * outcome as a Turn, along with the immutable set of callbacks an agent fires.
 *
 * @license BSD, see LICENSE.md.
 */

import {chatIdCounter} from "./prompt.js";
import {fireCallback} from "./request.js";
import {ToolCall, ToolRequest, ToolRequestAndCall, ToolRequestState, ToolRequestStatus}
  from "./tool.js";
import {
  Optional,
  assertGiven,
  makeEmpty,
  makeOptionalOf,
} from "./support.js";
import {
  Turn,
  TurnState,
  TurnResponse,
  TurnResponseType,
} from "./turn.js";
import {historyManager} from "./history.js";
import {
  AgentToolChoice,
  TOOL_CHOICES,
  getArrayOrDefault,
  getIfNoneOrDefault,
  getJsonTextOrDefault,
  getStringOrDefault,
  isPlainObject,
  makeAbortError,
  raceAbort,
  requireBoolean,
  requireFunction,
  requireModel,
  requireNonEmptyString,
  requireOneOf,
  requirePositiveInteger,
  requireTool,
  tryParseJson,
} from "./validation.js";

/**
 * Text of the tool result for a call the user denied.
 *
 * @private
 */
const DENIED_TEXT = "The user denied this tool call.";

/**
 * Suffix appended to a text answer the provider cut short at its output limit.
 *
 * @private
 */
const AGENT_STOP_LIMIT_ERROR_START = "Agent stopped after";
const AGENT_STOP_LIMIT_ERROR_END = "tool calls without a final answer.";
const LENGTH_LIMIT_NOTE = "\n\n*(This answer was cut off at the model's output limit.)*";
const LENGTH_LIMIT_TOOLS_ERROR = "The model's response hit the output limit while producing " +
  "tool calls; no tool calls were run.";

/** Start of the wrap-up message for a turn stopped on consecutive failed rounds. */
const TRUNCATED_MARKER_PREFIX = "\n... (truncated, ";
const TRUNCATED_MARKER_SUFFIX = " characters omitted)";

const MODEL_CALL_FAILED_ERROR = "The model call failed without an error.";

/** Wrap-up message for a turn a helper strategy asked to stop. */
const HELPER_CHECKPOINT_WRAP_UP = "A helper strategy asked to stop the turn. Summarize " +
  "what you tried, what failed, and what remains to be done without calling more tools.";

/**
 * Make the error for a turn that asked for more tools in its wrap-up round after a helper
 * strategy requested the stop.
 *
 * @return {Error} The error describing why the turn stopped.
 * @private
 */
function makeHelperCheckpointStopError() {
  return new Error("Agent stopped by a helper strategy in the wrap-up round.");
}

/**
 * Text of the tool result for a call beyond the turn max tools limit.
 *
 * @private
 */
const LIMIT_TEXT = "Tool call limit reached for this turn.";

/**
 * Reason given to a tool request when the approval callback fails.
 *
 * @private
 */
const APPROVAL_FAILED_REASON = "Approval handler failed.";

/**
 * Immutable set of the ten agent callbacks with a method to fire each.
 *
 * Callbacks are agent owned and independent of those on the ModelBuilder, which take a Prompt and
 * fire for every model call whoever makes it. A callback which throws or rejects is logged and
 * does not break the turn.
  *
  * @private
 */
class AgentCallbacks {
  /**
   * Create the callbacks, copying each off a builder.
   *
   * @param {AgentBuilder} builder Builder whose callbacks are read through its getters.
   */
  constructor(builder) {
    const self = this;
    /**
     * Called when the model starts thinking, once per model call. Takes the Turn as its argument.
     *
     * @private
     * @type {Function}
     */
    self._onThinkingStart = builder.getOnThinkingStart();
    /**
     * Called when a model call finishes, whatever the outcome. Takes the Turn as its argument.
     *
     * @private
     * @type {Function}
     */
    self._onThinkingEnd = builder.getOnThinkingEnd();
    /**
     * Called when a model call returned reasoning text. Takes the Turn as its argument.
     *
     * @private
     * @type {Function}
     */
    self._onReasoning = builder.getOnReasoning();
    /**
     * Called for a tool request awaiting approval, never on auto-approve. Takes the Turn and the
     * ToolRequest as its arguments; the first decision wins and later decisions are ignored.
     *
     * @private
     * @type {Function}
     */
    self._onToolProposal = builder.getOnToolProposal();
    /**
     * Called right before a tool runs. Takes the Turn and the ToolRequest about to run as its
     * arguments.
     *
     * @private
     * @type {Function}
     */
    self._onToolExecuting = builder.getOnToolExecuting();
    /**
     * Called after all the tool calls of a round are answered. Takes the Turn as its argument.
     *
     * @private
     * @type {Function}
     */
    self._onToolResults = builder.getOnToolResults();
    /**
     * Called when the turn resolves. Takes the Turn as its argument.
     *
     * @private
     * @type {Function}
     */
    self._onResponse = builder.getOnResponse();
    /**
     * Called when the turn was rejected by a failure, never on cancel. Takes the Turn as its
     * argument.
     *
     * @private
     * @type {Function}
     */
    self._onError = builder.getOnError();
    /**
     * Called when a model call is retried after a transient failure. Takes the Turn as its
     * argument.
     *
     * @private
     * @type {Function}
     */
    self._onRetry = builder.getOnRetry();
    /**
     * Called once, after onResponse, when a turn resolves at the turn max tools limit. Takes the
     * Turn as its argument.
     *
     * @private
     * @type {Function}
     */
    self._onCheckpoint = builder.getOnCheckpoint();
    Object.freeze(self);
  }

  /**
   * Get the onThinkingStart callback.
   *
   * @return {Function} The callback, a no-op by default.
   */
  getOnThinkingStart() {
    const self = this;
    return self._onThinkingStart;
  }

  /**
   * Get the onThinkingEnd callback.
   *
   * @return {Function} The callback, a no-op by default.
   */
  getOnThinkingEnd() {
    const self = this;
    return self._onThinkingEnd;
  }

  /**
   * Get the onReasoning callback.
   *
   * @return {Function} The callback, a no-op by default.
   */
  getOnReasoning() {
    const self = this;
    return self._onReasoning;
  }

  /**
   * Get the onToolProposal callback.
   *
   * @return {Function} The callback, a no-op by default.
   */
  getOnToolProposal() {
    const self = this;
    return self._onToolProposal;
  }

  /**
   * Get the onToolExecuting callback.
   *
   * @return {Function} The callback, a no-op by default.
   */
  getOnToolExecuting() {
    const self = this;
    return self._onToolExecuting;
  }

  /**
   * Get the onToolResults callback.
   *
   * @return {Function} The callback, a no-op by default.
   */
  getOnToolResults() {
    const self = this;
    return self._onToolResults;
  }

  /**
   * Get the onResponse callback.
   *
   * @return {Function} The callback, a no-op by default.
   */
  getOnResponse() {
    const self = this;
    return self._onResponse;
  }

  /**
   * Get the onError callback.
   *
   * @return {Function} The callback, a no-op by default.
   */
  getOnError() {
    const self = this;
    return self._onError;
  }

  /**
   * Get the onRetry callback.
   *
   * @return {Function} The callback, a no-op by default.
   */
  getOnRetry() {
    const self = this;
    return self._onRetry;
  }

  /**
   * Get the onCheckpoint callback.
   *
   * @return {Function} The callback, a no-op by default.
   */
  getOnCheckpoint() {
    const self = this;
    return self._onCheckpoint;
  }

  /**
   * Call onThinkingStart when the model starts thinking, once per model call.
   *
   * @param {Turn} turn The turn.
   */
  thinkingStart(turn) {
    const self = this;
    fireCallback(self._onThinkingStart, turn);
  }

  /**
   * Call onThinkingEnd when a model call finishes, whatever the outcome.
   *
   * @param {Turn} turn The turn.
   */
  thinkingEnd(turn) {
    const self = this;
    fireCallback(self._onThinkingEnd, turn);
  }

  /**
   * Call onReasoning when a model call returned reasoning text.
   *
   * @param {Turn} turn The turn.
   */
  reasoning(turn) {
    const self = this;
    fireCallback(self._onReasoning, turn);
  }

  /**
   * Call onToolProposal for a request awaiting approval.
   *
   * If the callback throws or its promise rejects, the failure is logged and the request is
   * denied so the turn does not wait forever.
   *
   * @param {Turn} turn The turn.
   * @param {ToolRequest} request The request to approve or deny.
   */
  toolProposal(turn, request) {
    const self = this;
    fireCallback((x, y) => self._proposeOrDeny(x, y), turn, request);
  }

  /**
   * Call onToolProposal and deny the request if it fails, then rethrow so the failure is logged.
   *
   * @private
   * @param {Turn} turn The turn.
   * @param {ToolRequest} request The request to approve or deny.
   * @return {Promise<void>} Rejects with whatever the callback threw or rejected with.
   */
  async _proposeOrDeny(turn, request) {
    const self = this;
    try {
      await self._onToolProposal(turn, request);
    } catch (error) {
      request.deny(APPROVAL_FAILED_REASON);
      throw error;
    }
  }

  /**
   * Call onToolExecuting right before a tool runs.
   *
   * @param {Turn} turn The turn.
   * @param {ToolRequest} request The request about to run.
   */
  toolExecuting(turn, request) {
    const self = this;
    fireCallback(self._onToolExecuting, turn, request);
  }

  /**
   * Call onToolResults after all tool calls of a round are answered.
   *
   * @param {Turn} turn The turn.
   */
  toolResults(turn) {
    const self = this;
    fireCallback(self._onToolResults, turn);
  }

  /**
   * Call onResponse when the turn resolved.
   *
   * @param {Turn} turn The turn.
   */
  response(turn) {
    const self = this;
    fireCallback(self._onResponse, turn);
  }

  /**
   * Call onError when the turn was rejected by a failure, never on cancel.
   *
   * @param {Turn} turn The turn.
   */
  error(turn) {
    const self = this;
    fireCallback(self._onError, turn);
  }

  /**
   * Call onRetry when a model call is retried after a transient failure.
   *
   * @param {Turn} turn The turn.
   */
  retry(turn) {
    const self = this;
    fireCallback(self._onRetry, turn);
  }

  /**
   * Call onCheckpoint when a turn resolves at the turn max tools limit.
   *
   * @param {Turn} turn The turn.
   */
  checkpoint(turn) {
    const self = this;
    fireCallback(self._onCheckpoint, turn);
  }
}

/**
 * Make the JSON the model sees when a tool call fails before the tool runs.
 *
 * @param {string} error Description of the failure.
 * @return {string} JSON text.
  *
  * @private
 */
function makeBuiltInError(error) {
  return JSON.stringify({success: false, error: error});
}

/**
 * Make the message which asks the model to wrap up at the turn max tools limit.
 *
 * @param {number} count Tool calls made so far in the turn.
 * @return {string} Text of a user message.
  *
  * @private
 */
function makeWrapUpMessage(count) {
  return `You have reached the tool call limit for this turn after ${count} tool calls. ` +
    "Summarize for the user what you have done so far, the key findings, and what remains " +
    "to be done.";
}

/**
 * Get the tool calls a model response asked for.
 *
 * @param {AgentTurnResponse} response Outcome of a model call.
 * @return {Array<ToolCall>} The calls, empty if there are none or there is no prompt.
 *
 * @private
 */
function getResponseToolCalls(response) {
  const effective = response.getToolCalls();
  return effective.doIf(
    (x) => x,
    () => response.getPrompt().doIf(
      (prompt) => prompt.getToolCalls(),
      () => [],
    ),
  );
}

/**
 * Get the reasoning text of a model response.
 *
 * @param {AgentTurnResponse} response Outcome of a model call.
 * @return {Optional<string>} The reasoning, empty if there is none or there is no prompt.
 *
 * @private
 */
function getResponseReasoning(response) {
  return response.getPrompt().doIf(
    (prompt) => prompt.getReasoning(),
    () => makeEmpty(),
  );
}

/**
 * Make sure a failure has an error to report, as code may throw or reject with nothing.
 *
 * @param {*} error What was thrown.
 * @return {*} The thrown value, or a generic error if it was null or undefined.
 *
 * @private
 */
function makeErrorIfNone(error) {
  return getIfNoneOrDefault(error, new Error(MODEL_CALL_FAILED_ERROR));
}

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
    throw new Error(`${label}: "${what}" must be a non-empty string.`);
  }
  return value;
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
 * Phases helper strategies run in, at each hook; earlier phases see the output of later ones.
 *
 * @private
 */
const PHASE_REWRITE = "repair";
const PHASE_ANSWER = "answer";
const PHASE_REPROMPT = "reprompt";
const PHASE_INJECT = "inject";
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
  [PHASE_INJECT]: "addInjectStrategy",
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
  PHASE_INJECT,
  PHASE_CHECKPOINT,
]);

/**
 * Registration order of the phases at the tool-round hook.
 *
 * @private
 */
const TOOL_ROUND_PHASES = Object.freeze([PHASE_INJECT, PHASE_CHECKPOINT]);

/**
 * Stacks helper strategies for the agent to run at its two seams.
 *
 * Returned by AgentBuilder#getHooks. Each adder registers one strategy at one phase of one
 * hook; strategies at earlier phases see the output of later ones, at the model-response seam
 * in the order repair → answer → reprompt → inject → checkpoint, and at the tool-round seam in
 * the order inject → checkpoint. A strategy may implement just one of the two seams. See
 * DEVELOPING.md for the context and return contracts.
 *
 * @example
 * const hooks = agentBuilder.getHooks();
 * hooks
 *   .addRewriteStrategy(argumentRepair)
 *   .addRepromptStrategy(emptyReply)
 *   .addInjectStrategy(allFailsNudge)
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
      throw new Error(`${label} must be a plain object.`);
    }
    let present = 0;
    for (const hook of hooks) {
      const method = strategy[hook];
      if (method !== undefined && typeof method !== "function") {
        throw new Error(`${label}'s "${hook}" must be a function.`);
      }
      if (typeof method === "function") {
        present += 1;
      }
    }
    if (present === 0) {
      const names = hooks.map((x) => `"${x}"`).join(" or ");
      throw new Error(`${label} needs a ${names} method.`);
    }
    self._entries.push(Object.freeze({phase, index, label, strategy}));
    return self;
  }

  /**
   * Stack a strategy which rewrites the reply or its tool calls (model-response seam).
   *
   * The strategy's `modelResponse(context)` may return nothing, a rewrite object
   * `{content?, toolCalls?}`, or an array of them. See DEVELOPING.md.
   *
   * @param {Object} strategy The rewrite strategy to stack.
   * @return {HookSet} The set, for chaining.
   * @throws {Error} If the strategy is not an object with a function `modelResponse`.
   */
  addRewriteStrategy(strategy) {
    const self = this;
    return self._add(PHASE_REWRITE, ["modelResponse"], strategy);
  }

  /**
   * Stack a strategy which answers a tool call without running it (model-response seam).
   *
   * The strategy's `modelResponse(context)` may return nothing, an answer object
   * `{callId, text}`, or an array of them (one per call it answers). See DEVELOPING.md.
   *
   * @param {Object} strategy The answer strategy to stack.
   * @return {HookSet} The set, for chaining.
   * @throws {Error} If the strategy is not an object with a function `modelResponse`.
   */
  addAnswerStrategy(strategy) {
    const self = this;
    return self._add(PHASE_ANSWER, ["modelResponse"], strategy);
  }

  /**
   * Stack a strategy which asks the model to try again (model-response seam).
   *
   * The strategy's `modelResponse(context)` may return nothing, a message string to re-ask the
   * model with, or an array of them; the first non-empty message takes effect. The wrap-up
   * round ignores re-prompt strategies. See DEVELOPING.md.
   *
   * @param {Object} strategy The re-prompt strategy to stack.
   * @return {HookSet} The set, for chaining.
   * @throws {Error} If the strategy is not an object with a function `modelResponse`.
   */
  addRepromptStrategy(strategy) {
    const self = this;
    return self._add(PHASE_REPROMPT, ["modelResponse"], strategy);
  }

  /**
   * Stack a strategy which injects a transient user message (both seams).
   *
   * The strategy may implement `modelResponse` (message added before tools run), `toolRound`
   * (message added after the round, e.g. the all-failed-round nudge), or both; each returns
   * nothing, a message string or an array of message strings. The message never enters the
   * stored history. See DEVELOPING.md.
   *
   * @param {Object} strategy The inject strategy to stack.
   * @return {HookSet} The set, for chaining.
   * @throws {Error} If the strategy provides neither a function `modelResponse` nor a function
   *     `toolRound`.
   */
  addInjectStrategy(strategy) {
    const self = this;
    return self._add(PHASE_INJECT, ["modelResponse", "toolRound"], strategy);
  }

  /**
   * Stack a strategy which ends the turn as a resumable checkpoint (both seams).
   *
   * The strategy may implement `modelResponse`, `toolRound` or both; each returns nothing,
   * `true` (wrap up and resolve as a resumable checkpoint) or `{error: string}` (reject the
   * turn immediately with that error, without another model call). At most one checkpoint takes
   * effect per turn; the turn-max-tools limit wins a tie. See DEVELOPING.md.
   *
   * @param {Object} strategy The checkpoint strategy to stack.
   * @return {HookSet} The set, for chaining.
   * @throws {Error} If the strategy provides neither a function `modelResponse` nor a function
   *     `toolRound`.
   */
  addCheckpointStrategy(strategy) {
    const self = this;
    return self._add(PHASE_CHECKPOINT, ["modelResponse", "toolRound"], strategy);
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

/** States of the round processor automaton. */
const STATE_NEW_RESPONSE = 0;
const STATE_MODEL_ERROR = 1;
const STATE_MODEL_CANCELLED = 2;
const STATE_MODEL_PARSE_RESPONSE = 3;
const STATE_TRUNCATED = 4;
const STATE_CONFORMANT_RESPONSE = 5;
const STATE_TOOLS_PENDING = 6;
const STATE_RESPONSE_BUILD = 7;
const STATE_DONE = 8;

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
     * State of the turn at the time the context was built.
     *
     * @private
     * @type {TurnState}
     */
    self._budgetState = state;
    /**
     * Most tool calls allowed in the turn, if any.
     *
     * @private
     * @type {Optional<number>}
     */
    self._turnMaxTools = turnMaxTools;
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
    self._tools = Object.freeze({isLookup: (name) => self._isLookup(name)});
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
   * The returned object is frozen; `toolCallsRemaining` is Infinity when the turn has no cap.
   *
   * @return {Object} Frozen `{toolCallsRemaining, failedRoundStreak}`.
   */
  getBudget() {
    const self = this;
    return Object.freeze({
      toolCallsRemaining: calculateToolCallsRemaining(self._turnMaxTools, self._budgetState),
      failedRoundStreak: self._budgetState.getFailedRounds(),
    });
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
     * State of the turn at the time the context was built.
     *
     * @private
     * @type {TurnState}
     */
    self._budgetState = state;
    /**
     * Most tool calls allowed in the turn, if any.
     *
     * @private
     * @type {Optional<number>}
     */
    self._turnMaxTools = turnMaxTools;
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
   * @return {Object} Frozen `{toolCallsRemaining, failedRoundStreak}`.
   */
  getBudget() {
    const self = this;
    return Object.freeze({
      toolCallsRemaining: calculateToolCallsRemaining(self._turnMaxTools, self._budgetState),
      failedRoundStreak: self._budgetState.getFailedRounds(),
    });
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
   * @param {Array<string>} injections User messages to append before the round proceeds.
   */
  constructor(response, toolCalls, answers, reprompt, injections) {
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
    const injectionsArg = injections;
    self._injections = Object.freeze((injectionsArg === undefined ? [] : injectionsArg).slice());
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
   * @return {Array<string>} The injections, in the order the strategies returned them.
   */
  getInjections() {
    const self = this;
    return self._injections.slice();
  }
}

/**
 * Immutable plan for one round of a turn.
  *
  * @private
 */
class RoundPlan {
  /**
   * Create a plan.
   *
   * @param {Optional<string>} toolChoice Tool choice to send, empty to send none.
   * @param {boolean} isFinal True if this is the wrap-up round at the turn max tools limit.
   */
  constructor(toolChoice, isFinal) {
    const self = this;
    /**
     * Tool choice to send.
     *
     * @private
     * @type {Optional<string>}
     */
    self._toolChoice = toolChoice;
    /**
     * True for the wrap-up round.
     *
     * @private
     * @type {boolean}
     */
    self._isFinal = isFinal;
    Object.freeze(self);
  }

  /**
   * Get the tool choice to send.
   *
   * @return {Optional<string>} The choice, empty if tool choice is not sent.
   */
  getToolChoice() {
    const self = this;
    return self._toolChoice;
  }

  /**
   * Determine if this is the wrap-up round.
   *
   * @return {boolean} True if the turn max tools limit was reached.
   */
  isFinal() {
    const self = this;
    return self._isFinal;
  }
}

/**
 * Immutable tool call checked before it runs.
  *
  * @private
 */
class PreparedToolCall {
  /**
   * Create a prepared call.
   *
   * @param {ToolCall} call The call the model made.
   * @param {Optional<Tool>} tool The tool to run, empty if the name is unknown.
   * @param {Object} parsedArguments Parsed arguments, an empty object if they were malformed.
   * @param {Optional<string>} error Built-in error text, empty if the call can run.
   * @param {*} loggedArguments Arguments for the log: parsed, or the raw text if malformed.
   */
  constructor(call, tool, parsedArguments, error, loggedArguments) {
    const self = this;
    /**
     * The call the model made.
     *
     * @private
     * @type {ToolCall}
     */
    self._call = call;
    /**
     * The tool to run.
     *
     * @private
     * @type {Optional<Tool>}
     */
    self._tool = tool;
    /**
     * Parsed arguments.
     *
     * @private
     * @type {Object}
     */
    self._arguments = parsedArguments;
    /**
     * Built-in error text.
     *
     * @private
     * @type {Optional<string>}
     */
    self._error = error;
    /**
     * Arguments for the log.
     *
     * @private
     * @type {*}
     */
    self._loggedArguments = loggedArguments;
    Object.freeze(self);
  }

  /**
   * Get the call the model made.
   *
   * @return {ToolCall} The call.
   */
  getCall() {
    const self = this;
    return self._call;
  }

  /**
   * Get the tool to run.
   *
   * @return {Optional<Tool>} The tool, empty if the name is unknown.
   */
  getTool() {
    const self = this;
    return self._tool;
  }

  /**
   * Get the parsed arguments.
   *
   * @return {Object} Arguments, an empty object if they were malformed.
   */
  getArguments() {
    const self = this;
    return self._arguments;
  }

  /**
   * Get why the call cannot run.
   *
   * @return {Optional<string>} Built-in error text, empty if the call can run.
   */
  getError() {
    const self = this;
    return self._error;
  }

  /**
   * Get the arguments as they belong in the log.
   *
   * @return {*} The parsed arguments or the raw text if they were malformed.
   */
  getLoggedArguments() {
    const self = this;
    return self._loggedArguments;
  }
}

/**
 * Immutable outcome of the model call of one round.
 *
 * On success the error is empty. On failure the prompt and content may be empty.
  *
  * @private
 */
class AgentTurnResponse {
  /**
   * Create a new outcome.
   *
   * @param {AgentTurnResponseBuilder} builder Builder to copy values from.
   */
  constructor(builder) {
    const self = this;
    /**
     * Prompt returned by the model.
     *
     * @private
     * @type {Optional<Prompt>}
     */
    self._prompt = builder.getPrompt();
    /**
     * Complete response text.
     *
     * @private
     * @type {Optional<string>}
     */
    self._content = builder.getContent();
    /**
     * What the call threw, or empty on success.
     *
     * @private
     * @type {Optional<Error>}
     */
    self._error = builder.getError();
    /**
     * Plan the round followed.
     *
     * @private
     * @type {RoundPlan}
     */
    self._plan = builder.getPlan().getValue();
    /**
     * Effective tool calls to use instead of the prompt's, when helper strategies rewrote them,
     * empty when the prompt's calls stand.
     *
     * @private
     * @type {Optional<Array<ToolCall>>}
     */
    self._toolCalls = builder.getToolCalls();
    /**
     * Whether a helper strategy asked the turn to ask the model again instead of running tools.
     *
     * @private
     * @type {boolean}
     */
    self._isReprompt = builder.getIsReprompt();
    Object.freeze(self);
  }

  /**
   * Get the prompt returned by the model.
   *
   * @return {Optional<Prompt>} The prompt, empty if sending threw.
   */
  getPrompt() {
    const self = this;
    return self._prompt;
  }

  /**
   * Get the complete response text.
   *
   * @return {Optional<string>} The content, empty on failure.
   */
  getContent() {
    const self = this;
    return self._content;
  }

  /**
   * Get the effective tool calls to use instead of the prompt's, if any.
   *
   * @return {Optional<Array<ToolCall>>} The effective calls, or empty when the prompt's stand.
   */
  getToolCalls() {
    const self = this;
    return self._toolCalls;
  }

  /**
   * Determine if a helper strategy asked the turn to ask the model again this round.
   *
   * @return {boolean} True when this round should be re-asked rather than run.
   */
  getIsReprompt() {
    const self = this;
    return self._isReprompt;
  }

  /**
   * Get what the call threw.
   *
   * @return {Optional<Error>} The error, or empty on success.
   */
  getError() {
    const self = this;
    return self._error;
  }

  /**
   * Get the plan the round followed.
   *
   * @return {RoundPlan} The plan.
   */
  getPlan() {
    const self = this;
    return self._plan;
  }
}

/**
 * Builder for an immutable AgentTurnResponse.
 *
 * @example
 * const responseBuilder = new AgentTurnResponseBuilder();
 * responseBuilder.setPlan(plan);
 * responseBuilder.setContent("Hello");
 * const response = responseBuilder.build();
  *
  * @private
 */
class AgentTurnResponseBuilder {
  /**
   * Create a builder with no prompt, content, error or plan.
   */
  constructor() {
    const self = this;
    /**
     * Prompt returned by the model, or empty if unset.
     *
     * @private
     * @type {Optional<Prompt>}
     */
    self._prompt = makeEmpty();
    /**
     * Complete response text, or empty if unset.
     *
     * @private
     * @type {Optional<string>}
     */
    self._content = makeEmpty();
    /**
     * What the call threw, or empty on success.
     *
     * @private
     * @type {Optional<Error>}
     */
    self._error = makeEmpty();
    /**
     * Plan the round followed, or empty if unset.
     *
     * @private
     * @type {Optional<RoundPlan>}
     */
    self._plan = makeEmpty();
    /**
     * Effective tool calls replacing the prompt's, or empty.
     *
     * @private
     * @type {Optional<Array<ToolCall>>}
     */
    self._toolCalls = makeEmpty();
    /**
     * Whether this response asks the turn to re-ask the model instead of running tools.
     *
     * @private
     * @type {boolean}
     */
    self._isReprompt = false;
  }

  /**
   * Get the prompt returned by the model.
   *
   * @return {Optional<Prompt>} The prompt, empty if not set.
   */
  getPrompt() {
    const self = this;
    return self._prompt;
  }

  /**
   * Get the complete response text.
   *
   * @return {Optional<string>} The content, empty if not set.
   */
  getContent() {
    const self = this;
    return self._content;
  }

  /**
   * Get what the call threw.
   *
   * @return {Optional<*>} The error, empty if not set.
   */
  getError() {
    const self = this;
    return self._error;
  }

  /**
   * Get the plan the round followed.
   *
   * @return {Optional<RoundPlan>} The plan, empty if not set.
   */
  getPlan() {
    const self = this;
    return self._plan;
  }

  /**
   * Set the prompt returned by the model.
   *
   * @param {Prompt} prompt The prompt.
   * @throws {Error} If prompt is null or undefined. Use setNoPrompt for none.
   */
  setPrompt(prompt) {
    const self = this;
    assertGiven(prompt, "Prompt");
    self._prompt = makeOptionalOf(prompt);
  }

  /**
   * Record that there is no prompt.
   */
  setNoPrompt() {
    const self = this;
    self._prompt = makeEmpty();
  }

  /**
   * Set the complete response text.
   *
   * @param {string} content The content.
   * @throws {Error} If content is null or undefined. Use setNoContent for none.
   */
  setContent(content) {
    const self = this;
    assertGiven(content, "Content");
    self._content = makeOptionalOf(content);
  }

  /**
   * Record that there is no content.
   */
  setNoContent() {
    const self = this;
    self._content = makeEmpty();
  }

  /**
   * Set what the call threw.
   *
   * @param {*} error The error.
   * @throws {Error} If error is null or undefined. Use setNoError for none.
   */
  setError(error) {
    const self = this;
    assertGiven(error, "Error");
    self._error = makeOptionalOf(error);
  }

  /**
   * Record that the call succeeded.
   */
  setNoError() {
    const self = this;
    self._error = makeEmpty();
  }

  /**
   * Set the plan the round followed.
   *
   * @param {RoundPlan} plan The plan.
   */
  setPlan(plan) {
    const self = this;
    self._plan = makeOptionalOf(plan);
  }

  /**
   * Set the effective tool calls, or none to let the prompt's calls stand.
   *
   * @param {Array<ToolCall>} toolCalls The calls to use instead of the prompt's.
   */
  setToolCalls(toolCalls) {
    const self = this;
    self._toolCalls = makeOptionalOf(Object.freeze(toolCalls.slice()));
  }

  /**
   * Get the effective tool calls, or empty when the prompt's calls stand.
   *
   * @return {Optional<Array<ToolCall>>} The effective calls, or empty.
   */
  getToolCalls() {
    const self = this;
    return self._toolCalls;
  }

  /**
   * Record that this response asks the turn to re-ask the model this round.
   *
   * @param {boolean} flag True to mark the response as a re-prompt.
   */
  setIsReprompt(flag) {
    const self = this;
    requireBoolean(flag, "Is reprompt");
    self._isReprompt = flag;
  }

  /**
   * Get whether this response asks the turn to re-ask the model.
   *
   * @return {boolean} True when this round should be re-asked.
   */
  getIsReprompt() {
    const self = this;
    return self._isReprompt;
  }

  /**
   * Build the immutable outcome.
   *
   * @return {AgentTurnResponse} A new outcome with the values set so far.
   */
  build() {
    const self = this;
    return new AgentTurnResponse(self);
  }
}

/**
 * Automaton which turns a model response into a round outcome.
 *
 * States: STATE_NEW_RESPONSE routes on the error and cancellation of the raw response;
 * STATE_MODEL_ERROR builds a response carrying the error; STATE_MODEL_CANCELLED builds one for
 * the cancelled turn; STATE_MODEL_PARSE_RESPONSE routes on the finish reason; STATE_TRUNCATED
 * handles a response cut off at the output limit (never runs its tool calls);
 * STATE_CONFORMANT_RESPONSE marks a complete response; STATE_TOOLS_PENDING logs the output and
 * runs any tool calls; STATE_RESPONSE_BUILD builds the response for the round; STATE_DONE.
 */
class RoundProcessor {
  /**
   * @param {Agent} agent The agent the round runs for.
   * @param {TurnState} state State of the turn.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<Object>} messages Conversation to send and extend.
   * @param {RoundPlan} plan Plan of the round.
   * @param {AgentTurnResponse} modelResponse The response from the model call.
   * @param {number} round Number of the round starting at 1.
   */
  constructor(agent, state, turn, messages, plan, modelResponse, round) {
    const self = this;
    self._agent = agent;
    self._state = state;
    self._turn = turn;
    self._messages = messages;
    self._plan = plan;
    self._modelResponse = modelResponse;
    self._round = round;
    self._effectiveToolCalls = makeEmpty();
    self._response = null;
    self._current = STATE_NEW_RESPONSE;
    self._handlers = {
      [STATE_NEW_RESPONSE]: () => self._processNewResponse(),
      [STATE_MODEL_ERROR]: () => self._processModelError(),
      [STATE_MODEL_CANCELLED]: () => self._processModelCancelled(),
      [STATE_MODEL_PARSE_RESPONSE]: () => self._processParseResponse(),
      [STATE_TRUNCATED]: () => self._processTruncated(),
      [STATE_CONFORMANT_RESPONSE]: () => self._processConformantResponse(),
      [STATE_TOOLS_PENDING]: () => self._processToolsPending(),
      [STATE_RESPONSE_BUILD]: () => self._processResponseBuild(),
    };
  }

  /**
   * Run the automaton until the outcome settles.
   *
   * @return {Promise<AgentTurnResponse>} The outcome of the round.
   */
  async run() {
    const self = this;
    while (self._current !== STATE_DONE) {
      self._current = await self._step();
    }
    return self._response;
  }

  /**
   * Run one state and return the next state.
   *
   * @return {Promise<number>} The next state.
   */
  async _step() {
    const self = this;
    const handler = self._handlers[self._current];
    if (handler === undefined) {
      throw new Error(`Unknown round processor state: ${self._current}.`);
    }
    return handler();
  }

  /**
   * Route the raw response on its error and cancellation.
   *
   * @return {number} The next state.
   */
  _processNewResponse() {
    const self = this;
    if (self._state.isCancelled()) {
      return STATE_MODEL_CANCELLED;
    } else {
      return self._modelResponse.getError().doIf(
        () => STATE_MODEL_ERROR,
        () => STATE_MODEL_PARSE_RESPONSE,
      );
    }
  }

  /**
   * Settle a response which carried an error.
   *
   * @return {number} STATE_DONE.
   */
  _processModelError() {
    const self = this;
    return self._settleWithModelResponse();
  }

  /**
   * Settle a response for a turn which was cancelled.
   *
   * @return {number} STATE_DONE.
   */
  _processModelCancelled() {
    const self = this;
    return self._settleWithModelResponse();
  }

  /**
   * Build the response the round settled with, keeping plan, prompt, content and error.
   *
   * @return {number} STATE_DONE.
   */
  _settleWithModelResponse() {
    const self = this;
    const builder = new AgentTurnResponseBuilder();
    builder.setPlan(self._plan);
    self._modelResponse.getPrompt().doIfPresent((x) => builder.setPrompt(x));
    self._modelResponse.getContent().doIfPresent((x) => builder.setContent(x));
    self._modelResponse.getError().doIfPresent((x) => builder.setError(x));
    self._modelResponse.getToolCalls().doIfPresent((x) => builder.setToolCalls(x));
    if (self._modelResponse.getIsReprompt()) {
      builder.setIsReprompt(true);
    }
    self._response = builder.build();
    return STATE_DONE;
  }

  /**
   * Get the finish reason of the model response.
   *
   * @return {Optional<string>} The finish reason, empty if unreported or there is no prompt.
   */
  _getFinishReason() {
    const self = this;
    return self._modelResponse.getPrompt().doIf(
      (prompt) => prompt.getFinishReason(),
      () => makeEmpty(),
    );
  }

  /**
   * Get the effective tool calls of the round.
   *
   * @return {Array<ToolCall>} The calls, empty if there are none. Uses the response rebuilt by
   *     the helper strategies when one ran, else the prompt's calls.
   */
  _getToolCalls() {
    const self = this;
    return self._effectiveToolCalls.doIf(
      (x) => x,
      () => getResponseToolCalls(self._modelResponse),
    );
  }

  /**
   * Route on the provider finish reason.
   *
   * @return {number} The next state.
   */
  _processParseResponse() {
    const self = this;
    const finishReasonMaybe = self._getFinishReason();
    if (finishReasonMaybe.getIsPresent() && finishReasonMaybe.getValue() === "length") {
      return STATE_TRUNCATED;
    } else {
      return STATE_CONFORMANT_RESPONSE;
    }
  }

  /**
   * Handle a response cut off at the output limit.
   *
   * A response holding tool calls never runs them: the calls may be half-written, so the round
   * settles as a failure. A text answer is kept with a truncation marker appended.
   *
   * @return {number} The next state.
   */
  _processTruncated() {
    const self = this;
    const builder = new AgentTurnResponseBuilder();
    builder.setPlan(self._plan);
    self._modelResponse.getPrompt().doIfPresent((x) => builder.setPrompt(x));
    if (self._getToolCalls().length > 0) {
      builder.setError(new Error(LENGTH_LIMIT_TOOLS_ERROR));
      self._response = builder.build();
      return STATE_DONE;
    } else {
      const note = self._modelResponse.getContent().getValueOrDefault("") + LENGTH_LIMIT_NOTE;
      builder.setContent(note);
      self._modelResponse = builder.build();
      return STATE_TOOLS_PENDING;
    }
  }

  /**
   * Pass a complete response to the tools step.
   *
   * @return {number} STATE_TOOLS_PENDING.
   */
  _processConformantResponse() {
    const self = this;
    return STATE_TOOLS_PENDING;
  }

  /**
   * Run the model-response helper strategies, log the model output and run any tool calls.
   *
   * Helper strategies run before anything is logged or run. A strategy asking to re-ask the
   * model injects a transient user message and ends the round with a re-prompt marker, which
   * makes the turn continue without tools. A rewrite replaces the logged content and calls.
   *
   * @return {Promise<number>} STATE_RESPONSE_BUILD.
   */
  async _processToolsPending() {
    const self = this;
    if (self._modelResponse.getError().getIsPresent() || self._state.isCancelled()) {
      return STATE_RESPONSE_BUILD;
    }
    const outcome = self._agent._runModelResponseHelpers(
      self._state,
      self._modelResponse,
      self._round,
    );
    self._modelResponse = outcome.getResponse();
    self._effectiveToolCalls = makeOptionalOf(outcome.getToolCalls());
    self._agent._addHelperMessages(self._state, self._messages, outcome.getInjections());
    const reprompt = outcome.getReprompt();
    if (reprompt.getIsPresent()) {
      const message = {role: "user", content: reprompt.getValue()};
      self._messages.push(message);
      self._state.addInjectedMessage(message);
      self._state.recordRoundOutcome(false);
      return STATE_RESPONSE_BUILD;
    }
    const toolCalls = self._getToolCalls();
    self._agent._recordModelOutput(self._state, self._turn, self._modelResponse, toolCalls);
    if (toolCalls.length > 0 && !self._plan.isFinal()) {
      const content = self._modelResponse.getContent().getValueOrDefault("");
      await self._agent._runToolCalls(
        self._state,
        self._turn,
        self._messages,
        content,
        toolCalls,
        outcome.getAnswers(),
        self._round,
      );
    }
    return STATE_RESPONSE_BUILD;
  }

  /**
   * Build the response the round settled with.
   *
   * @return {number} STATE_DONE.
   */
  _processResponseBuild() {
    const self = this;
    return self._settleWithModelResponse();
  }
}

/**
 * Runs the rounds of one turn until it settles.
 *
 * Make one per turn. It counts rounds and remembers whether the turn settled. The lambdas it is
 * given take no parameters, so the data of the current round is read back from the settler:
 * getLatestResponse and getRounds are current by the time resolveState is called.
  *
  * @private
 */
class TurnSettler {
  /**
   * Create a settler.
   *
   * @param {function(): Promise<AgentTurnResponse>} executeTurn Makes one round without
   *     parameters.
   * @param {function(): boolean} resolveState Records the latest round and returns true if the
   *     turn is over and false if another round is needed.
   */
  constructor(executeTurn, resolveState) {
    const self = this;
    /**
     * Makes one round.
     *
     * @private
     * @type {function(): Promise<AgentTurnResponse>}
     */
    self._executeTurn = executeTurn;
    /**
     * Records a round and says if the turn is over.
     *
     * @private
     * @type {function(): boolean}
     */
    self._resolveState = resolveState;
    /**
     * Rounds made so far.
     *
     * @private
     * @type {number}
     */
    self._rounds = 0;
    /**
     * True once the turn is over.
     *
     * @private
     * @type {boolean}
     */
    self._settled = false;
    /**
     * Outcome of the latest round.
     *
     * @private
     * @type {Optional<AgentTurnResponse>}
     */
    self._latestResponse = makeEmpty();
  }

  /**
   * Get the number of rounds made so far including the current one.
   *
   * @return {number} Round count.
   */
  getRounds() {
    const self = this;
    return self._rounds;
  }

  /**
   * Get the outcome of the latest round.
   *
   * @return {Optional<AgentTurnResponse>} The outcome or null before the first round.
   */
  getLatestResponse() {
    const self = this;
    return self._latestResponse;
  }

  /**
   * Determine if the turn is over.
   *
   * @return {boolean} True if the last round settled the turn.
   */
  getSettled() {
    const self = this;
    return self._settled;
  }

  /**
   * Run rounds until the turn settles.
   *
   * @return {Promise<void>} Resolves once the turn has settled.
   */
  async settle() {
    const self = this;
    while (!self._settled) {
      self._rounds += 1;
      self._latestResponse = makeOptionalOf(await self._executeTurn());
      self._settled = self._resolveState();
    }
  }
}

/**
 * Immutable facts about a finished round which decide what the turn does next.
 *
 * @private
 */
class AgentStateDiagnostics {
  /**
   * Check the state of a turn and the outcome of its latest round.
   *
   * @param {TurnState} state State of the turn.
   * @param {AgentTurnResponse} response Outcome of the round.
   */
  constructor(state, response) {
    const self = this;
    /**
     * Whether the model asked for tools.
     *
     * @private
     * @type {boolean}
     */
    self._hasToolCalls = getResponseToolCalls(response).length > 0;
    /**
     * Whether the turn was cancelled.
     *
     * @private
     * @type {boolean}
     */
    self._isCancelled = state.isCancelled();
    /**
     * Whether the round failed.
     *
     * @private
     * @type {boolean}
     */
    self._hasError = response.getError().getIsPresent();
    /**
     * Whether a helper strategy asked the turn to ask the model again this round.
     *
     * @private
     * @type {boolean}
     */
    self._isReprompt = response.getIsReprompt();
    const isHealthy = !self._isCancelled && !self._hasError;
    const wantsMoreTools = self._hasToolCalls && !response.getPlan().isFinal();
    /**
     * Whether another round is needed.
     *
     * @private
     * @type {boolean}
     */
    self._stateTurnContinues = isHealthy && (wantsMoreTools || self._isReprompt);
    Object.freeze(self);
  }

  /**
   * Get whether the model asked for tools.
   *
   * @return {boolean} True if the round has tool calls.
   */
  getHasToolCalls() {
    const self = this;
    return self._hasToolCalls;
  }

  /**
   * Get whether the turn was cancelled.
   *
   * @return {boolean} True if cancelled.
   */
  getIsCancelled() {
    const self = this;
    return self._isCancelled;
  }

  /**
   * Get whether the round failed.
   *
   * @return {boolean} True if the round has an error.
   */
  getHasError() {
    const self = this;
    return self._hasError;
  }

  /**
   * Get whether another round is needed.
   *
   * @return {boolean} True if the turn continues.
   */
  getStateTurnContinues() {
    const self = this;
    return self._stateTurnContinues;
  }
}

/**
 * Immutable agent. Make one with AgentBuilder.
 *
 * Without tools, a send is a single model call. With tools, a send loops: the model asks for
 * tools, the agent runs them and sends the results back until the model answers. Each send is
 * independent of earlier ones.
 *
 * The callbacks of an agent are its own and independent of those on the ModelBuilder, which take
 * a Prompt and fire for every model call whoever makes it. A UI using both sees both sets.
 */
class Agent {
  /**
   * Create an agent from a builder. Use AgentBuilder.build instead of calling this directly.
   *
   * Values are copied off the builder so later builder changes do not affect this agent.
   *
   * @param {AgentBuilder} builder Builder with a model set.
   */
  constructor(builder) {
    const self = this;
    /**
     * Model this agent sends to.
     *
     * @private
     * @type {Model}
     */
    self._model = builder.getModel().getValue();
    /**
     * Tools offered to the model.
     *
     * @private
     * @type {Array<Tool>}
     */
    self._tools = builder.getTools();
    /**
     * Tools by name.
     *
     * @private
     * @type {Map<string, Tool>}
     */
    self._toolsByName = new Map(self._tools.map((x) => [x.getName(), x]));
    /**
     * Tool definitions sent to the model.
     *
     * @private
     * @type {Array<Object>}
     */
    self._toolDefinitions = Object.freeze(self._tools.map((x) => x.getDefinition()));
    /**
     * Most tool calls in one turn or null for no maximum.
     *
     * @private
     * @type {Optional<number>}
     */
    self._turnMaxTools = builder.getTurnMaxTools();
    /**
     * Maximum number of characters kept from a tool result, or null for no cap.
     *
     * @private
     * @type {Optional<number>}
     */
    self._maxToolResultChars = builder.getMaxToolResultChars();
    /**
     * Helper strategies to run at the two seams, in phase order.
     *
     * @private
     * @type {Array<Object>}
     */
    self._helperEntries = builder.getHooks()._getEntries();
    /**
     * Tool choice, one of the AgentToolChoice values.
     *
     * @private
     * @type {string}
     */
    self._toolChoice = builder.getToolChoice();
    /**
     * Whether tool calls run without asking.
     *
     * @private
     * @type {boolean}
     */
    self._autoApprove = builder.getAutoApprove();
    /**
     * Callbacks for UI.
     *
     * @private
     * @type {AgentCallbacks}
     */
    self._callbacks = new AgentCallbacks(builder);
    Object.freeze(self);
  }

  /**
   * Get the tools offered to the model.
   *
   * @return {Array<Tool>} Frozen list in the order added.
   */
  getTools() {
    const self = this;
    return self._tools;
  }

  /**
   * Get the model this agent sends to.
   *
   * @return {Model} The model.
   */
  getModel() {
    const self = this;
    return self._model;
  }

  /**
   * Get the conversation history kept by the underlying model, oldest first.
   *
   * @return {Array<Object>} The stored messages.
   */
  getHistory() {
    const self = this;
    return self._model.getHistory();
  }

  /**
   * Drop all stored history messages from the underlying model.
   */
  clearHistory() {
    const self = this;
    self._model.clearHistory();
  }

  /**
   * Get the most tool calls allowed in one turn.
   *
   * @return {Optional<number>} The maximum or null if there is none.
   */
  getTurnMaxTools() {
    const self = this;
    return self._turnMaxTools;
  }

  /**
   * Get the maximum number of characters kept from a tool result.
   *
   * @return {Optional<number>} The maximum, or null if there is no cap.
   */
  getMaxToolResultChars() {
    const self = this;
    return self._maxToolResultChars;
  }

  /**
   * Get the helper strategies stacked on this agent.
   *
   * @return {Array<Object>} Copy of the strategies, in registration order per phase.
   */
  getHelperStrategies() {
    const self = this;
    return self._helperEntries.map((x) => x.strategy);
  }

  /**
   * Determine if a tool is marked as a lookup.
   *
   * @private
   * @param {string} name The tool's name.
   * @return {boolean} True if the tool exists and is marked as a lookup.
   */
  _lookupProbe(name) {
    const self = this;
    const tool = self._toolsByName.get(name);
    return tool !== undefined && tool.getIsLookup();
  }

  /**
   * Get the tool choice.
   *
   * @return {string} "auto", "required" or "none".
   */
  getToolChoice() {
    const self = this;
    return self._toolChoice;
  }

  /**
   * Get whether tool calls run without asking.
   *
   * @return {boolean} True if auto approve is on.
   */
  getAutoApprove() {
    const self = this;
    return self._autoApprove;
  }

  /**
   * Get the onThinkingStart.
   *
   * @return {function(Turn): void} Callback for onThinkingStart, a no-op by default.
   */
  getOnThinkingStart() {
    const self = this;
    return self._callbacks.getOnThinkingStart();
  }

  /**
   * Get the onThinkingEnd.
   *
   * @return {function(Turn): void} Callback for onThinkingEnd, a no-op by default.
   */
  getOnThinkingEnd() {
    const self = this;
    return self._callbacks.getOnThinkingEnd();
  }

  /**
   * Get the onReasoning.
   *
   * @return {function(Turn): void} Callback for onReasoning, a no-op by default.
   */
  getOnReasoning() {
    const self = this;
    return self._callbacks.getOnReasoning();
  }

  /**
   * Get the onToolProposal.
   *
   * @return {function(Turn, ToolRequest): void} Callback for onToolProposal, a no-op by default.
   */
  getOnToolProposal() {
    const self = this;
    return self._callbacks.getOnToolProposal();
  }

  /**
   * Get the onToolExecuting.
   *
   * @return {function(Turn, ToolRequest): void} Callback for onToolExecuting, a no-op by default.
   */
  getOnToolExecuting() {
    const self = this;
    return self._callbacks.getOnToolExecuting();
  }

  /**
   * Get the onToolResults.
   *
   * @return {function(Turn): void} Callback for onToolResults, a no-op by default.
   */
  getOnToolResults() {
    const self = this;
    return self._callbacks.getOnToolResults();
  }

  /**
   * Get the onResponse.
   *
   * @return {function(Turn): void} Callback for onResponse, a no-op by default.
   */
  getOnResponse() {
    const self = this;
    return self._callbacks.getOnResponse();
  }

  /**
   * Get the onError.
   *
   * @return {function(Turn): void} Callback for onError, a no-op by default.
   */
  getOnError() {
    const self = this;
    return self._callbacks.getOnError();
  }

  /**
   * Get the onRetry.
   *
   * @return {function(Turn): void} Callback for onRetry, a no-op by default.
   */
  getOnRetry() {
    const self = this;
    return self._callbacks.getOnRetry();
  }

  /**
   * Get the onCheckpoint.
   *
   * @return {function(Turn): void} Callback for onCheckpoint, a no-op by default.
   */
  getOnCheckpoint() {
    const self = this;
    return self._callbacks.getOnCheckpoint();
  }

  /**
   * Send a message. The work starts on the next microtask.
   *
   * @example
   * const turn = agent.send("What is 5 + 5?");
   * const log = await turn.getCompleteLog();
   *
   * @param {string} message Non-empty user message.
   * @return {Turn} Turn whose getCompleteLog resolves once the agent is done.
   */
  send(message) {
    const self = this;
    requireNonEmptyString(message, "Message");
    return self._start(message, makeEmpty());
  }

  /**
   * Continue a turn which ended at the turn max tools limit.
   *
   * The new turn starts from the conversation the earlier turn saved plus the new message, with
   * its tool call count at zero, and is otherwise like one from send, so it can itself end at the
   * limit and be resumed. The same turn can be resumed more than once to branch. This agent need
   * not be the one which ran the earlier turn, though its tools should suit the conversation.
   *
   * @example
   * const first = agent.send("Look at every file.");
   * await first.getCompleteLog();
   * if (first.isResumable()) {
   *   const second = agent.resume(first, "Please continue.");
   *   const log = await second.getCompleteLog();
   * }
   *
   * @param {Turn} checkpointTurn Turn where isResumable is true.
   * @param {string} message Non-empty user message.
   * @return {Turn} Turn whose getCompleteLog resolves once the agent is done.
   * @throws {Error} If the turn is not a Turn, is not resumable or the message is empty.
   */
  resume(checkpointTurn, message) {
    const self = this;
    if (!(checkpointTurn instanceof Turn)) {
      throw new Error("Turn must be a Turn.");
    }
    requireNonEmptyString(message, "Message");
    const saved = checkpointTurn.getConversation();
    if (!saved.getIsPresent()) {
      throw new Error("Turn is not a checkpoint and cannot be resumed.");
    }
    return self._start(message, saved);
  }

  /**
   * Start a turn on the next microtask.
   *
   * @private
   * @param {string} message The user message, already validated.
   * @param {Optional<Array<Object>>} history Messages which come before the user message, empty
   *     to seed from the model's history.
   * @return {Turn} The new turn.
   */
  _start(message, history) {
    const self = this;
    const state = new TurnState();
    const turn = new Turn(chatIdCounter.getNextChatId(), message, state);
    const seed = history.getValueOrDo(() => self._model.getHistory());
    const messages = [...seed, {role: "user", content: message}];

    Promise.resolve()
      .then(() => self._run(state, turn, messages))
      .catch((error) => self._failTurn(state, error));

    return turn;
  }

  /**
   * Log an unexpected internal failure and reject the turn so it does not hang.
   *
   * @private
   * @param {TurnState} state State to reject, which does nothing if it already settled.
   * @param {*} error The failure.
   */
  _failTurn(state, error) {
    const self = this;
    console.error("Gai internal error", error);
    state.reject(error);
  }

  /**
   * Run a turn and settle its state.
   *
   * The conversation is owned by this call alone. Each round calls the model once, runs any tools
   * it asked for and logs the outcome, until the state is settled.
   *
   * @private
   * @param {TurnState} state State to update and settle.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<Object>} messages The conversation to send, ending with the user message.
   */
  async _run(state, turn, messages) {
    const self = this;

    const settler = new TurnSettler(
      () => self._executeTurn(state, turn, messages, settler.getRounds()),
      () => self._resolveState(state, turn, messages, settler.getLatestResponse()),
    );
    await settler.settle();
  }

  /**
   * Plan a round: which tool choice to send and whether it is the wrap-up round.
   *
   * @private
   * @param {TurnState} state State holding the count of tool calls answered.
   * @param {number} round Number of the round starting at 1.
   * @return {RoundPlan} The plan.
   */
  _planRound(state, round) {
    const self = this;
    const isFinal = self._getIsFinal(state);
    return new RoundPlan(self._chooseToolChoice(isFinal, round), isFinal);
  }

  /**
   * Determine whether this round is the wrap-up round.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @return {boolean} True for the wrap-up round.
   */
  _getIsFinal(state) {
    const self = this;
    if (self._getIsLimitReached(state)) {
      return true;
    } else if (state.getHelperCheckpointRequested()) {
      return true;
    } else {
      return false;
    }
  }

  /**
   * Choose the tool choice to send for a round.
   *
   * Nothing is sent without tools. The wrap-up round is always none. Required applies to the
   * first round only because required on every round would force a tool call each time.
   *
   * @private
   * @param {boolean} isFinal True for the wrap-up round.
   * @param {number} round Number of the round starting at 1.
   * @return {Optional<string>} The tool choice, empty to send none.
   */
  _chooseToolChoice(isFinal, round) {
    const self = this;
    if (self._toolDefinitions.length === 0) {
      return makeEmpty();
    } else if (isFinal) {
      return makeOptionalOf(AgentToolChoice.NONE);
    } else if (self._toolChoice === AgentToolChoice.REQUIRED && round > 1) {
      return makeOptionalOf(AgentToolChoice.AUTO);
    } else {
      return makeOptionalOf(self._toolChoice);
    }
  }

  /**
   * Make one round: call the model and run the tools it asks for, capturing failure without
   * throwing.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<Object>} messages Conversation to send and extend.
   * @param {number} round Number of the round starting at 1.
   * @return {Promise<AgentTurnResponse>} The prompt, content and error where error
   *     is null on success.
   */
  async _executeTurn(state, turn, messages, round) {
    const self = this;
    const plan = self._planRound(state, round);

    const responseBuilder = new AgentTurnResponseBuilder();
    responseBuilder.setPlan(plan);

    if (state.isCancelled()) {
      return responseBuilder.build();
    } else if (state.getHelperStopError().getIsPresent() &&
        !self._getIsLimitReached(state)) {
      responseBuilder.setError(state.getHelperStopError().getValue());
      return responseBuilder.build();
    } else {
      try {
        return await self._callAndRun(state, turn, messages, plan, round);
      } catch (error) {
        responseBuilder.setError(makeErrorIfNone(error));
        return responseBuilder.build();
      }
    }
  }

  /**
   * Call the model and then run any requested tools, recording the result.
   *
   * Tools are not run in the wrap-up round, the final round of a turn, which happens when the
   * turn max tools limit or a helper strategy asks to stop: that round asks the model
   * for a plain-text summary with tools disabled. Nor are tools run once the turn is cancelled.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<Object>} messages Conversation to send and extend.
   * @param {RoundPlan} plan Plan of the round.
   * @param {number} round Number of the round starting at 1.
   * @return {Promise<AgentTurnResponse>} Outcome of the round.
   */
  async _callAndRun(state, turn, messages, plan, round) {
    const self = this;
    const modelResponse = await self._callModel(state, turn, messages, plan);
    const processor = new RoundProcessor(self, state, turn, messages, plan, modelResponse, round);
    return processor.run();
  }

  /**
   * Make one model call, racing it against cancel.
   *
   * Fires onThinkingStart before and onThinkingEnd after, whatever the outcome.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<Object>} messages Conversation so far.
   * @param {RoundPlan} plan Plan of the round.
   * @return {Promise<AgentTurnResponse>} Outcome with the prompt and content or the error.
   */
  async _callModel(state, turn, messages, plan) {
    const self = this;
    const responseBuilder = new AgentTurnResponseBuilder();
    responseBuilder.setPlan(plan);
    self._callbacks.thinkingStart(turn);
    try {
      const toSend = self._getMessagesToSend(state, messages, plan);
      const prompt = self._model._sendConversation(
        toSend,
        self._toolDefinitions,
        plan.getToolChoice(),
        makeOptionalOf(() => self._onModelRetry(state, turn)),
      );
      responseBuilder.setPrompt(prompt);
      state.setActivePrompt(prompt);
      const content = await raceAbort(prompt.getCompleteResponse(), state.getSignal());
      responseBuilder.setContent(content);
    } catch (e) {
      responseBuilder.setError(makeErrorIfNone(e));
    }
    self._callbacks.thinkingEnd(turn);

    return responseBuilder.build();
  }

  /**
   * Count a model retry on the turn and fire onRetry.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Turn} turn Turn passed to callbacks.
   */
  _onModelRetry(state, turn) {
    const self = this;
    state.addRetry();
    self._callbacks.retry(turn);
  }

  /**
   * Get the conversation to send for a round.
   *
   * The wrap-up round adds a user message which is sent for that round only: it is neither kept
   * in the conversation nor logged.
   *
   * @private
   * @param {TurnState} state State holding the count of tool calls answered.
   * @param {Array<Object>} messages Conversation so far.
   * @param {RoundPlan} plan Plan of the round.
   * @return {Array<Object>} The messages to send.
   */
  _getMessagesToSend(state, messages, plan) {
    const self = this;
    if (plan.isFinal()) {
      const wrapUp = {role: "user", content: self._makeWrapUpMessage(state)};
      return [...messages, wrapUp];
    } else {
      return messages;
    }
  }

  /**
   * Build the wrap-up user message for a final round.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @return {string} The message text.
   */
  _makeWrapUpMessage(state) {
    const self = this;
    if (self._getIsLimitReached(state)) {
      return makeWrapUpMessage(state.getToolCallCount());
    } else {
      return HELPER_CHECKPOINT_WRAP_UP;
    }
  }

  /**
   * Log what the model said in a round: its reasoning and its text.
   *
   * Text is logged if it is not empty or if the model asked for no tools.
   *
   * @private
   * @param {TurnState} state State to add to.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {AgentTurnResponse} modelResponse Outcome of the model call.
   * @param {Array<ToolCall>} toolCalls The effective tool calls of the round.
   */
  _recordModelOutput(state, turn, modelResponse, toolCalls) {
    const self = this;
    const content = modelResponse.getContent().getValueOrDefault("");

    getResponseReasoning(modelResponse).doIfPresent((reasoning) => {
      state.addResponse(new TurnResponse(TurnResponseType.REASONING, reasoning));
      self._callbacks.reasoning(turn);
    });

    const hasNoToolCalls = toolCalls.length === 0;
    if (content !== "" || hasNoToolCalls) {
      state.addResponse(new TurnResponse(TurnResponseType.CHAT, content));
    }
  }

  /**
   * Settle a turn state or ask for another round after one round has been made.
   *
   * @private
   * @param {TurnState} state State to update and settle.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<Object>} messages Conversation of the turn.
   * @param {Optional<AgentTurnResponse>} responseMaybe Outcome of the latest round.
   * @return {boolean} True if the state was resolved or rejected and false if another round
   *     is needed.
   * @throws {Error} If no round has been made.
   */
  _resolveState(state, turn, messages, responseMaybe) {
    const self = this;
    const response = responseMaybe.getValue();
    const diagnostics = new AgentStateDiagnostics(state, response);
    if (diagnostics.getStateTurnContinues()) {
      return self._resolveStateTurnContinues(state, turn, response);
    }
    self._recordHistory(messages, response, state);
    if (diagnostics.getIsCancelled()) {
      return self._resolveStateCancelled(state, turn, messages, response);
    } else if (diagnostics.getHasError()) {
      return self._resolveStateErrored(state, turn, response);
    } else if (!diagnostics.getHasToolCalls()) {
      return self._resolveStateNoToolCalls(state, turn, messages, response);
    } else {
      return self._resolveStateExhaustedToolCalls(state, turn, response);
    }
  }

  /**
   * Record the settled conversation on the model's history, if enabled.
   *
   * A turn which was cancelled at the turn max tools limit with every call answered counts as
   * completed; other cancels and errors count as failed turns and are only recorded when the
   * model's history include-failed-turns flag is set.
   *
   * @private
   * @param {Array<Object>} messages Conversation of the turn.
   * @param {AgentTurnResponse} response Outcome of the round.
   * @param {TurnState} state State the turn settled in.
   */
  _recordHistory(messages, response, state) {
    const self = this;
    const injected = state.getInjectedMessages();
    const noInjected = injected.length === 0;
    const recorded = noInjected ? messages : messages.filter((x) => !injected.includes(x));
    const failed = self._getIsFailed(messages, response, state);
    const assistantMaybe = self._getAssistantMessageMaybe(response, state);
    historyManager.recordHistory(self._model, recorded, assistantMaybe, failed);
  }

  /**
   * Determine if the turn was cancelled at the turn max tools limit with every call answered.
   *
   * @private
   * @param {Array<Object>} messages Conversation of the turn.
   * @param {AgentTurnResponse} response Outcome of the round.
   * @param {TurnState} state State the turn settled in.
   * @return {boolean} True if the turn was cancelled at the limit with every call answered.
   */
  _getIsCancelledAtLimit(messages, response, state) {
    const self = this;
    if (!state.isCancelled()) {
      return false;
    } else if (!self._getIsLimitReached(state)) {
      return false;
    } else if (!self._isEveryCallAnswered(messages)) {
      return false;
    } else {
      return true;
    }
  }

  /**
   * Determine if the turn failed and its conversation should not be recorded by default.
   *
   * A cancel at the turn max tools limit with every tool call answered counts as completed, not
   * as a failure; other cancels and errors are failures.
   *
   * @private
   * @param {Array<Object>} messages Conversation of the turn.
   * @param {AgentTurnResponse} response Outcome of the round.
   * @param {TurnState} state State the turn settled in.
   * @return {boolean} True if the turn failed or was cancelled, other than at the limit.
   */
  _getIsFailed(messages, response, state) {
    const self = this;
    if (self._getIsCancelledAtLimit(messages, response, state)) {
      return false;
    } else if (state.isCancelled()) {
      return true;
    } else if (response.getError().getIsPresent()) {
      return true;
    } else {
      return false;
    }
  }

  /**
   * Build the assistant message for the end of the turn, if there is one to record.
   *
   * @private
   * @param {AgentTurnResponse} response Outcome of the round.
   * @param {TurnState} state State the turn settled in.
   * @return {Optional<Object>} The assistant message, empty when the turn failed, was
   *     cancelled or produced nothing to record.
   */
  _getAssistantMessageMaybe(response, state) {
    const self = this;
    if (response.getError().getIsPresent() || state.isCancelled()) {
      return makeEmpty();
    } else {
      return historyManager.buildAssistantMessage(
        response.getContent(),
        getResponseToolCalls(response),
        getResponseReasoning(response),
        self._model.getHistoryIncludeReasoning(),
      );
    }
  }

  /**
   * Reject a turn which was cancelled.
   *
   * A cancel which lands once the turn max tools limit is reached and every tool call is answered
   * (in the wrap-up round or just before it starts) keeps the conversation so the finished tool
   * work can be resumed.
   *
   * @private
   * @param {TurnState} state State to reject.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<Object>} messages Conversation of the turn.
   * @param {AgentTurnResponse} response Outcome of the round.
   * @return {boolean} Always true as the state is settled.
   */
  _resolveStateCancelled(state, turn, messages, response) {
    const self = this;
    if (self._getIsCancelledAtLimit(messages, response, state)) {
      state.setConversation(messages);
    }
    state.reject(makeAbortError());
    return true;
  }

  /**
   * Reject a turn whose round failed.
   *
   * @private
   * @param {TurnState} state State to reject.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {AgentTurnResponse} response Outcome of the round, holding the error.
   * @return {boolean} Always true as the state is settled.
   */
  _resolveStateErrored(state, turn, response) {
    const self = this;
    self._rejectWithError(state, turn, response.getError());
    return true;
  }

  /**
   * Determine if the turn has answered as many tool calls as the turn max tools limit allows.
   *
   * @private
   * @param {TurnState} state State holding the count of tool calls answered.
   * @return {boolean} True if a limit is set and the count has reached it.
   */
  _getIsLimitReached(state) {
    const self = this;
    const maxMaybe = self._turnMaxTools;
    return maxMaybe.getIsPresent() && state.getToolCallCount() >= maxMaybe.getValue();
  }

  /**
   * Determine if every tool call in the conversation has a tool message answering it.
   *
   * Only the latest assistant message can have unanswered calls.
   *
   * @private
   * @param {Array<Object>} messages Conversation of the turn.
   * @return {boolean} True if no call is left unanswered.
   */
  _isEveryCallAnswered(messages) {
    const self = this;
    const lastAssistant = messages.map((x) => x.role).lastIndexOf("assistant");
    const latest = messages[lastAssistant];
    const calls = getArrayOrDefault(latest === undefined ? null : latest.tool_calls, []);
    const answeredIds = new Set(
      messages.slice(lastAssistant + 1).filter((x) => x.role === "tool").map((x) => x.tool_call_id),
    );
    return calls.every((x) => answeredIds.has(x.id));
  }

  /**
   * Resolve a turn whose round asked for no tools.
   *
   * If the round was the wrap-up round, a checkpoint is set, the conversation is saved with the
   * summary and onCheckpoint fires after onResponse.
   *
   * @private
   * @param {TurnState} state State to resolve.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<Object>} messages Conversation of the turn.
   * @param {AgentTurnResponse} response Outcome of the round.
   * @return {boolean} Always true as the state is settled.
   */
  _resolveStateNoToolCalls(state, turn, messages, response) {
    const self = this;
    const isCheckpoint = response.getPlan().isFinal();
    if (isCheckpoint) {
      state.setCheckpoint();
      const summary = {role: "assistant", content: response.getContent().getValueOrDefault("")};
      state.setConversation([...messages, summary]);
    }
    state.resolve();
    self._callbacks.response(turn);
    if (isCheckpoint) {
      self._callbacks.checkpoint(turn);
    }
    return true;
  }

  /**
   * Reject a turn which asked for more tools in its wrap-up round.
   *
   * @private
   * @param {TurnState} state State to reject.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {AgentTurnResponse} response Outcome of the round.
   * @return {boolean} Always true as the state is settled.
   */
  _resolveStateExhaustedToolCalls(state, turn, response) {
    const self = this;
    const stopError = self._generateStopError(state);
    self._rejectWithError(state, turn, makeOptionalOf(stopError));
    return true;
  }

  /**
   * Make the error for a turn that asked for more tools in its wrap-up round.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @return {Error} The error describing why the turn stopped.
   */
  _generateStopError(state) {
    const self = this;
    if (!self._getIsLimitReached(state)) {
      return makeHelperCheckpointStopError();
    } else {
      return new Error([
        AGENT_STOP_LIMIT_ERROR_START,
        self._turnMaxTools.getValue(),
        AGENT_STOP_LIMIT_ERROR_END,
      ].join(" "),
      );
    }
  }

  /**
   * Report the tool results of a round and ask for another round.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {AgentTurnResponse} response Outcome of the round.
   * @return {boolean} Always false as another round is needed.
   */
  _resolveStateTurnContinues(state, turn, response) {
    const self = this;
    self._callbacks.toolResults(turn);
    return false;
  }

  /**
   * Record a failure on the turn, reject it and fire onError.
   *
   * @private
   * @param {TurnState} state State to update and reject.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Optional<*>} errorMaybe The failure, which must be present.
   * @throws {Error} If errorMaybe is empty.
   */
  _rejectWithError(state, turn, errorMaybe) {
    const self = this;
    const error = errorMaybe.getValue();
    state.setError(error);
    state.reject(error);
    self._callbacks.error(turn);
  }

  /**
   * Answer the tool calls of one round and add the assistant and tool messages to the conversation.
   *
   * Calls which cannot run never prompt. Calls beyond the turn max tools limit are answered with
   * an error without running. If approval is manual a request is proposed for every other call
   * and the answers are awaited together. A denial or cancel stops the turn: nothing runs and the
   * turn is settled as cancelled by the caller.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<Object>} messages Conversation to extend.
   * @param {string} content Text the model wrote next to the calls, possibly empty.
   * @param {Array<ToolCall>} toolCalls Calls requested, answered in order.
   * @param {Map<string, string>} answers Synthetic answers by call id, if any.
   * @param {number} round Number of the round starting at 1.
   */
  async _runToolCalls(state, turn, messages, content, toolCalls, answers, round) {
    const self = this;
    const synthetic = answers === undefined ? new Map() : answers;

    messages.push(self._makeAssistantMessage(content, toolCalls));

    const remaining = self._getRemainingCalls(state);
    const pairs = toolCalls.map((x, index) => {
      const prepared = self._prepareToolCall(x);
      const answerMaybe = synthetic.get(x.getId());
      const answer = answerMaybe === undefined ? makeEmpty() : makeOptionalOf(answerMaybe);
      const request = self._makeRequestIfRunnable(state, prepared, index < remaining, answer);
      return new ToolRequestAndCall(request, prepared);
    });

    if (!self._autoApprove) {
      await self._awaitApproval(state, turn, pairs);
    }

    const denied = pairs.filter((x) => self._isDenied(x));
    if (!state.isCancelled() && denied.length > 0) {
      self._logDenied(state, denied);
      state.cancel();
    } else if (!state.isCancelled()) {
      await self._answerCalls(state, turn, messages, pairs, synthetic, round);
    }
  }

  /**
   * Determine if the user denied the request of a pair.
   *
   * @private
   * @param {ToolRequestAndCall} pair The pair.
   * @return {boolean} True if the pair has a request and it was denied.
   */
  _isDenied(pair) {
    return pair.getRequest().doIf(
      (request) => request.getStatus() === ToolRequestStatus.DENIED,
      () => false,
    );
  }

  /**
   * Make the assistant message which replays the calls the model made.
   *
   * @private
   * @param {string} content Text the model wrote next to the calls, possibly empty.
   * @param {Array<ToolCall>} toolCalls Calls requested.
   * @return {Object} Message in OpenAI format.
   */
  _makeAssistantMessage(content, toolCalls) {
    const self = this;
    return {
      role: "assistant",
      content: getStringOrDefault(content, null, false),
      tool_calls: toolCalls.map((call) => self._makeReplayCall(call)),
    };
  }

  /**
   * Make the replay of one call the model made, with malformed arguments replaced by "{}".
   *
   * @private
   * @param {ToolCall} call The call.
   * @return {Object} Tool call in OpenAI format.
   */
  _makeReplayCall(call) {
    const self = this;
    const replayArguments = getJsonTextOrDefault(call.getArguments(), "{}");
    return {
      id: call.getId(),
      type: "function",
      function: {name: call.getName(), arguments: replayArguments},
    };
  }

  /**
   * Get how many more tool calls the turn may answer before reaching the max.
   *
   * @private
   * @param {TurnState} state State holding the count of tool calls answered.
   * @return {number} Calls remaining, infinite if there is no max.
   */
  _getRemainingCalls(state) {
    const self = this;
    const maxMaybe = self._turnMaxTools;
    if (maxMaybe.getIsPresent()) {
      return Math.max(0, maxMaybe.getValue() - state.getToolCallCount());
    } else {
      return Infinity;
    }
  }

  /**
   * Make the request for a call if it can run and is within the limit.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {PreparedToolCall} prepared The call.
   * @param {boolean} isWithinLimit False if the call is beyond the turn max tools limit.
   * @param {Optional<string>} syntheticText A helper strategy's synthetic answer, if any.
   * @return {Optional<ToolRequest>} The request or null if the call is answered without running.
   */
  _makeRequestIfRunnable(state, prepared, isWithinLimit, syntheticText) {
    const self = this;
    if (syntheticText.getIsPresent()) {
      return makeEmpty();
    } else if (!prepared.getError().getIsPresent() && isWithinLimit) {
      return makeOptionalOf(self._makeRequest(state, prepared));
    } else {
      return makeEmpty();
    }
  }

  /**
   * Make the request for a call which can run.
   *
   * It is already approved on auto-approve and otherwise pending, in which case the turn state
   * remembers it so cancel can deny it.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {PreparedToolCall} prepared The call.
   * @return {ToolRequest} The request.
   */
  _makeRequest(state, prepared) {
    const self = this;
    const call = prepared.getCall();
    const requestState = new ToolRequestState(self._autoApprove);
    const request = new ToolRequest(
      call.getId(),
      call.getName(),
      prepared.getArguments(),
      requestState,
    );
    if (!self._autoApprove) {
      state.registerPending(request);
    }
    return request;
  }

  /**
   * Propose every request in call order and wait until all have been decided.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<ToolRequestAndCall>} pairs One pair per call, the request null where none.
   */
  async _awaitApproval(state, turn, pairs) {
    const self = this;
    const live = pairs.map((x) => x.getRequest())
      .filter((x) => x.getIsPresent())
      .map((x) => x.getValue());
    live.forEach((x) => self._callbacks.toolProposal(turn, x));
    await Promise.all(live.map((x) => x._getDecision()));
    live.forEach((x) => state.clearPending(x));
  }

  /**
   * Log the calls the user denied.
   *
   * @private
   * @param {TurnState} state State to add to.
   * @param {Array<ToolRequestAndCall>} denied The pairs whose request was denied.
   */
  _logDenied(state, denied) {
    const self = this;
    denied.forEach((x) => {
      const text = makeBuiltInError(self._getDeniedText(x.getRequest().getValue()));
      const entry = self._makeEntry(x.getCall(), text, true);
      state.addResponse(new TurnResponse(TurnResponseType.TOOL_CALL, JSON.stringify(entry)));
    });
  }

  /**
   * Get the text of the tool result for a denied call.
   *
   * @private
   * @param {ToolRequest} request The denied request.
   * @return {string} The denial text with the reason if there is one.
   */
  _getDeniedText(request) {
    const self = this;
    if (request.getReason() === "") {
      return DENIED_TEXT;
    } else {
      return `${DENIED_TEXT} Reason: ${request.getReason()}`;
    }
  }

  /**
   * Answer the calls in order, logging each as it finishes and counting it.
   *
   * Cancel is checked before each call so later ones are skipped. A tool already running is
   * aborted through the signal given to it and its call is logged as a failure.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<Object>} messages Conversation to extend.
   * @param {Array<ToolRequestAndCall>} pairs One pair per call, the request null where it
   *     cannot run.
   */
  async _answerCalls(state, turn, messages, pairs, answers, round) {
    const self = this;
    const entries = [];
    for (const pair of pairs) {
      if (!state.isCancelled()) {
        const prepared = pair.getCall();
        const entry = await self._answerCall(
          turn,
          prepared,
          pair.getRequest(),
          state.getSignal(),
          answers.has(prepared.getCall().getId()) ?
            makeOptionalOf(answers.get(prepared.getCall().getId())) :
            makeEmpty(),
        );
        entries.push(entry);
        messages.push({role: "tool", tool_call_id: entry.id, content: entry.result});
        state.addResponse(new TurnResponse(TurnResponseType.TOOL_CALL, JSON.stringify(entry)));
        state.addToolCalls(1);
      }
    }
    self._recordRoundOutcome(state, messages, entries, round);
  }

  /**
   * Record how a round of tool calls went and maintain the failed round streak.
   *
   * A round fails when at least one call was answered and every result is an error. The first
   * all-failed round of a streak injects the configured nudge message once, if any.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Array<Object>} messages Conversation to extend.
   * @param {Array<Object>} entries The answered calls' log entries.
   * @param {number} round Number of the round starting at 1.
   */
  _recordRoundOutcome(state, messages, entries, round) {
    const self = this;
    if (state.isCancelled()) {
      return;
    }
    const allFailed = self._getDidAllFail(entries);
    state.recordRoundOutcome(allFailed);
    if (entries.length > 0) {
      self._runToolRoundHelpers(state, messages, round, entries);
    }
  }

  /**
   * Determine if a round failed completely.
   *
   * A round fails when it answered at least one call and every result is an error, including
   * built-in errors and onError output.
   *
   * @private
   * @param {Array<Object>} entries The answered calls' log entries.
   * @return {boolean} True if every answered call failed.
   */
  _getDidAllFail(entries) {
    return entries.length > 0 && entries.every((x) => x.error);
  }


  /**
   * Answer one call. Never rejects.
   *
   * A call with a built-in error or beyond the limit is answered with built-in JSON and does not
   * run the tool, its onError or onToolExecuting.
   *
   * @private
   * @param {Turn} turn Turn passed to callbacks.
   * @param {PreparedToolCall} prepared The call.
   * @param {Optional<ToolRequest>} request Its request, or empty if it cannot run.
   * @param {AbortSignal} signal Signal of the turn, aborted on cancel, passed to the tool.
   * @param {Optional<string>} syntheticText A helper strategy's synthetic answer, if any.
   * @return {Promise<Object>} Frozen entry with id, name, arguments, result, error and fromHelper.
   */
  async _answerCall(turn, prepared, request, signal, syntheticText) {
    const self = this;
    if (syntheticText.getIsPresent()) {
      return self._makeEntry(prepared, syntheticText.getValue(), false, true);
    } else if (prepared.getError().getIsPresent()) {
      return self._makeEntry(prepared, makeBuiltInError(prepared.getError().getValue()), true);
    } else if (!request.getIsPresent()) {
      return self._makeEntry(prepared, makeBuiltInError(LIMIT_TEXT), true);
    } else {
      self._callbacks.toolExecuting(turn, request.getValue());
      const result = await prepared.getTool().getValue().run(prepared.getArguments(), signal);
      return self._makeEntry(prepared, result.getText(), result.getIsError());
    }
  }

  /**
   * Make the log entry for an answered call.
   *
   * @private
   * @param {PreparedToolCall} prepared The call.
   * @param {string} result Text sent to the model (already truncated for synthetic answers).
   * @param {boolean} isError True if the call failed.
   * @param {boolean} fromHelper True if a helper strategy produced this result without running
   *     the tool.
   * @return {Object} Frozen entry with id, name, arguments, result, error and fromHelper.
   */
  _makeEntry(prepared, result, isError, fromHelper) {
    const self = this;
    return Object.freeze({
      id: prepared.getCall().getId(),
      name: prepared.getCall().getName(),
      arguments: prepared.getLoggedArguments(),
      result: self._truncateToolResult(result),
      error: isError,
      fromHelper: fromHelper === undefined ? false : fromHelper,
    });
  }

  /**
   * Truncate a tool result to the configured character cap, if any.
   *
   * Counts Unicode code points, so a surrogate pair is never split. When the text exceeds the
   * cap, the first characters are kept and a marker noting how much was omitted is appended;
   * the cap counts the kept characters, not the marker.
   *
   * @private
   * @param {string} text The result text.
   * @return {string} The (possibly truncated) result text.
   */
  _truncateToolResult(text) {
    const self = this;
    const maxMaybe = self._maxToolResultChars;
    if (!maxMaybe.getIsPresent()) {
      return text;
    }
    const max = maxMaybe.getValue();
    const points = [...text];
    if (points.length <= max) {
      return text;
    }
    const omitted = points.length - max;
    const marker = [
      TRUNCATED_MARKER_PREFIX,
      omitted,
      " of ",
      points.length,
      TRUNCATED_MARKER_SUFFIX,
    ].join("");
    return points.slice(0, max).join("") + marker;
  }

  /**
   * Run one phase of the model-response helper strategies of one round.
   *
   * Strategies at a phase run in registration order; the `apply` function applies each
   * returned value to the accumulator, which carries the current content, tool calls, answers,
   * injections and re-prompt. A strategy throwing or returning an invalid value fails the turn
   * with a descriptive error.
   *
   * @private
   * @param {Array<Object>} entries The phase's entries, in registration order.
   * @param {function(*, Object, Object): void} apply Applies one returned value.
   * @param {Object} accumulator The shared accumulator for the round.
   */
  _runModelResponsePhase(entries, apply, accumulator) {
    const self = this;
    entries.forEach((entry) => {
      const context = self._makeModelResponseContext(
        accumulator,
        accumulator.round,
        accumulator.plan,
      );
      let raw;
      try {
        raw = entry.strategy.modelResponse(context);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${entry.label} (modelResponse) failed: ${message}`);
      }
      hookValues(raw).forEach((value) => apply(value, entry, accumulator));
    });
  }

  /**
   * Make the context for one model-response strategy call.
   *
   * @private
   * @param {Object} accumulator The round accumulator with the current values.
   * @param {number} round Number of the round starting at 1.
   * @param {RoundPlan} plan Plan of the round.
   * @return {HelperModelResponseContext} The context.
   */
  _makeModelResponseContext(accumulator, round, plan) {
    const self = this;
    return new HelperModelResponseContext(
      accumulator.state,
      round,
      plan,
      accumulator.content,
      accumulator.toolCalls,
      accumulator.finishReason,
      self._turnMaxTools,
      self._lookupProbe.bind(self),
    );
  }

  /**
   * Build the accumulator for one round's model-response strategies.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {AgentTurnResponse} modelResponse The response from the model call.
   * @param {number} round Number of the round starting at 1.
   * @return {Object} The accumulator.
   */
  _makeModelResponseAccumulator(state, modelResponse, round) {
    const self = this;
    const plan = modelResponse.getPlan();
    const finishReason = modelResponse.getPrompt().doIf(
      (prompt) => prompt.getFinishReason(),
      () => makeEmpty(),
    );
    return {
      state,
      round,
      plan,
      finishReason,
      content: modelResponse.getContent(),
      toolCalls: getResponseToolCalls(modelResponse),
      answers: new Map(),
      injections: [],
      reprompt: null,
    };
  }

  /**
   * Run the model-response helper strategies of one round.
   *
   * Phases run repair → answer → reprompt → inject → checkpoint; within a phase strategies run
   * in registration order. A strategy throwing or returning an invalid value fails the turn
   * with a descriptive error. A checkpoint asks the turn to wrap up as a resumable checkpoint
   * (or reject when given an error); the turn-max-tools checkpoint still wins a tie. A reprompt
   * is ignored on the wrap-up round.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {AgentTurnResponse} modelResponse The response from the model call.
   * @param {number} round Number of the round starting at 1.
   * @return {HelperModelResponseOutcome} The effective response, calls, answers and injections.
   * @throws {Error} If a helper strategy throws or returns an invalid value.
   */
  _runModelResponseHelpers(state, modelResponse, round) {
    const self = this;
    const plan = modelResponse.getPlan();
    const accumulator = self._makeModelResponseAccumulator(state, modelResponse, round);
    accumulator.isFinal = plan.isFinal();
    const entries = self._helperEntries;
    for (const phase of MODEL_RESPONSE_PHASES) {
      const phaseEntries = self._getPhaseEntries(entries, phase, "modelResponse");
      self._runModelResponsePhase(
        phaseEntries,
        self._modelResponseApplier(phase),
        accumulator,
      );
    }
    const content = accumulator.content;
    const toolCalls = accumulator.toolCalls;
    const builder = new AgentTurnResponseBuilder();
    builder.setPlan(plan);
    modelResponse.getPrompt().doIfPresent((x) => builder.setPrompt(x));
    content.doIfPresent((x) => builder.setContent(x));
    modelResponse.getError().doIfPresent((x) => builder.setError(x));
    builder.setToolCalls(toolCalls);
    if (accumulator.reprompt !== null) {
      builder.setIsReprompt(true);
    }
    return new HelperModelResponseOutcome(
      builder.build(),
      toolCalls,
      accumulator.answers,
      accumulator.reprompt === null ? makeEmpty() : makeOptionalOf(accumulator.reprompt),
      accumulator.injections,
    );
  }

  /**
   * Get the applier for one phase of the model-response hook.
   *
   * @private
   * @param {string} phase The phase to apply.
   * @return {function(Object, Object, Object): void} The applier for one returned value.
   */
  _modelResponseApplier(phase) {
    const self = this;
    if (phase === PHASE_REWRITE) {
      return self._applyRewrite.bind(self);
    } else if (phase === PHASE_ANSWER) {
      return self._applyAnswer.bind(self);
    } else if (phase === PHASE_REPROMPT) {
      return self._applyReprompt.bind(self);
    } else if (phase === PHASE_INJECT) {
      return self._applyInject.bind(self);
    } else {
      return self._applyCheckpoint.bind(self);
    }
  }

  /**
   * Apply one rewrite value returned at the repair phase.
   *
   * @private
   * @param {Object} value The returned value: `{content?, toolCalls?}`.
   * @param {Object} entry The strategy entry, for error messages.
   * @param {Object} accumulator The round accumulator.
   * @throws {Error} If the value is not an object with valid content/toolCalls.
   */
  _applyRewrite(value, entry, accumulator) {
    const label = `${entry.label} (rewrite)`;
    if (!isPlainObject(value)) {
      throw new Error(`${label} must be a plain object with content and/or toolCalls.`);
    }
    if (Object.prototype.hasOwnProperty.call(value, "content")) {
      if (value.content === undefined || value.content === null) {
        accumulator.content = makeEmpty();
      } else if (typeof value.content === "string") {
        accumulator.content = makeOptionalOf(value.content);
      } else {
        throw new Error(`${label}: "content" must be a string or null.`);
      }
    }
    if (Object.prototype.hasOwnProperty.call(value, "toolCalls")) {
      const calls = value.toolCalls;
      const isValid = Array.isArray(calls) && calls.every((x) => x instanceof ToolCall);
      if (!isValid) {
        throw new Error(`${label}: "toolCalls" must be an array of ToolCall.`);
      }
      accumulator.toolCalls = calls.slice();
    }
  }

  /**
   * Apply one answer value returned at the answer phase.
   *
   * @private
   * @param {Object} value The returned value: `{callId, text}`.
   * @param {Object} entry The strategy entry, for error messages.
   * @param {Object} accumulator The round accumulator.
   * @throws {Error} If the value is invalid or names an unknown call.
   */
  _applyAnswer(value, entry, accumulator) {
    const label = `${entry.label} (answer)`;
    if (!isPlainObject(value)) {
      throw new Error(`${label} must be a plain object with callId and text.`);
    }
    const callId = requireHookString(value.callId, "callId", label);
    const text = requireHookString(value.text, "text", label);
    if (!accumulator.toolCalls.some((x) => x.getId() === callId)) {
      throw new Error(`${label}: "answer" names unknown call id "${callId}".`);
    }
    if (!accumulator.answers.has(callId)) {
      accumulator.answers.set(callId, text);
    }
  }

  /**
   * Apply one re-prompt value returned at the reprompt phase.
   *
   * @private
   * @param {*} value The returned value: a message string.
   * @param {Object} entry The strategy entry, for error messages.
   * @param {Object} accumulator The round accumulator.
   * @throws {Error} If the value is not a non-empty string.
   */
  _applyReprompt(value, entry, accumulator) {
    const label = `${entry.label} (reprompt)`;
    if (accumulator.reprompt !== null || accumulator.isFinal) {
      return;
    }
    accumulator.reprompt = requireHookString(value, "message", label);
  }

  /**
   * Apply one inject value returned at the inject phase.
   *
   * @private
   * @param {*} value The returned value: a message string.
   * @param {Object} entry The strategy entry, for error messages.
   * @param {Object} accumulator The round accumulator.
   * @throws {Error} If the value is not a non-empty string.
   */
  _applyInject(value, entry, accumulator) {
    const label = `${entry.label} (inject)`;
    accumulator.injections.push(requireHookString(value, "message", label));
  }

  /**
   * Apply one checkpoint value returned at the checkpoint phase.
   *
   * @private
   * @param {*} value The returned value: true to checkpoint, or `{error: string}` to reject.
   * @param {Object} entry The strategy entry, for error messages.
   * @param {Object} accumulator The round accumulator.
   * @throws {Error} If the value is not true or a plain object with an error string.
   */
  _applyCheckpoint(value, entry, accumulator) {
    const label = `${entry.label} (checkpoint)`;
    const state = accumulator.state;
    if (state.getHelperCheckpointRequested() || state.getHelperStopError().getIsPresent()) {
      return;
    }
    if (value === true) {
      state.setHelperCheckpointRequested();
      return;
    }
    if (!isPlainObject(value) || typeof value.error !== "string" ||
        value.error.trim() === "") {
      throw new Error(`${label} must be true or an object with a non-empty "error" string.`);
    }
    state.setHelperStopError(new Error(value.error));
  }

  /**
   * Apply one inject value returned at the tool-round hook.
   *
   * @private
   * @param {*} value The returned value: a message string.
   * @param {Object} entry The strategy entry, for error messages.
   * @param {Object} accumulator The round accumulator.
   * @throws {Error} If the value is not a non-empty string.
   */
  _applyToolRoundInject(value, entry, accumulator) {
    const label = `${entry.label} (inject)`;
    const injection = {role: "user", content: requireHookString(value, "message", label)};
    accumulator.messages.push(injection);
    accumulator.state.addInjectedMessage(injection);
  }

  /**
   * Apply one checkpoint value returned at the tool-round hook.
   *
   * @private
   * @param {*} value The returned value: true to checkpoint, or `{error: string}` to reject.
   * @param {Object} entry The strategy entry, for error messages.
   * @param {Object} accumulator The round accumulator.
   * @throws {Error} If the value is not true or a plain object with an error string.
   */
  _applyToolRoundCheckpoint(value, entry, accumulator) {
    const state = accumulator.state;
    if (state.getHelperCheckpointRequested() || state.getHelperStopError().getIsPresent()) {
      return;
    }
    if (value === true) {
      state.setHelperCheckpointRequested();
      return;
    }
    const label = `${entry.label} (checkpoint)`;
    if (!isPlainObject(value) || typeof value.error !== "string" ||
        value.error.trim() === "") {
      throw new Error(`${label} must be true or an object with a non-empty "error" string.`);
    }
    state.setHelperStopError(new Error(value.error));
  }

  /**
   * Get the entries registered at one phase of one hook, in registration order.
   *
   * @private
   * @param {Array<Object>} entries All helper entries.
   * @param {string} phase The phase to read.
   * @param {string} hook "modelResponse" or "toolRound".
   * @return {Array<Object>} The entries, in registration order.
   */
  _getPhaseEntries(entries, phase, hook) {
    const self = this;
    return entries.filter((x) =>
      x.phase === phase && typeof x.strategy[hook] === "function");
  }

  /**
   * Run the tool-round helper strategies of one round.
   *
   * Phases run inject → checkpoint; within a phase strategies run in registration order. A
   * strategy throwing or returning an invalid value fails the turn with a descriptive error.
   * Inject appends transient user messages; checkpoint asks the turn to wrap up as a resumable
   * checkpoint (or reject when given an error). Both are ignored once the turn is cancelled.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Array<Object>} messages Conversation to extend.
   * @param {number} round Number of the round starting at 1.
   * @param {Array<Object>} entries The frozen log entries of the round.
   * @throws {Error} If a helper strategy throws or returns an invalid value.
   */
  _runToolRoundHelpers(state, messages, round, entries) {
    const self = this;
    if (state.isCancelled()) {
      return;
    }
    for (const phase of TOOL_ROUND_PHASES) {
      const phaseEntries = self._getPhaseEntries(self._helperEntries, phase, "toolRound");
      phaseEntries.forEach((entry) => {
        const accumulator = {state, messages};
        const context = new HelperToolRoundContext(state, round, entries, self._turnMaxTools);
        let raw;
        try {
          raw = entry.strategy.toolRound(context);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`${entry.label} (toolRound) failed: ${message}`);
        }
        const apply = phase === PHASE_INJECT ?
          self._applyToolRoundInject.bind(self) :
          self._applyToolRoundCheckpoint.bind(self);
        hookValues(raw).forEach((value) => apply(value, entry, accumulator));
      });
    }
  }

  /**
   * Append transient user messages injected by helper strategies.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Array<Object>} messages Conversation to extend.
   * @param {Array<string>} injections Messages to append.
   */
  _addHelperMessages(state, messages, injections) {
    const self = this;
    injections.forEach((text) => {
      const message = {role: "user", content: text};
      messages.push(message);
      state.addInjectedMessage(message);
    });
  }

  /**
   * Check a tool call before it runs.
   *
   * Unknown tools and bad arguments get a built-in error text.
   *
   * @private
   * @param {ToolCall} call The call requested by the model.
   * @return {PreparedToolCall} The tool, parsed arguments and any built-in error.
   */
  _prepareToolCall(call) {
    const self = this;
    const name = call.getName();
    const raw = call.getArguments();
    const isKnown = self._toolsByName.has(name);
    const toolMaybe = isKnown ? makeOptionalOf(self._toolsByName.get(name)) : makeEmpty();

    const parsedResult = tryParseJson(getStringOrDefault(raw, "{}", false));
    const value = parsedResult.getValue();
    const isParsed = parsedResult.getIsValid();
    const isArgsObject = isPlainObject(value);
    const errorMessage = parsedResult.getErrorMessage();
    const reason = errorMessage.getValueOrDefault("expected a JSON object");
    const loggedArguments = isParsed ? value : raw;

    const available = self._tools.map((x) => x.getName()).join(", ");
    const unknownText = `Unknown tool: ${name}. Available tools: ${available}.`;
    const invalidText = `Invalid JSON arguments for tool ${name}: ${reason}.`;

    if (!toolMaybe.getIsPresent()) {
      const error = makeOptionalOf(unknownText);
      return new PreparedToolCall(call, toolMaybe, {}, error, loggedArguments);
    } else if (!isParsed || !isArgsObject) {
      const error = makeOptionalOf(invalidText);
      return new PreparedToolCall(call, toolMaybe, {}, error, loggedArguments);
    } else {
      return new PreparedToolCall(call, toolMaybe, value, makeEmpty(), loggedArguments);
    }
  }
}

/**
 * Builder for an immutable Agent.
 *
 * @example
 * const agentBuilder = new AgentBuilder();
 * agentBuilder.setModel(model);
 * agentBuilder.addTool(tool);
 * agentBuilder.setTurnMaxTools(10);
 * const agent = agentBuilder.build();
 */
class AgentBuilder {
  /**
   * Create a builder with no model.
   */
  constructor() {
    const self = this;
    /**
     * Model the agent sends to or null if unset.
     *
     * @private
     * @type {Optional<Model>}
     */
    self._model = makeEmpty();
    /**
     * Tools in the order added.
     *
     * @private
     * @type {Array<Tool>}
     */
    self._tools = [];
    /**
     * Most tool calls in one turn or null for no maximum.
     *
     * @private
     * @type {Optional<number>}
     */
    self._turnMaxTools = makeEmpty();
    /**
     * Maximum number of characters kept from a tool result, or null for no cap.
     *
     * @private
     * @type {Optional<number>}
     */
    self._maxToolResultChars = makeEmpty();
    /**
     * Helper strategies stacked for the agent's two seams.
     *
     * @private
     * @type {HookSet}
     */
    self._hooks = new HookSet();
    /**
     * Tool choice, one of the AgentToolChoice values.
     *
     * @private
     * @type {string}
     */
    self._toolChoice = AgentToolChoice.AUTO;
    /**
     * Whether tool calls run without asking.
     *
     * @private
     * @type {boolean}
     */
    self._autoApprove = true;
    /**
     * Whether onToolProposal was set, which manual approval needs.
     *
     * @private
     * @type {boolean}
     */
    self._hasToolProposal = false;
    /**
     * Callback for onThinkingStart, a no-op by default.
     *
     * @private
     * @type {function(Turn): void}
     */
    self._onThinkingStart = () => {};
    /**
     * Callback for onThinkingEnd, a no-op by default.
     *
     * @private
     * @type {function(Turn): void}
     */
    self._onThinkingEnd = () => {};
    /**
     * Callback for onReasoning, a no-op by default.
     *
     * @private
     * @type {function(Turn): void}
     */
    self._onReasoning = () => {};
    /**
     * Callback for onToolProposal.
     *
     * @private
     * @type {function(Turn, ToolRequest): void}
     */
    self._onToolProposal = () => {};
    /**
     * Callback for onToolExecuting.
     *
     * @private
     * @type {function(Turn, ToolRequest): void}
     */
    self._onToolExecuting = () => {};
    /**
     * Callback for onToolResults, a no-op by default.
     *
     * @private
     * @type {function(Turn): void}
     */
    self._onToolResults = () => {};
    /**
     * Callback for onResponse, a no-op by default.
     *
     * @private
     * @type {function(Turn): void}
     */
    self._onResponse = () => {};
    /**
     * Callback for onError, a no-op by default.
     *
     * @private
     * @type {function(Turn): void}
     */
    self._onError = () => {};
    /**
     * Callback for onRetry, a no-op by default.
     *
     * @private
     * @type {function(Turn): void}
     */
    self._onRetry = () => {};
    /**
     * Callback for onCheckpoint, a no-op by default.
     *
     * @private
     * @type {function(Turn): void}
     */
    self._onCheckpoint = () => {};
  }

  /**
   * Get the model the agent will send to.
   *
   * @return {Optional<Model>} The model or null if not set.
   */
  getModel() {
    const self = this;
    return self._model;
  }

  /**
   * Get the tools the agent will offer to the model.
   *
   * @return {Array<Tool>} Frozen copy in the order added.
   */
  getTools() {
    const self = this;
    return Object.freeze(self._tools.slice());
  }

  /**
   * Get the current turnMaxTools.
   *
   * @return {Optional<number>} Most tool calls in one turn or null for no maximum.
   */
  getTurnMaxTools() {
    const self = this;
    return self._turnMaxTools;
  }

  /**
   * Get the current maxToolResultChars.
   *
   * @return {Optional<number>} Most characters kept per tool result, or null for no cap.
   */
  getMaxToolResultChars() {
    const self = this;
    return self._maxToolResultChars;
  }

  /**
   * Get the current toolChoice.
   *
   * @return {string} "auto", "required" or "none".
   */
  getToolChoice() {
    const self = this;
    return self._toolChoice;
  }

  /**
   * Get the current autoApprove.
   *
   * @return {boolean} True if tool calls run without asking.
   */
  getAutoApprove() {
    const self = this;
    return self._autoApprove;
  }

  /**
   * Get the current onThinkingStart.
   *
   * @return {function(Turn): void} Callback for onThinkingStart, a no-op by default.
   */
  getOnThinkingStart() {
    const self = this;
    return self._onThinkingStart;
  }

  /**
   * Get the current onThinkingEnd.
   *
   * @return {function(Turn): void} Callback for onThinkingEnd, a no-op by default.
   */
  getOnThinkingEnd() {
    const self = this;
    return self._onThinkingEnd;
  }

  /**
   * Get the current onReasoning.
   *
   * @return {function(Turn): void} Callback for onReasoning, a no-op by default.
   */
  getOnReasoning() {
    const self = this;
    return self._onReasoning;
  }

  /**
   * Get the current onToolProposal.
   *
   * @return {function(Turn, ToolRequest): void} Callback for onToolProposal, a no-op by default.
   */
  getOnToolProposal() {
    const self = this;
    return self._onToolProposal;
  }

  /**
   * Get the current onToolExecuting.
   *
   * @return {function(Turn, ToolRequest): void} Callback for onToolExecuting, a no-op by default.
   */
  getOnToolExecuting() {
    const self = this;
    return self._onToolExecuting;
  }

  /**
   * Get the current onToolResults.
   *
   * @return {function(Turn): void} Callback for onToolResults, a no-op by default.
   */
  getOnToolResults() {
    const self = this;
    return self._onToolResults;
  }

  /**
   * Get the current onResponse.
   *
   * @return {function(Turn): void} Callback for onResponse, a no-op by default.
   */
  getOnResponse() {
    const self = this;
    return self._onResponse;
  }

  /**
   * Get the current onError.
   *
   * @return {function(Turn): void} Callback for onError, a no-op by default.
   */
  getOnError() {
    const self = this;
    return self._onError;
  }

  /**
   * Get the current onRetry.
   *
   * @return {function(Turn): void} Callback for onRetry, a no-op by default.
   */
  getOnRetry() {
    const self = this;
    return self._onRetry;
  }

  /**
   * Get the current onCheckpoint.
   *
   * @return {function(Turn): void} Callback for onCheckpoint, a no-op by default.
   */
  getOnCheckpoint() {
    const self = this;
    return self._onCheckpoint;
  }

  /**
   * Set the model the agent sends to.
   *
   * @param {Model} model A Model.
   */
  setModel(model) {
    const self = this;
    requireModel(model);
    self._model = makeOptionalOf(model);
  }

  /**
   * Add a tool for the model to call.
   *
   * @param {Tool} tool Tool whose name is not already added.
   */
  addTool(tool) {
    const self = this;
    requireTool(tool, "Tool");
    if (self._tools.some((x) => x.getName() === tool.getName())) {
      throw new Error(`Tool ${tool.getName()} was already added.`);
    }
    self._tools.push(tool);
  }

  /**
   * Set the most tool calls allowed in one turn (default no maximum).
   *
   * At the maximum the model gets one final round without tools to summarize and the turn then
   * resolves with Turn.isCheckpoint true.
   *
   * @param {number} count Positive integer.
   */
  setTurnMaxTools(count) {
    const self = this;
    requirePositiveInteger(count, "Turn max tools");
    self._turnMaxTools = makeOptionalOf(count);
  }

  /**
   * Remove the maximum so a turn is limited only by the model and cancel.
   */
  clearTurnMaxTools() {
    const self = this;
    self._turnMaxTools = makeEmpty();
  }

  /**
   * Set the maximum number of characters kept from a tool result (default no cap).
   *
   * Counts Unicode code points; a surrogate pair is never split. Applies to every tool
   * result, including error texts and built-in errors, and covers the tool message, the
   * turn log and the stored history. A truncated result ends with a marker noting how
   * many characters were omitted.
   *
   * @param {number} count Positive integer number of characters to keep.
   */
  setMaxToolResultChars(count) {
    const self = this;
    requirePositiveInteger(count, "Max tool result chars");
    self._maxToolResultChars = makeOptionalOf(count);
  }

  /**
   * Remove the tool result cap, if any.
   */
  clearMaxToolResultChars() {
    const self = this;
    self._maxToolResultChars = makeEmpty();
  }

  /**
   * Get the set of helper strategies for this builder (created on first call).
   *
   * Chain the add methods of the returned HookSet to stack strategies on the agent, for
   * example `builder.getHooks().addRewriteStrategy(repair).addRepromptStrategy(emptyReply)`.
   * See DEVELOPING.md for the strategy contracts and the phase order.
   *
   * @return {HookSet} The set of strategies that this agent runs.
   */
  getHooks() {
    const self = this;
    return self._hooks;
  }

  /**
   * Get the helper strategies stacked on the builder.
   *
   * @return {Array<Object>} A copy of the strategies, in registration order per phase.
   */
  getHelperStrategies() {
    const self = this;
    return self._hooks.getStrategies();
  }

  /**
   * Set the tool choice (default "auto"). It is sent with the tools to the model.
   *
   * With "required" the model must call a tool in the first round of a turn only. Servers like
   * vLLM need auto tool choice enabled to accept "auto".
   *
   * @param {string} choice "auto", "required" or "none".
   */
  setToolChoice(choice) {
    const self = this;
    requireOneOf(choice, "Tool choice", TOOL_CHOICES);
    self._toolChoice = choice;
  }

  /**
   * Set whether tool calls run without asking (default true).
   *
   * If false, onToolProposal must be set and the turn waits for each request to be approved or
   * denied.
   *
   * @param {boolean} flag True to run tools without asking.
   */
  setAutoApprove(flag) {
    const self = this;
    requireBoolean(flag, "Auto approve");
    self._autoApprove = flag;
  }

  /**
   * Set the callback called when a model call starts.
   *
   * @param {function(Turn): void} callback Function taking Turn.
   */
  setOnThinkingStart(callback) {
    const self = this;
    requireFunction(callback, "onThinkingStart");
    self._onThinkingStart = callback;
  }

  /**
   * Set the callback called when a model call finishes, whatever the outcome.
   *
   * @param {function(Turn): void} callback Function taking Turn.
   */
  setOnThinkingEnd(callback) {
    const self = this;
    requireFunction(callback, "onThinkingEnd");
    self._onThinkingEnd = callback;
  }

  /**
   * Set the callback called when a model call returned reasoning text.
   *
   * @param {function(Turn): void} callback Function taking Turn.
   */
  setOnReasoning(callback) {
    const self = this;
    requireFunction(callback, "onReasoning");
    self._onReasoning = callback;
  }

  /**
   * Set the callback called for each tool call awaiting approval, never on auto-approve.
   *
   * @param {function(Turn, ToolRequest): void} callback Function taking Turn and ToolRequest.
   */
  setOnToolProposal(callback) {
    const self = this;
    requireFunction(callback, "onToolProposal");
    self._onToolProposal = callback;
    self._hasToolProposal = true;
  }

  /**
   * Set the callback called right before a tool runs.
   *
   * @param {function(Turn, ToolRequest): void} callback Function taking Turn and ToolRequest.
   */
  setOnToolExecuting(callback) {
    const self = this;
    requireFunction(callback, "onToolExecuting");
    self._onToolExecuting = callback;
  }

  /**
   * Set the callback called after all tool calls of a round are answered.
   *
   * @param {function(Turn): void} callback Function taking Turn.
   */
  setOnToolResults(callback) {
    const self = this;
    requireFunction(callback, "onToolResults");
    self._onToolResults = callback;
  }

  /**
   * Set the callback called when the turn resolved.
   *
   * @param {function(Turn): void} callback Function taking Turn.
   */
  setOnResponse(callback) {
    const self = this;
    requireFunction(callback, "onResponse");
    self._onResponse = callback;
  }

  /**
   * Set the callback called when a failure rejected the turn, never on cancel.
   *
   * @param {function(Turn): void} callback Function taking Turn.
   */
  setOnError(callback) {
    const self = this;
    requireFunction(callback, "onError");
    self._onError = callback;
  }

  /**
   * Set the callback called when a model call is retried after a transient failure.
   *
   * @param {function(Turn): void} callback Function taking Turn.
   */
  setOnRetry(callback) {
    const self = this;
    requireFunction(callback, "onRetry");
    self._onRetry = callback;
  }

  /**
   * Set the callback called when a turn resolves at the turn max tools limit, after onResponse.
   *
   * @param {function(Turn): void} callback Function taking Turn.
   */
  setOnCheckpoint(callback) {
    const self = this;
    requireFunction(callback, "onCheckpoint");
    self._onCheckpoint = callback;
  }

  /**
   * Build the agent. Later changes to this builder do not affect it.
   *
   * @return {Agent} The new agent.
   */
  build() {
    const self = this;
    const hasNoProposalHandler = !self._autoApprove && !self._hasToolProposal;
    self._model.doIfAbsent(() => {
      throw new Error("Model must be set.");
    });
    if (hasNoProposalHandler) {
      throw new Error("onToolProposal must be set when autoApprove is false.");
    }
    return new Agent(self);
  }
}

export {
  Agent,
  AgentBuilder,
  AgentCallbacks,
  AgentToolChoice,
  HookSet,
  AgentTurnResponse,
  AgentTurnResponseBuilder,
  PreparedToolCall,
  RoundPlan,
  TurnSettler,
};
