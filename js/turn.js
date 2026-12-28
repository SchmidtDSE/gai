/**
 * A single user message handled by an Agent and the responses it produced.
 *
 * @license BSD, see LICENSE.md.
 */

import {CANCELLED_REASON} from "./tool.js";
import {Optional, makeEmpty, makeOptionalOf} from "./support.js";
import {deepFreezeJsonCopy, deepJsonCopy} from "./validation.js";

/**
 * Kinds of response a turn can contain.
 *
 * @readonly
 * @enum {string}
 */
const TurnResponseType = Object.freeze({
  REASONING: "reasoning",
  CHAT: "chat",
  TOOL_CALL: "toolCall",
});

/**
 * One piece of output from a turn such as reasoning text or the final chat message.
 */
class TurnResponse {
  /**
   * Create a new response.
   *
   * @param {string} type One of the TurnResponseType values.
   * @param {string} payload The text of the response.
   */
  constructor(type, payload) {
    const self = this;
    /**
     * One of the TurnResponseType values.
     *
     * @private
     * @type {string}
     */
    self._type = type;
    /**
     * Text of the response.
     *
     * @private
     * @type {string}
     */
    self._payload = payload;
    Object.freeze(self);
  }

  /**
   * Get the kind of response.
   *
   * @return {string} "reasoning", "chat" or "toolCall".
   */
  getType() {
    const self = this;
    return self._type;
  }

  /**
   * Get the text of the response.
   *
   * @return {string} The payload.
   */
  getPayload() {
    const self = this;
    return self._payload;
  }
}

/**
 * Mutable internal state of a turn, shared between the Turn and the Agent running it.
 *
 * Not part of the public API.
  *
  * @private
 */
class TurnState {
  /**
   * Create state for a pending turn.
   */
  constructor() {
    const self = this;
    /**
     * Responses collected so far.
     *
     * @private
     * @type {Array<TurnResponse>}
     */
    self._responses = [];
    /**
     * Whether the turn has resolved or rejected.
     *
     * @private
     * @type {boolean}
     */
    self._settled = false;
    /**
     * Whether cancel took effect.
     *
     * @private
     * @type {boolean}
     */
    self._cancelled = false;
    /**
     * Whether the turn ended at the turn max tools limit.
     *
     * @private
     * @type {boolean}
     */
    self._checkpoint = false;
    /**
     * Frozen conversation kept if the turn is resumable.
     *
     * @private
     * @type {Optional<Array<Object>>}
     */
    self._conversation = makeEmpty();
    /**
     * Aborted on cancel so in-flight work can be raced against it.
     *
     * @private
     * @type {AbortController}
     */
    self._controller = new AbortController();
    /**
     * Prompt of the model call in progress.
     *
     * @private
     * @type {Optional<Prompt>}
     */
    self._activePrompt = makeEmpty();
    /**
     * Requests waiting for a decision.
     *
     * @private
     * @type {Array<ToolRequest>}
     */
    self._pending = [];
    /**
     * Model failure which rejected the turn.
     *
     * @private
     * @type {Optional<Error>}
     */
    self._error = makeEmpty();
    /**
     * Model retries over all rounds.
     *
     * @private
     * @type {number}
     */
    self._retryCount = 0;
    /**
     * Tool calls answered so far.
     *
     * @private
     * @type {number}
     */
    self._toolCallCount = 0;
    /**
     * Consecutive rounds in which every tool call failed.
     *
     * @private
     * @type {number}
     */
    self._failedRounds = 0;
    /**
     * Messages added by the harness (for example the failed-round nudge).
     * Kept so they can be excluded from the recorded history.
     *
     * @private
     * @type {Array<Object>}
     */
    self._additions = [];
    /**
     * Fresh client scratchpad for helper strategies, discarded with the turn.
     *
     * @private
     * @type {Map<string, *>}
     */
    self._clientScratchpad = new Map();
    /**
     * Whether a helper strategy asked the turn to wrap up and end as a checkpoint.
     *
     * @private
     * @type {boolean}
     */
    self._helperCheckpointRequested = false;
    /**
     * Error a helper strategy asked the turn to reject with, or empty.
     *
     * @private
     * @type {Optional<Error>}
     */
    self._helperStopError = makeEmpty();
    /**
     * Resolves the complete log.
     *
     * @private
     * @type {function(Array<TurnResponse>): void}
     */
    self._resolve = null;
    /**
     * Rejects the complete log.
     *
     * @private
     * @type {function(Error): void}
     */
    self._reject = null;
    /**
     * Settles with the turn.
     *
     * @private
     * @type {Promise<Array<TurnResponse>>}
     */
    self._promise = new Promise((resolve, reject) => {
      self._resolve = resolve;
      self._reject = reject;
    });
  }

