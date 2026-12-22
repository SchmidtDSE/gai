/**
 * A single message sent to a model and its pending response.
 *
 * @license BSD, see LICENSE.md.
 */

import {Optional, assertGiven, makeEmpty, makeOptionalOf} from "./support.js";

/**
 * Source of chat identifiers which are unique within this page.
  *
  * @private
 */
class ChatIdCounter {
  /**
   * Create a counter whose first identifier is 1.
   */
  constructor() {
    const self = this;
    self._nextChatId = 1;
  }

  /**
   * Get a new chat identifier unique within this counter.
   *
   * @return {number} Positive integer.
   */
  getNextChatId() {
    const self = this;
    const chatId = self._nextChatId;
    self._nextChatId += 1;
    return chatId;
  }
}

/**
 * Shared counter used for all prompts on this page.
 *
 * @private
 */
const chatIdCounter = new ChatIdCounter();

/**
 * Mutable internal state of a prompt, shared between the Prompt and the Model running it.
 *
 * Not part of the public API.
  *
  * @private
 */
class PromptState {
  /**
   * Create state for a pending prompt.
   */
  constructor() {
    const self = this;
    self._reasoning = makeEmpty();
    self._error = makeEmpty();
    self._retryCount = 0;
    self._toolCalls = Object.freeze([]);
    self._finishReason = makeEmpty();
    self._cancelled = false;
    self._settled = false;
    self._controller = null;
    self._promise = new Promise((resolve, reject) => {
      self._resolve = resolve;
      self._reject = reject;
    });
  }

  /**
   * Get the promise of the response.
   *
   * @return {Promise<string>} Settles when the prompt does.
   */
  getPromise() {
    const self = this;
    return self._promise;
  }

  /**
   * Resolve the response unless already settled.
   *
   * @param {string} content The complete response.
   */
  resolve(content) {
    const self = this;
    if (!self._settled) {
      self._settled = true;
      self._resolve(content);
    }
  }

  /**
   * Reject the response unless already settled.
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

  /**
   * Check if the prompt has resolved or rejected.
   *
   * @return {boolean} True if settled.
   */
  isSettled() {
    const self = this;
    return self._settled;
  }

  /**
   * Mark the prompt cancelled and abort the current attempt. No effect once settled.
   */
  cancel() {
    const self = this;
    if (self._settled || self._cancelled) {
      return;
    }
    self._cancelled = true;
    if (self._controller !== null) {
      self._controller.abort();
    }
  }

  /**
   * Check if cancel was requested.
   *
   * @return {boolean} True if cancelled.
   */
  isCancelled() {
    const self = this;
    return self._cancelled;
  }

  /**
   * Set the controller of the attempt in progress.
   *
   * @param {AbortController} controller Controller to abort on cancel.
   */
  setController(controller) {
    const self = this;
    self._controller = controller;
  }

  /**
   * Get the reasoning text.
   *
   * @return {Optional<string>} Reasoning, or empty if there was none.
   */
  getReasoning() {
    const self = this;
    return self._reasoning;
  }

  /**
   * Set the reasoning text.
   *
   * @param {string} reasoning The value.
   * @throws {Error} If reasoning is null or undefined. Use setNoReasoning for none.
   */
  setReasoning(reasoning) {
    const self = this;
    assertGiven(reasoning, "Reasoning");
    self._reasoning = makeOptionalOf(reasoning);
  }

  /**
   * Record that there is no reasoning.
   */
  setNoReasoning() {
    const self = this;
    self._reasoning = makeEmpty();
  }

  /**
   * Get the latest error.
   *
   * @return {Optional<Error>} Error, or empty if there is none.
   */
  getError() {
    const self = this;
    return self._error;
  }

  /**
   * Set the latest error.
   *
   * @param {Error} error The value.
   * @throws {Error} If error is null or undefined. Use setNoError for none.
   */
  setError(error) {
    const self = this;
    assertGiven(error, "Error");
    self._error = makeOptionalOf(error);
  }

  /**
   * Clear the latest error.
   */
  setNoError() {
    const self = this;
    self._error = makeEmpty();
  }

  /**
   * Get the number of retries made.
   *
   * @return {number} Retry count.
   */
  getRetryCount() {
    const self = this;
    return self._retryCount;
  }

  /**
   * Get the tool calls the model requested.
   *
   * @return {Array<ToolCall>} Frozen list, empty until the response arrives.
   */
  getToolCalls() {
    const self = this;
    return self._toolCalls;
  }

