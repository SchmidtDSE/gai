/**
 * Conversation history helpers for the model and the agent.
 *
 * History is the full OpenAI chat conversation (user, assistant and tool
 * messages). The model stores it so a conversation can span sends; the agent
 * seeds its per-turn conversation from it and writes the settled conversation
 * back at the end of the turn.
 *
 * @license BSD, see LICENSE.md.
 */

import {getJsonTextOrDefault, isPlainObject, tryParseJson} from "./validation.js";

/** The automaton has settled on what to keep. */
const STATE_DONE = 0;

/** The sanitizer is still looking for the end of the coherent prefix. */
const STATE_SANITIZING = 1;

/** The trimmer is still looking for how much of the start to keep. */
const STATE_TRIMMING = 2;

/**
 * Automaton which drops the trailing messages of a conversation which leave a
 * tool call unanswered.
 *
 * Starts at the end of the conversation in the STATE_SANITIZING state and
 * walks backwards one message per step. It switches to STATE_DONE upon
 * reaching the start of the list (nothing to drop), upon an assistant message
 * with tool calls (everything from it on is dropped, unless every call is
 * answered), or upon any other assistant or user message (nothing to drop).
 */
class ConversationSanitizer {
  /**
   * @param {Array<Object>} messages The conversation to sanitize.
   */
  constructor(messages) {
    this._messages = messages;
    this._position = messages.length;
    this._cut = messages.length;
    this._state = STATE_SANITIZING;
  }

  /**
   * Whether the automaton has settled on what to keep.
   *
   * @return {boolean} True when the automaton is done.
   */
  getIsDone() {
    return this._state === STATE_DONE;
  }

  /**
   * Process one message, starting from the end of the list and moving backwards.
   */
  step() {
    if (this.getIsDone()) {
      return;
    }
    const newPosition = this._position - 1;
    if (newPosition < 0) {
      this._state = STATE_DONE;
      return;
    }
    const message = this._messages[newPosition];
    if (this._tryUpdateCut(message, newPosition)) {
      this._state = STATE_DONE;
      return;
    }
    if (this._getIsAssistantOrUser(message)) {
      this._state = STATE_DONE;
      return;
    }
    this._position = newPosition;
  }

  /**
   * Get the kept conversation once the automaton is done.
   *
   * @return {Array<Object>} The longest leading run of messages which is coherent.
   */
  getResult() {
    return this._messages.slice(0, this._cut);
  }

  /**
   * Move the cut to the message when it is an assistant message with tool calls
   * which were not all answered.
   *
   * @param {Object} message The message to inspect.
   * @param {number} index The index of the message in the conversation.
   * @return {boolean} True if the message is an assistant message with tool calls.
   */
  _tryUpdateCut(message, index) {
    if (!this._getIsToolCallAssistant(message)) {
      return false;
    }
    const answered = this._getAnsweredToolCallIds(index);
    const allAnswered = message.tool_calls.every((call) => answered.has(call.id));
    if (!allAnswered) {
      this._cut = index;
    }
    return true;
  }

  /**
   * Determine if the message is an assistant message asking for tool calls.
   *
   * @param {Object} message The message to inspect.
   * @return {boolean} True if the message is an assistant message with tool calls.
   */
  _getIsToolCallAssistant(message) {
    if (message.role !== "assistant") {
      return false;
    } else if (!Array.isArray(message.tool_calls)) {
      return false;
    } else if (message.tool_calls.length === 0) {
      return false;
    } else {
      return true;
    }
  }

  /**
   * Get the ids of the tool calls which were answered after a position.
   *
   * @param {number} index The index of the message to look after.
   * @return {Set<string>} The ids of the answered tool calls.
   */
  _getAnsweredToolCallIds(index) {
    const answered = this._messages.slice(index + 1)
      .filter((message) => message.role === "tool")
      .map((message) => message.tool_call_id);
    return new Set(answered);
  }

  /**
   * Determine if the message is an assistant or user message.
   *
   * @param {Object} message The message to inspect.
   * @return {boolean} True if the message is an assistant or user message.
   */
  _getIsAssistantOrUser(message) {
    return message.role === "assistant" || message.role === "user";
  }
}

/**
 * Automaton which trims a conversation down to a maximum number of messages.
 *
 * Rounds start at user messages. Starts at the end of the conversation in the
 * STATE_TRIMMING state and walks backwards one message per step, growing the
 * kept suffix round by round while the cap allows. It switches to STATE_DONE
 * upon reaching the start of the list or a round which no longer fits. The
 * last round is always kept, even when it alone exceeds the cap, and rounds
 * with no user message are always kept whole.
 */
class ConversationTrimmer {
  /**
   * @param {Array<Object>} messages The conversation to trim.
   * @param {number|null} maxMessages Maximum number of messages or null for no limit.
   */
  constructor(messages, maxMessages) {
    this._messages = messages;
    this._maxMessages = maxMessages;
    this._position = messages.length;
    this._cut = 0;
    this._seenRoundStart = false;
    this._state = STATE_TRIMMING;
    if (maxMessages === null || messages.length <= maxMessages) {
      this._state = STATE_DONE;
    }
  }

