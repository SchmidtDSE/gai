/**
 * A request from the model to run a tool which a user may approve or deny.
 *
 * @license BSD, see LICENSE.md.
 */

import {deepFreezeJsonCopy} from "./tool.js";
import {getStringOrDefault, requireString} from "./validation.js";

/** Reason recorded on a request which was denied because its turn was cancelled. */
const CANCELLED_REASON = "The turn was cancelled.";

/**
 * States a tool request can be in.
 *
 * @readonly
 * @enum {string}
 */
const ToolRequestStatus = Object.freeze({
  PENDING: "pending",
  APPROVED: "approved",
  DENIED: "denied",
});

/**
 * Immutable decision made about a tool request.
 */
class ToolDecision {
  /**
   * Create a decision.
   *
   * @param {boolean} isApproved True if the tool may run.
   * @param {string} reason Why it was denied or an empty string.
   */
  constructor(isApproved, reason) {
    const self = this;
    /** @private {boolean} True if the tool may run. */
    self._isApproved = isApproved;
    /** @private {string} Why it was denied or empty. */
    self._reason = reason;
    Object.freeze(self);
  }

  /**
   * Determine if the tool may run.
   *
   * @return {boolean} True if approved.
   */
  isApproved() {
    const self = this;
    return self._isApproved;
  }

  /**
   * Get why the request was denied.
   *
   * @return {string} The reason or an empty string.
   */
  getReason() {
    const self = this;
    return self._reason;
  }
}

/**
 * Mutable internal state of a tool request, shared with the code waiting for a decision.
 *
 * Not part of the public API. The first decision wins and later ones are ignored.
 */
class ToolRequestState {
  /**
   * Create state for a request.
   *
   * @param {boolean} preApproved True if the request starts out approved.
   */
  constructor(preApproved) {
    const self = this;
    /** @private {string} One of the ToolRequestStatus values. */
    self._status = ToolRequestStatus.PENDING;
    /** @private {string} Why the request was denied or empty. */
    self._reason = "";
    /** @private {function(ToolDecision): void} Resolves the decision. */
    self._resolve = null;
    /** @private {Promise<ToolDecision>} Resolves once a decision is made. */
    self._promise = new Promise((resolve) => {
      self._resolve = resolve;
    });

    if (preApproved) {
      self.approve();
    }
  }

  /**
   * Get the status.
   *
   * @return {string} One of the ToolRequestStatus values.
   */
  getStatus() {
    const self = this;
    return self._status;
  }

  /**
   * Get why the request was denied.
   *
   * @return {string} The reason or an empty string.
   */
  getReason() {
    const self = this;
    return self._reason;
  }

  /**
   * Get the promise of the decision.
   *
   * @return {Promise<ToolDecision>} Resolves when the request is approved or denied.
   */
  getDecision() {
    const self = this;
    return self._promise;
  }

  /**
   * Approve the request unless a decision was already made.
   */
  approve() {
    const self = this;
    if (self._status === ToolRequestStatus.PENDING) {
      self._status = ToolRequestStatus.APPROVED;
      self._resolve(new ToolDecision(true, ""));
    }
  }

  /**
   * Deny the request unless a decision was already made.
   *
   * @param {string} reason Why it was denied, possibly empty.
   */
  deny(reason) {
    const self = this;
    if (self._status === ToolRequestStatus.PENDING) {
      self._status = ToolRequestStatus.DENIED;
      self._reason = reason;
      self._resolve(new ToolDecision(false, reason));
    }
  }
}

/**
 * A tool call the model made, offered to the user to approve or deny.
 *
 * The first decision wins and any later call to approve or deny does nothing, including once the
 * turn has settled or been cancelled, so a double click is safe.
 *
 * @example
 * agentBuilder.setOnToolProposal((turn, request) => {
 *   if (request.getName() === "calculate") {
 *     request.approve();
 *   } else {
 *     request.deny("Only calculating is allowed.");
 *   }
 * });
 */
class ToolRequest {
  /**
   * Create a request. Made by the Agent.
   *
   * @param {string} id Identifier of the tool call.
   * @param {string} name Name of the tool.
   * @param {Object} args Parsed arguments, which are copied and frozen.
   * @param {ToolRequestState} state Internal state which holds the decision.
   */
  constructor(id, name, args, state) {
    const self = this;
    /** @private {string} Identifier of the tool call. */
    self._id = id;
    /** @private {string} Name of the tool. */
    self._name = name;
    /** @private {Object} Deep frozen parsed arguments. */
    self._arguments = deepFreezeJsonCopy(args, "Arguments");
    /** @private {ToolRequestState} Shared internal state. */
    self._state = state;
    Object.freeze(self);
  }

  /**
   * Get the identifier of the tool call.
   *
   * @return {string} The id.
   */
  getId() {
    const self = this;
    return self._id;
  }

  /**
   * Get the name of the tool.
   *
   * @return {string} The name.
   */
  getName() {
    const self = this;
    return self._name;
  }

  /**
   * Get the arguments the model gave.
   *
   * @return {Object} Deep frozen parsed arguments.
   */
  getArguments() {
    const self = this;
    return self._arguments;
  }

  /**
   * Get the status of the request.
   *
   * @return {string} "pending", "approved" or "denied".
   */
  getStatus() {
    const self = this;
    return self._state.getStatus();
  }

  /**
   * Get why the request was denied.
   *
   * @return {string} The reason or an empty string if there was none or it was not denied.
   */
  getReason() {
    const self = this;
    return self._state.getReason();
  }

  /**
   * Let the tool run. Does nothing if a decision was already made.
   */
  approve() {
    const self = this;
    self._state.approve();
  }

  /**
   * Stop the tool from running, which also ends the turn. Does nothing if a decision was already
   * made.
   *
   * @param {string=} reason Optional reason which is reported in the turn log.
   */
  deny(reason) {
    const self = this;
    if (reason !== undefined) {
      requireString(reason, "Reason");
    }
    self._state.deny(getStringOrDefault(reason, ""));
  }

  /**
   * Get the promise of the decision. Package-internal, used by Agent.
   *
   * @private
   * @return {Promise<ToolDecision>} Resolves when the request is approved or denied.
   */
  _getDecision() {
    const self = this;
    return self._state.getDecision();
  }
}

export {CANCELLED_REASON, ToolDecision, ToolRequest, ToolRequestState, ToolRequestStatus};