  /**
   * Get the promise of the complete log.
   *
   * @return {Promise<Array<TurnResponse>>} Settles when the turn does.
   */
  getPromise() {
    const self = this;
    return self._promise;
  }

  /**
   * Cancel the turn. Idempotent and no effect once the turn has settled.
   *
   * Aborts the signal, cancels the model call in progress and denies every request waiting for a
   * decision.
   */
  cancel() {
    const self = this;
    if (!self._settled && !self._cancelled) {
      self._cancelled = true;
      self._controller.abort();
      self._activePrompt.doIfPresent((prompt) => prompt.cancel());
      [...self._pending].forEach((x) => x.deny(CANCELLED_REASON));
    }
  }

  /**
   * Determine if cancel took effect.
   *
   * @return {boolean} True if the turn was cancelled before it settled.
   */
  isCancelled() {
    const self = this;
    return self._cancelled;
  }

  /**
   * Get the signal which aborts when the turn is cancelled.
   *
   * @return {AbortSignal} The signal.
   */
  getSignal() {
    const self = this;
    return self._controller.signal;
  }

  /**
   * Set the prompt of the model call in progress so cancel can reach it.
   *
   * @param {Prompt} prompt The prompt.
   */
  setActivePrompt(prompt) {
    const self = this;
    self._activePrompt = makeOptionalOf(prompt);
    if (self._cancelled) {
      prompt.cancel();
    }
  }

  /**
   * Remember a request waiting for a decision so cancel can deny it.
   *
   * @param {ToolRequest} request The request.
   */
  registerPending(request) {
    const self = this;
    self._pending.push(request);
  }

  /**
   * Forget a request which no longer waits for a decision.
   *
   * @param {ToolRequest} request The request.
   */
  clearPending(request) {
    const self = this;
    self._pending = self._pending.filter((x) => x !== request);
  }

  /**
   * Get the model failure which rejected the turn.
   *
   * @return {Optional<Error>} The failure, or empty if the turn rejected for another reason.
   */
  getError() {
    const self = this;
    return self._error;
  }

  /**
   * Record the model failure which rejected the turn.
   *
   * @param {Error} error The failure.
   */
  setError(error) {
    const self = this;
    self._error = makeOptionalOf(error);
  }

  /**
   * Get the number of model retries over all rounds.
   *
   * @return {number} Retry count.
   */
  getRetryCount() {
    const self = this;
    return self._retryCount;
  }

  /**
   * Record that the model is retrying.
   */
  addRetry() {
    const self = this;
    self._retryCount += 1;
  }

  /**
   * Get the number of tool calls answered so far.
   *
   * @return {number} Tool call count.
   */
  getToolCallCount() {
    const self = this;
    return self._toolCallCount;
  }

  /**
   * Record tool calls which were answered.
   *
   * @param {number} count How many calls were answered.
   */
  addToolCalls(count) {
    const self = this;
    self._toolCallCount += count;
  }

  /**
   * Get the number of consecutive rounds in which every tool call failed.
   *
   * @return {number} The current failure streak.
   */
  getFailedRounds() {
    const self = this;
    return self._failedRounds;
  }

  /**
   * Record the outcome of a round and update the failure streak.
   *
   * @param {boolean} allFailed True if the round answered at least one call and every call failed.
   * @return {number} The failure streak after the update.
   */
  recordRoundOutcome(allFailed) {
    const self = this;
    self._failedRounds = allFailed ? self._failedRounds + 1 : 0;
    return self._failedRounds;
  }