  /**
   * Whether the automaton has settled on what to keep.
   *
   * @return {boolean} True when the automaton is done.
   */
  getIsDone() {
    return this._state === STATE_DONE;
  }

  /**
   * Process one message, starting from the end of the list and moving backwards.
   */
  step() {
    if (this.getIsDone()) {
      return;
    }
    const nextPosition = this._position - 1;
    if (nextPosition < 0) {
      this._state = STATE_DONE;
      return;
    }
    if (this._messages[nextPosition].role === "user") {
      this._processRoundStart(nextPosition);
    }
    if (this._state === STATE_DONE) {
      return;
    }
    this._position = nextPosition;
  }

  /**
   * Get the kept conversation once the automaton is done.
   *
   * @return {Array<Object>} The kept suffix of the conversation.
   */
  getResult() {
    return this._messages.slice(this._cut);
  }

  /**
   * Fold a round start (a user message) into the kept suffix.
   *
   * Extends the kept suffix when the round fits the cap. When it does not, the
   * automaton is done: earlier rounds are longer still, except for the last
   * round, which is kept whole even when it exceeds the cap.
   *
   * @param {number} index The index of the user message.
   */
  _processRoundStart(index) {
    const remaining = this._messages.length - index;
    if (remaining <= this._maxMessages) {
      this._cut = index;
      this._seenRoundStart = true;
      return;
    }
    if (!this._seenRoundStart) {
      // The last round alone exceeds the cap; keep it whole.
      this._cut = index;
    }
    this._state = STATE_DONE;
  }
}

/**
 * History operations shared by the model and the agent.
 *
 * Every method is stateless; a single shared instance is exported.
 */
class HistoryManager {
  /**
   * Deep copy of a list of chat messages.
   *
   * @param {Array<Object>} messages Messages to copy.
   * @return {Array<Object>} A copy that shares no references with the input.
   */
  copyMessages(messages) {
    return JSON.parse(JSON.stringify(messages));
  }

  /**
   * Drop the trailing messages of a conversation which leave a tool call
   * unanswered.
   *
   * A conversation whose last assistant message asks for tool calls which were
   * never answered (for example a turn cancelled mid-round) is not valid input
   * for the next request, so everything from that assistant message on is
   * dropped. A conversation which ends with tool messages whose calls are all
   * answered is left alone.
   *
   * @param {Array<Object>} messages The conversation to sanitize.
   * @return {Array<Object>} The longest leading run of messages which is coherent.
   */
  dropUnansweredToolRounds(messages) {
    const sanitizer = new ConversationSanitizer(messages);
    while (!sanitizer.getIsDone()) {
      sanitizer.step();
    }
    return sanitizer.getResult();
  }

  /**
   * Drop whole oldest rounds until at most maxMessages messages remain.
   *
   * Rounds start at user messages. Dropping whole rounds keeps tool call
   * messages with their assistant message and keeps every remaining conversation
   * valid. If a single round exceeds the cap it is kept whole.
   *
   * @param {Array<Object>} messages The conversation to trim.
   * @param {number|null} maxMessages Maximum number of messages or null for no limit.
   * @return {Array<Object>} The trimmed conversation (a new array).
   */
  trimHistory(messages, maxMessages) {
    const trimmer = new ConversationTrimmer(messages, maxMessages);
    while (!trimmer.getIsDone()) {
      trimmer.step();
    }
    return trimmer.getResult();
  }

  /**
   * Build the assistant message for the end of a turn.
   *
   * @param {string|null} content Text the model produced, or null if none.
   * @param {Array<Object>} toolCalls Tool calls the model made, in OpenAI wire format.
   * @param {string|null} reasoning The reasoning text, if any.
   * @param {boolean} includeReasoning Whether to include the reasoning text.
   * @return {Object|null} The assistant message, or null when there is nothing to record.
   */
  buildAssistantMessage(content, toolCalls, reasoning, includeReasoning) {
    const calls = Array.isArray(toolCalls) ? toolCalls : [];
    if (content === null && calls.length === 0) {
      return null;
    }
    const message = {role: "assistant", content: content};
    if (calls.length > 0) {
      message.tool_calls = calls.map((call) => ({
        id: call.getId ? call.getId() : call.id,
        type: "function",
        function: {
          name: call.getName ? call.getName() : call.function.name,
          arguments: this._getArgumentsOrEmpty(call),
        },
      }));
    }
    if (includeReasoning && typeof reasoning === "string" && reasoning !== "") {
      message.reasoning = reasoning;
    }
    return message;
  }

