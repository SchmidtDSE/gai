/**
 * An agent which sends user messages to a model, runs the tools it asks for and records the
 * outcome as a Turn, along with the immutable set of callbacks an agent fires.
 *
 * @license BSD, see LICENSE.md.
 */

import {chatIdCounter} from "./prompt.js";
import {fireCallback} from "./request.js";
import {ToolRequest, ToolRequestAndCall, ToolRequestState, ToolRequestStatus} from "./tool.js";
import {Optional, assertGiven, makeEmpty, makeOptionalOf} from "./support.js";
import {Turn, TurnState, TurnResponse, TurnResponseType} from "./turn.js";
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

const STOP_ON_FAIL_WRAP_UP_START = "You have had";

/** End of the wrap-up message for a turn stopped on consecutive failed rounds. */
const STOP_ON_FAIL_WRAP_UP_END = "consecutive rounds of failing tool calls. " +
  "Summarize what you tried, what failed, and what remains to be done.";

/**
 * Make the error used when a turn stops on consecutive all-failed rounds.
 *
 * @private
 * @param {number} count The number of consecutive failed rounds that triggered the stop.
 * @return {Error} The error.
 */
function makeStopOnFailedTurnsError(count) {
  return new Error(`Agent stopped after ${count} consecutive rounds of failing tool calls.`);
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
  const promptMaybe = response.getPrompt();
  if (promptMaybe.getIsPresent()) {
    return promptMaybe.getValue().getToolCalls();
  } else {
    return [];
  }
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
  const promptMaybe = response.getPrompt();
  if (promptMaybe.getIsPresent()) {
    return promptMaybe.getValue().getReasoning();
  } else {
    return makeEmpty();
  }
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
  return getIfNoneOrDefault(error, new Error("The model call failed without an error."));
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
 * Immutable policy for stopping a turn after consecutive all-failed rounds.
 */
class StopOnFailedTurnsPolicy {
  /**
   * @param {number} count Consecutive failed rounds which stop the turn.
   * @param {boolean} autoCheckpoint True to end as a resumable checkpoint, false to reject.
   */
  constructor(count, autoCheckpoint) {
    this._count = count;
    this._autoCheckpoint = autoCheckpoint;
    Object.freeze(this);
  }

  /**
   * The number of consecutive failed rounds which stop the turn.
   *
   * @return {number} The count.
   */
  getCount() {
    return this._count;
  }

  /**
   * Whether to end the turn as a resumable checkpoint instead of rejecting it.
   *
   * @return {boolean} True to checkpoint, false to reject.
   */
  getShouldAutoCheckpoint() {
    return this._autoCheckpoint;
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
   */
  constructor(agent, state, turn, messages, plan, modelResponse) {
    this._agent = agent;
    this._state = state;
    this._turn = turn;
    this._messages = messages;
    this._plan = plan;
    this._modelResponse = modelResponse;
    this._response = null;
    this._current = STATE_NEW_RESPONSE;
    this._handlers = {
      [STATE_NEW_RESPONSE]: () => this._processNewResponse(),
      [STATE_MODEL_ERROR]: () => this._processModelError(),
      [STATE_MODEL_CANCELLED]: () => this._processModelCancelled(),
      [STATE_MODEL_PARSE_RESPONSE]: () => this._processParseResponse(),
      [STATE_TRUNCATED]: () => this._processTruncated(),
      [STATE_CONFORMANT_RESPONSE]: () => this._processConformantResponse(),
      [STATE_TOOLS_PENDING]: () => this._processToolsPending(),
      [STATE_RESPONSE_BUILD]: () => this._processResponseBuild(),
    };
  }

  /**
   * Run the automaton until the outcome settles.
   *
   * @return {Promise<AgentTurnResponse>} The outcome of the round.
   */
  async run() {
    while (this._current !== STATE_DONE) {
      this._current = await this._step();
    }
    return this._response;
  }

  /**
   * Run one state and return the next state.
   *
   * @return {Promise<number>} The next state.
   */
  async _step() {
    const handler = this._handlers[this._current];
    if (handler === undefined) {
      throw new Error(`Unknown round processor state: ${this._current}.`);
    }
    return handler();
  }

  /**
   * Route the raw response on its error and cancellation.
   *
   * @return {number} The next state.
   */
  _processNewResponse() {
    if (this._state.isCancelled()) {
      return STATE_MODEL_CANCELLED;
    } else if (this._modelResponse.getError().getIsPresent()) {
      return STATE_MODEL_ERROR;
    } else {
      return STATE_MODEL_PARSE_RESPONSE;
    }
  }

  /**
   * Settle a response which carried an error.
   *
   * @return {number} STATE_DONE.
   */
  _processModelError() {
    return this._settleWithModelResponse();
  }

  /**
   * Settle a response for a turn which was cancelled.
   *
   * @return {number} STATE_DONE.
   */
  _processModelCancelled() {
    return this._settleWithModelResponse();
  }

  /**
   * Build the response the round settled with, keeping plan, prompt, content and error.
   *
   * @return {number} STATE_DONE.
   */
  _settleWithModelResponse() {
    const builder = new AgentTurnResponseBuilder();
    builder.setPlan(this._plan);
    this._modelResponse.getPrompt().doIfPresent((x) => builder.setPrompt(x));
    this._modelResponse.getContent().doIfPresent((x) => builder.setContent(x));
    this._modelResponse.getError().doIfPresent((x) => builder.setError(x));
    this._response = builder.build();
    return STATE_DONE;
  }

  /**
   * Get the finish reason of the model response.
   *
   * @return {Optional<string>} The finish reason, empty if unreported or there is no prompt.
   */
  _getFinishReason() {
    const promptMaybe = this._modelResponse.getPrompt();
    if (promptMaybe.getIsPresent()) {
      const prompt = promptMaybe.getValue();
      return prompt.getFinishReason();
    } else {
      return makeEmpty();
    }
  }

  /**
   * Get the tool calls of the model response.
   *
   * @return {Array<ToolCall>} The calls, empty if there are none or there is no prompt.
   */
  _getToolCalls() {
    return getResponseToolCalls(this._modelResponse);
  }

  /**
   * Route on the provider finish reason.
   *
   * @return {number} The next state.
   */
  _processParseResponse() {
    const finishReasonMaybe = this._getFinishReason();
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
    const builder = new AgentTurnResponseBuilder();
    builder.setPlan(this._plan);
    this._modelResponse.getPrompt().doIfPresent((x) => builder.setPrompt(x));
    if (this._getToolCalls().length > 0) {
      builder.setError(new Error(LENGTH_LIMIT_TOOLS_ERROR));
      this._response = builder.build();
      return STATE_DONE;
    } else {
      const note = this._modelResponse.getContent().getValueOrDefault("") + LENGTH_LIMIT_NOTE;
      builder.setContent(note);
      this._modelResponse = builder.build();
      return STATE_TOOLS_PENDING;
    }
  }

  /**
   * Pass a complete response to the tools step.
   *
   * @return {number} STATE_TOOLS_PENDING.
   */
  _processConformantResponse() {
    return STATE_TOOLS_PENDING;
  }

  /**
   * Log the model output and run any tool calls the round holds.
   *
   * @return {Promise<number>} STATE_RESPONSE_BUILD.
   */
  async _processToolsPending() {
    if (!this._modelResponse.getError().getIsPresent() && !this._state.isCancelled()) {
      const toolCalls = this._getToolCalls();
      this._agent._recordModelOutput(this._state, this._turn, this._modelResponse);
      if (toolCalls.length > 0 && !this._plan.isFinal()) {
        const content = this._modelResponse.getContent().getValueOrDefault("");
        await this._agent._runToolCalls(
          this._state,
          this._turn,
          this._messages,
          content,
          toolCalls,
        );
      }
    }
    return STATE_RESPONSE_BUILD;
  }

  /**
   * Build the response the round settled with.
   *
   * @return {number} STATE_DONE.
   */
  _processResponseBuild() {
    return this._settleWithModelResponse();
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
    const isHealthy = !self._isCancelled && !self._hasError;
    /**
     * Whether another round is needed.
     *
     * @private
     * @type {boolean}
     */
    self._stateTurnContinues = isHealthy && self._hasToolCalls && !response.getPlan().isFinal();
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
     * Stop policy for consecutive rounds in which every tool call failed, or null.
     *
     * @private
     * @type {Optional<StopOnFailedTurnsPolicy>}
     */
    self._stopOnFailedTurns = builder.getStopOnFailedTurns();
    /**
     * Nudge message injected after an all-failed round, or null to disable.
     *
     * @private
     * @type {Optional<string>}
     */
    self._messageOnAllToolFails = builder.getMessageOnAllToolFails();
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
   * Get the stop policy for consecutive failing rounds.
   *
   * @return {Optional<StopOnFailedTurnsPolicy>} The policy or null if unset.
   */
  getStopOnFailedTurns() {
    const self = this;
    return self._stopOnFailedTurns;
  }

  /**
   * Get the nudge message sent after an all-failed round.
   *
   * @return {Optional<string>} The message or null if unset.
   */
  getMessageOnAllToolFails() {
    const self = this;
    return self._messageOnAllToolFails;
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
    } else if (self._getWasStopRequested(self._stopOnFailedTurns, state)) {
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
    } else if (self._getShouldStopNow(state)) {
      const numFailedTurns = self._stopOnFailedTurns.getValue().getCount();
      const newError = makeStopOnFailedTurnsError(numFailedTurns);
      responseBuilder.setError(newError);
      return responseBuilder.build();
    } else {
      try {
        return await self._callAndRun(state, turn, messages, plan);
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
   * turn max tools limit or the failed-turns stop policy triggers: that round asks the model
   * for a plain-text summary with tools disabled. Nor are tools run once the turn is cancelled.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Turn} turn Turn passed to callbacks.
   * @param {Array<Object>} messages Conversation to send and extend.
   * @param {RoundPlan} plan Plan of the round.
   * @return {Promise<AgentTurnResponse>} Outcome of the round.
   */
  async _callAndRun(state, turn, messages, plan) {
    const self = this;
    const modelResponse = await self._callModel(state, turn, messages, plan);
    const processor = new RoundProcessor(self, state, turn, messages, plan, modelResponse);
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
      return [
        STOP_ON_FAIL_WRAP_UP_START,
        self._stopOnFailedTurns.getValue().getCount(),
        STOP_ON_FAIL_WRAP_UP_END,
      ].join(" ");
    }
  }

  /**
   * Determine if the stop policy's streak has been reached.
   *
   * @private
   * @param {Optional<StopOnFailedTurnsPolicy>} stop The stop policy, if configured.
   * @param {TurnState} state State of the turn.
   * @return {boolean} True if the stop policy is configured and its streak has been reached.
   */
  _getWasStopRequested(stop, state) {
    return stop.getIsPresent() && state.getFailedRounds() >= stop.getValue().getCount();
  }

  /**
   * Determine if the turn must stop before the model is called again.
   *
   * The turn-max-tools checkpoint wins a tie: when both trip in the same round the turn wraps
   * up as a checkpoint rather than rejecting immediately.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @return {boolean} True when the stop policy rejects the turn now, without another round.
   */
  _getShouldStopNow(state) {
    const self = this;
    const stop = self._stopOnFailedTurns;
    const stopRequested = self._getWasStopRequested(stop, state);
    const limitReached = self._getIsLimitReached(state);
    if (!stopRequested) {
      return false;
    } else if (stop.getValue().getShouldAutoCheckpoint()) {
      return false;
    } else if (limitReached) {
      return false;
    } else {
      return true;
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
   */
  _recordModelOutput(state, turn, modelResponse) {
    const self = this;
    const content = modelResponse.getContent().getValueOrDefault("");

    getResponseReasoning(modelResponse).doIfPresent((reasoning) => {
      state.addResponse(new TurnResponse(TurnResponseType.REASONING, reasoning));
      self._callbacks.reasoning(turn);
    });

    const hasNoToolCalls = getResponseToolCalls(modelResponse).length === 0;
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
    const stopError = self._generateStopError(self._stopOnFailedTurns, state);
    self._rejectWithError(state, turn, makeOptionalOf(stopError));
    return true;
  }

  /**
   * Make the error for a turn that asked for more tools in its wrap-up round.
   *
   * @private
   * @param {Optional<StopOnFailedTurnsPolicy>} stop The stop policy, if configured.
   * @param {TurnState} state State of the turn.
   * @return {Error} The error describing why the turn stopped.
   */
  _generateStopError(stop, state) {
    const self = this;
    if (self._getWasStopRequested(stop, state) && !self._getIsLimitReached(state)) {
      return makeStopOnFailedTurnsError(stop.getValue().getCount());
    } else {
      return new Error([
        AGENT_STOP_LIMIT_ERROR_START,
        self._turnMaxTools.getValue(),
        AGENT_STOP_LIMIT_ERROR_END,
      ].join(" "));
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
   */
  async _runToolCalls(state, turn, messages, content, toolCalls) {
    const self = this;

    messages.push(self._makeAssistantMessage(content, toolCalls));

    const remaining = self._getRemainingCalls(state);
    const pairs = toolCalls.map((x, index) => {
      const prepared = self._prepareToolCall(x);
      const request = self._makeRequestIfRunnable(state, prepared, index < remaining);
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
      await self._answerCalls(state, turn, messages, pairs);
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
    const self = this;
    const requestMaybe = pair.getRequest();
    const requestPresent = requestMaybe.getIsPresent();
    if (requestPresent) {
      return requestMaybe.getValue().getStatus() === ToolRequestStatus.DENIED;
    } else {
      return false;
    }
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
   * @return {Optional<ToolRequest>} The request or null if the call is answered without running.
   */
  _makeRequestIfRunnable(state, prepared, isWithinLimit) {
    const self = this;
    if (!prepared.getError().getIsPresent() && isWithinLimit) {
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
  async _answerCalls(state, turn, messages, pairs) {
    const self = this;
    const entries = [];
    for (const pair of pairs) {
      if (!state.isCancelled()) {
        const entry = await self._answerCall(
          turn,
          pair.getCall(),
          pair.getRequest(),
          state.getSignal(),
        );
        entries.push(entry);
        messages.push({role: "tool", tool_call_id: entry.id, content: entry.result});
        state.addResponse(new TurnResponse(TurnResponseType.TOOL_CALL, JSON.stringify(entry)));
        state.addToolCalls(1);
      }
    }
    self._recordRoundOutcome(state, messages, entries);
  }

  /**
   * Record how a round of tool calls went and maintain the failed round streak.
   *
   * A round fails when at least one call was answered and every result is an error. The first
   * all-failed round of a streak injects the configured nudge message once, if any.
   *
   * @private
   * @param {TurnState} state State of the turn.
   * @param {Array<Object>} messages Conversation to extend with the nudge.
   * @param {Array<Object>} entries The answered calls' log entries.
   */
  _recordRoundOutcome(state, messages, entries) {
    const self = this;
    if (state.isCancelled()) {
      return;
    }
    const allFailed = self._getDidAllFail(entries);
    const streak = state.recordRoundOutcome(allFailed);
    const isStreakStart = self._getStreakStart(streak);
    if (allFailed && isStreakStart && self._messageOnAllToolFails.getIsPresent()) {
      const nudge = {role: "user", content: self._messageOnAllToolFails.getValue()};
      messages.push(nudge);
      state.addInjectedMessage(nudge);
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
   * Determine if the round is the first all-failed round of a streak.
   *
   * recordRoundOutcome resets the streak to 0 on any non-failed round, so a streak of
   * exactly 1 marks the first all-failed round of a streak. Used to nudge only once per streak.
   *
   * @private
   * @param {number} streak The streak length just recorded.
   * @return {boolean} True if this round opened a new streak.
   */
  _getStreakStart(streak) {
    return streak === 1;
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
   * @return {Promise<Object>} Frozen entry with id, name, arguments, result and error.
   */
  async _answerCall(turn, prepared, request, signal) {
    const self = this;
    if (prepared.getError().getIsPresent()) {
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
   * @param {string} result Text sent to the model.
   * @param {boolean} isError True if the call failed.
   * @return {Object} Frozen entry with id, name, arguments, result and error.
   */
  _makeEntry(prepared, result, isError) {
    const self = this;
    return Object.freeze({
      id: prepared.getCall().getId(),
      name: prepared.getCall().getName(),
      arguments: prepared.getLoggedArguments(),
      result: self._truncateToolResult(result),
      error: isError,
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
     * Stop policy for consecutive rounds in which every tool call failed, or null.
     *
     * @private
     * @type {Optional<StopOnFailedTurnsPolicy>}
     */
    self._stopOnFailedTurns = makeEmpty();
    /**
     * Nudge message injected after an all-failed round, or null to disable.
     *
     * @private
     * @type {Optional<string>}
     */
    self._messageOnAllToolFails = makeEmpty();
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
   * Get the current stopOnFailedTurns.
   *
   * @return {Optional<StopOnFailedTurnsPolicy>} The policy or null if unset.
   */
  getStopOnFailedTurns() {
    const self = this;
    return self._stopOnFailedTurns;
  }

  /**
   * Stop the turn after a number of consecutive rounds in which every tool call failed
   * (default no stop).
   *
   * A round fails when it ran at least one tool call and every result was an error, including
   * built-in errors and onError output. A round with a success, no calls, a denial or a cancel
   * resets the streak. When the streak reaches the count, the turn ends: either as a checkpoint
   * (autoCheckpoint true), resumable with agent.resume() after a wrap-up round, or rejected
   * immediately with an error (autoCheckpoint false). If the turn max tools limit is reached in
   * the same round, that checkpoint outcome wins.
   *
   * @param {number} count Positive integer number of consecutive failed rounds.
   * @param {boolean} autoCheckpoint True to end as a resumable checkpoint, false to reject.
   */
  setStopOnFailedTurns(count, autoCheckpoint) {
    const self = this;
    requirePositiveInteger(count, "Stop on failed turns");
    requireBoolean(autoCheckpoint, "Auto checkpoint");
    self._stopOnFailedTurns = makeOptionalOf(new StopOnFailedTurnsPolicy(count, autoCheckpoint));
  }

  /**
   * Remove the failed-rounds stop policy, if any.
   */
  disableStopOnFailedTurns() {
    const self = this;
    self._stopOnFailedTurns = makeEmpty();
  }

  /**
   * Get the current messageOnAllToolFails.
   *
   * @return {Optional<string>} The nudge message or null if unset.
   */
  getMessageOnAllToolFails() {
    const self = this;
    return self._messageOnAllToolFails;
  }

  /**
   * Set a message injected after an all-failed round (default none).
   *
   * The first all-failed round of a streak appends this text as a user message. It stays in
   * the working conversation for the rest of the turn (and in any resumed checkpoint) but is
   * never recorded in the history.
   *
   * @param {string} message Non-empty nudge text.
   */
  setMessageOnAllToolFails(message) {
    const self = this;
    requireNonEmptyString(message, "Message on all tool fails");
    self._messageOnAllToolFails = makeOptionalOf(message);
  }

  /**
   * Remove the all-failed-round nudge, if any.
   */
  disableMessageOnAllToolFails() {
    const self = this;
    self._messageOnAllToolFails = makeEmpty();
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
    if (!self._model.getIsPresent()) {
      throw new Error("Model must be set.");
    } else if (hasNoProposalHandler) {
      throw new Error("onToolProposal must be set when autoApprove is false.");
    } else {
      return new Agent(self);
    }
  }
}

export {
  Agent,
  AgentBuilder,
  AgentCallbacks,
  AgentToolChoice,
  AgentTurnResponse,
  AgentTurnResponseBuilder,
  PreparedToolCall,
  RoundPlan,
  TurnSettler,
};