  /**
   * Register a message added by the harness so it can be excluded from the history.
   *
   * @param {Object} message The added message.
   */
  addAddition(message) {
    const self = this;
    self._additions.push(message);
  }

  /**
   * Get the messages added by the harness so far.
   *
   * @return {Array<Object>} The added messages.
   */
  getAdditions() {
    const self = this;
    return self._additions.slice();
  }

  /**
   * Get the per-turn scratchpad for helper strategies.
   *
   * A fresh Map per turn; helper strategies key it however they like and it is never
   * carried across resume() or sent to the remote endpoint.
   *
   * @return {Map<string, *>} The client scratchpad.
   */
  getClientScratchpad() {
    const self = this;
    return self._clientScratchpad;
  }

  /**
   * Record that a helper strategy asked the turn to wrap up as a checkpoint.
   */
  setHelperCheckpointRequested() {
    const self = this;
    self._helperCheckpointRequested = true;
  }

  /**
   * Determine if a helper strategy asked the turn to wrap up as a checkpoint.
   *
   * @return {boolean} True if a wrap-up as a checkpoint was requested.
   */
  getHelperCheckpointRequested() {
    const self = this;
    return self._helperCheckpointRequested;
  }

  /**
   * Record the error a helper strategy asked the turn to reject with.
   *
   * @param {Error} error The error to reject with.
   */
  setHelperStopError(error) {
    const self = this;
    self._helperStopError = makeOptionalOf(error);
  }

  /**
   * Get the error a helper strategy asked the turn to reject with, if any.
   *
   * @return {Optional<Error>} The error, or empty if none was requested.
   */
  getHelperStopError() {
    const self = this;
    return self._helperStopError;
  }

  /**
   * Determine if the turn ended at the turn max tools limit.
   *
   * @return {boolean} True if the wrap-up round resolved the turn.
   */
  isCheckpoint() {
    const self = this;
    return self._checkpoint;
  }

  /**
   * Record that the turn ended at the turn max tools limit.
   */
  setCheckpoint() {
    const self = this;
    self._checkpoint = true;
  }

  /**
   * Get the frozen conversation saved for resuming.
   *
   * @return {Optional<Array<Object>>} The messages, or empty if the turn is not resumable.
   */
  getConversation() {
    const self = this;
    return self._conversation;
  }

  /**
   * Save the conversation so the turn can be resumed.
   *
   * @param {Array<Object>} messages The messages sent and received, copied here.
   */
  setConversation(messages) {
    const self = this;
    self._conversation = makeOptionalOf(deepFreezeJsonCopy(messages, "Conversation"));
  }

  /**
   * Get a frozen snapshot of the responses so far.
   *
   * @return {Array<TurnResponse>} Copy of the responses.
   */
  getResponses() {
    const self = this;
    return Object.freeze([...self._responses]);
  }

  /**
   * Append a response unless the turn has settled.
   *
   * @param {TurnResponse} response The response to add.
   */
  addResponse(response) {
    const self = this;
    if (!self._settled) {
      self._responses.push(response);
    }
  }

  /**
   * Resolve the complete log unless already settled.
   */
  resolve() {
    const self = this;
    if (!self._settled) {
      self._settled = true;
      self._resolve(self.getResponses());
    }
  }

  /**
   * Reject the complete log unless already settled.
   *
   * @param {Error} error The failure.
   */
  reject(error) {
    const self = this;
    if (!self._settled) {
      self._settled = true;
      self._reject(error);
    }
  }
}

/**
 * Record of a user message sent to an Agent and its responses. The Turn itself is frozen;
 * changing status is held in an internal TurnState.
 */