  /**
   * Get the JSON text of a tool call's arguments.
   *
   * @param {Object} call A ToolCall instance or a tool call in OpenAI wire format.
   * @return {string} The JSON text of the arguments, "{}" when missing or malformed.
   */
  _getArgumentsOrEmpty(call) {
    if (call.getArguments) {
      return getJsonTextOrDefault(call.getArguments(), "{}");
    }
    const args = call.function.arguments;
    if (args === undefined || args === null) {
      return "{}";
    }
    return args;
  }

  /**
   * Validate a conversation seed for a builder.
   *
   * Throws with a descriptive message on the first problem found. A seed must
   * be a list of plain objects with a role of "user", "assistant" or "tool".
   * Assistant messages may carry tool calls; every tool call must be answered
   * by exactly one later tool message in the same seed.
   *
   * @param {Array<Object>} messages The messages to validate.
   * @return {void}
   */
  validateHistorySeed(messages) {
    if (!Array.isArray(messages)) {
      throw new Error("History seed must be an array of messages.");
    }
    const pending = new Map();
    const answered = new Set();
    const roles = new Set(["user", "assistant", "tool"]);
    messages.forEach((message, index) => {
      const where = `History seed message ${index}`;
      if (!isPlainObject(message)) {
        throw new Error(`${where} must be an object.`);
      }
      if (typeof message.role !== "string" || !roles.has(message.role)) {
        throw new Error(`${where} has an invalid role.`);
      }
      if (message.role === "user") {
        if (typeof message.content !== "string" || message.content.trim() === "") {
          throw new Error(`${where} (user) needs a non-empty string content.`);
        }
        return;
      }
      if (message.role === "assistant") {
        const content = message.content;
        if (content !== undefined && content !== null && typeof content !== "string") {
          throw new Error(`${where} (assistant) content must be a string or null.`);
        }
        const calls = message.tool_calls;
        if (calls !== undefined) {
          this._validateToolCalls(calls, where, pending);
        }
        return;
      }
      // role === "tool"
      if (typeof message.tool_call_id !== "string" || message.tool_call_id === "") {
        throw new Error(`${where} (tool) needs a tool_call_id.`);
      }
      if (typeof message.content !== "string") {
        throw new Error(`${where} (tool) content must be a string.`);
      }
      if (!pending.has(message.tool_call_id)) {
        throw new Error(`${where} references unknown tool_call_id "${message.tool_call_id}".`);
      }
      if (answered.has(message.tool_call_id)) {
        throw new Error(`${where} answers tool_call_id "${message.tool_call_id}" more than once.`);
      }
      answered.add(message.tool_call_id);
    });
    for (const id of pending.keys()) {
      if (!answered.has(id)) {
        throw new Error(`History seed has an unanswered tool call "${id}".`);
      }
    }
  }

  /**
   * Validate the tool calls of an assistant message and register their ids as pending.
   *
   * @param {Array<Object>} calls The tool calls to validate.
   * @param {string} where Human-readable location for error messages.
   * @param {Map<string, number>} pending Map of pending tool call ids to their position.
   * @return {void}
   */
  _validateToolCalls(calls, where, pending) {
    if (!Array.isArray(calls) || calls.length === 0) {
      throw new Error(`${where} (assistant) tool_calls must be a non-empty array.`);
    }
    calls.forEach((call, index) => {
      const at = `${where} tool call ${index}`;
      if (!isPlainObject(call)) {
        throw new Error(`${at} must be an object.`);
      }
      if (typeof call.id !== "string" || call.id === "") {
        throw new Error(`${at} needs a non-empty string id.`);
      }
      const fn = call.function;
      if (!isPlainObject(fn)) {
        throw new Error(`${at} needs a function object.`);
      }
      if (typeof fn.name !== "string" || fn.name === "") {
        throw new Error(`${at} needs a function name.`);
      }
      if (typeof fn.arguments !== "string" || !tryParseJson(fn.arguments).getIsValid()) {
        throw new Error(`${at} arguments must be a JSON string.`);
      }
      if (pending.has(call.id)) {
        throw new Error(`${at} reuses tool_call_id "${call.id}".`);
      }
      pending.set(call.id, index);
    });
  }

  /**
   * Record the settled conversation on a model, honoring its history settings.
   *
   * @param {Object} model The model whose history to update.
   * @param {Array<Object>} messages The conversation so far.
   * @param {Object|null} assistant The assistant message to append, if any.
   * @param {boolean} failed True if the turn failed or was cancelled.
   */
  recordHistory(model, messages, assistant, failed) {
    if (!model.getHistoryEnabled()) {
      return;
    }
    if (failed && !model.getHistoryIncludeFailedTurns()) {
      return;
    }
    let final = messages.slice();
    if (assistant !== null) {
      final.push(assistant);
    }
    final = this.dropUnansweredToolRounds(final);
    final = this.trimHistory(final, model.getMaxHistoryMessages());
    model._setHistory(final);
  }
}

/** Shared instance of the history operations. */
const historyManager = new HistoryManager();

export {HistoryManager, historyManager};