  /**
   * Set the tool calls the model requested. Call before resolving.
   *
   * @param {Array<ToolCall>} toolCalls Tool calls, possibly empty.
   */
  setToolCalls(toolCalls) {
    const self = this;
    self._toolCalls = Object.freeze(toolCalls.slice());
  }

  /**
   * Set the finish reason reported by the provider.
   *
   * @param {string} finishReason The value.
   * @throws {Error} If finishReason is null or undefined. Use setNoFinishReason for none.
   */
  setFinishReason(finishReason) {
    const self = this;
    assertGiven(finishReason, "FinishReason");
    self._finishReason = makeOptionalOf(finishReason);
  }

  /**
   * Record that the provider reported no finish reason.
   */
  setNoFinishReason() {
    const self = this;
    self._finishReason = makeEmpty();
  }

  /**
   * Get the finish reason reported by the provider.
   *
   * @return {Optional<string>} The finish reason, or empty if absent.
   */
  getFinishReason() {
    const self = this;
    return self._finishReason;
  }

  /**
   * Record that a retry is starting.
   */
  incrementRetryCount() {
    const self = this;
    self._retryCount += 1;
  }
}

/**
 * Record of a user message and its pending response. The Prompt itself is frozen; changing
 * status is held in an internal PromptState.
 */
class Prompt {
  /**
   * Create a new prompt.
   *
   * @param {number} chatId Integer identifying this prompt.
   * @param {string} userMessage The message sent by the user.
   * @param {PromptState} state Internal state which settles the response.
   */
  constructor(chatId, userMessage, state) {
    const self = this;
    self._chatId = chatId;
    self._userMessage = userMessage;
    self._state = state;

    self._handleUnobservedPrompt();

    Object.freeze(self);
  }

  /**
   * Prevent an unhandled rejection warning if the caller never reads the response.
   *
   * Callers still see the rejection through getCompleteResponse but an unobserved prompt does
   * not raise an unhandled rejection.
   *
   * @private
   */
  _handleUnobservedPrompt() {
    const self = this;
    self._state.getPromise().catch(() => {});
  }

  /**
   * Get the identifier of this prompt.
   *
   * @return {number} Integer chat ID.
   */
  getChatId() {
    const self = this;
    return self._chatId;
  }

  /**
   * Get the message the user sent (the last user message if the prompt is a conversation).
   *
   * @return {string} User message.
   */
  getUserMessage() {
    const self = this;
    return self._userMessage;
  }

  /**
   * Get the complete response from the model.
   *
   * @return {Promise<string>} Resolves to the response text or rejects on failure. Rejects with
   *     an Error named AbortError if cancelled.
   */
  getCompleteResponse() {
    const self = this;
    return self._state.getPromise();
  }

  /**
   * Cancel the request. Idempotent and a no-op once the prompt has settled. Cancelling is not an
   * error: the response rejects with an AbortError and onError is not called.
   */
  cancel() {
    const self = this;
    self._state.cancel();
  }

  /**
   * Check if cancel was requested before the prompt settled.
   *
   * @return {boolean} True if cancelled.
   */
  isCancelled() {
    const self = this;
    return self._state.isCancelled();
  }

  /**
   * Get the model's reasoning text.
   *
   * @return {Optional<string>} Reasoning, or empty until the response arrives or if there was none.
   */
  getReasoning() {
    const self = this;
    return self._state.getReasoning();
  }

  /**
   * Get the latest error.
   *
   * @return {Optional<Error>} The failure (including one being retried), or empty.
   */
  getError() {
    const self = this;
    return self._state.getError();
  }

  /**
   * Get the number of automatic retries made so far.
   *
   * @return {number} 0 or 1.
   */
  getRetryCount() {
    const self = this;
    return self._state.getRetryCount();
  }

  /**
   * Get the tool calls the model requested. Only an Agent sends tools so this is otherwise empty.
   *
   * @return {Array<ToolCall>} Frozen list, empty until the response arrives or if none.
   */
  getToolCalls() {
    const self = this;
    return self._state.getToolCalls();
  }

  /**
   * Get the finish reason reported by the provider.
   *
   * @return {Optional<string>} The finish reason ("stop", "tool_calls", "length", ...), or empty.
   */
  getFinishReason() {
    const self = this;
    return self._state.getFinishReason();
  }
}

export {Prompt, PromptState, ChatIdCounter, chatIdCounter};