class Turn {
  /**
   * Create a new turn.
   *
   * @param {number} chatId Integer identifying this turn.
   * @param {string} userMessage The message sent by the user.
   * @param {TurnState} state Internal state which collects responses.
   */
  constructor(chatId, userMessage, state) {
    const self = this;
    /**
     * Integer identifying this turn.
     *
     * @private
     * @type {number}
     */
    self._chatId = chatId;
    /**
     * Message sent by the user.
     *
     * @private
     * @type {string}
     */
    self._userMessage = userMessage;
    /**
     * Shared internal state.
     *
     * @private
     * @type {TurnState}
     */
    self._state = state;

    self._handleUnobservedTurn();

    Object.freeze(self);
  }

  /**
   * Prevent an unhandled rejection warning if the caller never reads the log.
   *
   * @private
   */
  _handleUnobservedTurn() {
    const self = this;
    self._state.getPromise().catch(() => {});
  }

  /**
   * Get the identifier of this turn.
   *
   * @return {number} Integer chat ID.
   */
  getChatId() {
    const self = this;
    return self._chatId;
  }

  /**
   * Get the message the user sent.
   *
   * @return {string} User message.
   */
  getUserMessage() {
    const self = this;
    return self._userMessage;
  }

  /**
   * Get the responses produced so far. Safe to poll while the turn runs.
   *
   * @return {Array<TurnResponse>} Frozen snapshot, empty until the model replies.
   */
  getResponses() {
    const self = this;
    return self._state.getResponses();
  }

  /**
   * Cancel the turn. Idempotent and no effect once the turn has settled. The complete log then
   * rejects with an AbortError and the responses so far are kept.
   */
  cancel() {
    const self = this;
    self._state.cancel();
  }

  /**
   * Determine if the turn was cancelled before it settled. A tool call the user denied also stops
   * the turn this way.
   *
   * @return {boolean} True if cancelled.
   */
  isCancelled() {
    const self = this;
    return self._state.isCancelled();
  }

  /**
   * Determine if the turn ended at the turn max tools limit: the final wrap-up round ran and the
   * turn resolved with its summary.
   *
   * @return {boolean} True if the turn was cut off at the limit, false if it finished on its own,
   *     failed or was cancelled.
   */
  isCheckpoint() {
    const self = this;
    return self._state.isCheckpoint();
  }

  /**
   * Determine if the turn can be resumed with Agent.resume: it ended at the turn max tools limit
   * or was cancelled during the wrap-up round, so the tool work it finished was kept.
   *
   * @return {boolean} True if the turn holds a conversation to resume.
   */
  isResumable() {
    const self = this;
    return self._state.getConversation().getIsPresent();
  }

  /**
   * Get the conversation the turn sent so it can be resumed or stored.
   *
   * The messages are the user message, the assistant and tool messages of each round and, if the
   * turn resolved at the limit, the assistant summary. The wrap-up request is not included.
   *
   * @example
   * const saved = turn.getConversation().getValue();  // or .getIsPresent() to test resumability
   *
   * @return {Optional<Array<Object>>} A new deep copy of OpenAI style messages each call,
   *     or empty if the turn is not resumable.
   */
  getConversation() {
    const self = this;
    const conversation = self._state.getConversation();
    return conversation.doIf(
      (messages) => makeOptionalOf(deepJsonCopy(messages, "Conversation")),
      () => makeEmpty(),
    );
  }

  /**
   * Get the failure which rejected the turn.
   *
   * @return {Optional<Error>} The failure (empty if the turn rejected for another reason; never
   *     set by cancel).
   */
  getError() {
    const self = this;
    return self._state.getError();
  }

  /**
   * Get the number of times the model call was retried over all rounds.
   *
   * @return {number} Retry count.
   */
  getRetryCount() {
    const self = this;
    return self._state.getRetryCount();
  }

  /**
   * Get every response once the turn has finished.
   *
   * @example
   * const log = await turn.getCompleteLog();
   * console.log(log.map((x) => x.getPayload()));
   *
   * @return {Promise<Array<TurnResponse>>} Resolves to the frozen full log or rejects with the
   *     model's error.
   */
  getCompleteLog() {
    const self = this;
    return self._state.getPromise();
  }
}

export {Turn, TurnState, TurnResponse, TurnResponseType};
