/**
 * A single message sent to a model and its pending response.
 *
 * @license BSD, see LICENSE.md.
 */

let nextChatId = 1;

/**
 * Get a new chat identifier unique within this page.
 *
 * @return {number} Positive integer.
 */
function getNextChatId() {
  const chatId = nextChatId;
  nextChatId += 1;
  return chatId;
}

/**
 * Immutable record of a user message and the promise of its response.
 */
class Prompt {
  /**
   * Create a new prompt.
   *
   * @param {number} chatId Integer identifying this prompt.
   * @param {string} userMessage The message sent by the user.
   * @param {Promise<string>} responsePromise Resolves to the model's complete response.
   */
  constructor(chatId, userMessage, responsePromise) {
    const self = this;
    self._chatId = chatId;
    self._userMessage = userMessage;
    self._responsePromise = responsePromise;

    // Callers still see the rejection through getCompleteResponse but an unobserved prompt does
    // not raise an unhandled rejection.
    responsePromise.catch(() => {});

    Object.freeze(self);
  }

  /**
   * Get the identifier of this prompt.
   *
   * @return {number} Integer chat ID.
   */
  getChatId() {
    return this._chatId;
  }

  /**
   * Get the message the user sent.
   *
   * @return {string} User message.
   */
  getUserMessage() {
    return this._userMessage;
  }

  /**
   * Get the complete response from the model.
   *
   * @return {Promise<string>} Resolves to the response text or rejects on failure.
   */
  getCompleteResponse() {
    return this._responsePromise;
  }
}

export {Prompt, getNextChatId};
