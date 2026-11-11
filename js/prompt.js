/**
 * A single message sent to a model and its pending response.
 *
 * @license BSD, see LICENSE.md.
 */

/**
 * Source of chat identifiers which are unique within this page.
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

/** Shared counter used for all prompts on this page. */
const chatIdCounter = new ChatIdCounter();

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
    self._responsePromise.catch(() => {});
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
   * Get the message the user sent.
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
   * @return {Promise<string>} Resolves to the response text or rejects on failure.
   */
  getCompleteResponse() {
    const self = this;
    return self._responsePromise;
  }
}

export {Prompt, ChatIdCounter, chatIdCounter};
