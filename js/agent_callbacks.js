/**
 * The callbacks of an Agent held together as one immutable value.
 *
 * @license BSD, see LICENSE.md.
 */

import {fireCallback} from "./request.js";

/** Reason given to a tool request when the approval callback fails. */
const APPROVAL_FAILED_REASON = "Approval handler failed.";

/**
 * Immutable set of the ten agent callbacks with a method to fire each.
 *
 * Callbacks are agent owned and independent of those on the ModelBuilder, which take a Prompt and
 * fire for every model call whoever makes it. A callback which throws or rejects is logged and
 * does not break the turn.
 */
class AgentCallbacks {
  /**
   * Create the callbacks, copying each off a builder.
   *
   * @param {AgentBuilder} builder Builder whose callbacks are read through its getters.
   */
  constructor(builder) {
    const self = this;
    /** @private {Function} Callback for onThinkingStart. */
    self._onThinkingStart = builder.getOnThinkingStart();
    /** @private {Function} Callback for onThinkingEnd. */
    self._onThinkingEnd = builder.getOnThinkingEnd();
    /** @private {Function} Callback for onReasoning. */
    self._onReasoning = builder.getOnReasoning();
    /** @private {Function} Callback for onToolProposal. */
    self._onToolProposal = builder.getOnToolProposal();
    /** @private {Function} Callback for onToolExecuting. */
    self._onToolExecuting = builder.getOnToolExecuting();
    /** @private {Function} Callback for onToolResults. */
    self._onToolResults = builder.getOnToolResults();
    /** @private {Function} Callback for onResponse. */
    self._onResponse = builder.getOnResponse();
    /** @private {Function} Callback for onError. */
    self._onError = builder.getOnError();
    /** @private {Function} Callback for onRetry. */
    self._onRetry = builder.getOnRetry();
    /** @private {Function} Callback for onCheckpoint. */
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
   * Call onCheckpoint at the end of every completed round.
   *
   * @param {Turn} turn The turn.
   */
  checkpoint(turn) {
    const self = this;
    fireCallback(self._onCheckpoint, turn);
  }
}

export {AgentCallbacks, APPROVAL_FAILED_REASON};
