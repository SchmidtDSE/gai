/**
 * A single user message handled by an Agent and the responses it produced.
 *
 * @license BSD, see LICENSE.md.
 */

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
    /** @private {string} One of the TurnResponseType values. */
    self._type = type;
    /** @private {string} Text of the response. */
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
 */
class TurnState {
  /**
   * Create state for a pending turn.
   */
  constructor() {
    const self = this;
    /** @private {Array<TurnResponse>} Responses collected so far. */
    self._responses = [];
    /** @private {boolean} Whether the turn has resolved or rejected. */
    self._settled = false;
    /** @private {function(Array<TurnResponse>): void} Resolves the complete log. */
    self._resolve = null;
    /** @private {function(Error): void} Rejects the complete log. */
    self._reject = null;
    /** @private {Promise<Array<TurnResponse>>} Settles with the turn. */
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
    /** @private {number} Integer identifying this turn. */
    self._chatId = chatId;
    /** @private {string} Message sent by the user. */
    self._userMessage = userMessage;
    /** @private {TurnState} Shared internal state. */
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
