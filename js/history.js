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
import {Optional, makeEmpty, makeOptionalOf} from "./optional.js";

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
 * Base class for the seed validation strategies.
 *
 * Each strategy checks one rule of the seed format. `getApplies` scopes a rule to the
 * messages it concerns; `validate` throws on a violation.
 */
class HistorySeedValidatorStrategy {
  /**
   * Whether this rule applies to the message.
   *
   * @param {Object} message The message to inspect.
   * @return {boolean} True when the rule applies.
   */
  getApplies(message) {
    return true;
  }

  /**
   * Validate the message, throwing on a violation.
   *
   * @param {Object} message The message to validate.
   * @param {HistorySeedValidator} validator The validator holding the shared state.
   * @param {number} index The index of the message in the seed.
   */
  validate(message, validator, index) {
    throw new Error("validate must be implemented by subclasses.");
  }
}

/**
 * Every message must be a plain object.
 */
class MessageObjectStrategy extends HistorySeedValidatorStrategy {
  validate(message, validator, index) {
    if (!isPlainObject(message)) {
      throw new Error(`History seed message ${index} must be an object.`);
    }
  }
}

/**
 * Every message role must be one of user, assistant or tool.
 */
class MessageRoleStrategy extends HistorySeedValidatorStrategy {
  getApplies(message) {
    return isPlainObject(message);
  }

  validate(message, validator, index) {
    const roles = new Set(["user", "assistant", "tool"]);
    if (typeof message.role !== "string" || !roles.has(message.role)) {
      throw new Error(`History seed message ${index} has an invalid role.`);
    }
  }
}

/**
 * A user message needs a non-empty string content.
 */
class UserMessageStrategy extends HistorySeedValidatorStrategy {
  getApplies(message) {
    return isPlainObject(message) && message.role === "user";
  }

  validate(message, validator, index) {
    if (typeof message.content !== "string" || message.content.trim() === "") {
      throw new Error(`History seed message ${index} (user) needs a non-empty string content.`);
    }
  }
}

/**
 * An assistant message needs a string or null content; its tool calls are validated
 * by a ToolCallValidator and their ids registered as pending.
 */
class AssistantMessageStrategy extends HistorySeedValidatorStrategy {
  getApplies(message) {
    return isPlainObject(message) && message.role === "assistant";
  }

  validate(message, validator, index) {
    const where = `History seed message ${index}`;
    const content = message.content;
    if (content !== undefined && content !== null && typeof content !== "string") {
      throw new Error(`${where} (assistant) content must be a string or null.`);
    }
    const calls = message.tool_calls;
    if (calls !== undefined) {
      new ToolCallValidator().validate(calls, validator, index);
    }
  }
}

/**
 * A tool message needs an id answering a pending call and string content.
 */
class ToolMessageStrategy extends HistorySeedValidatorStrategy {
  getApplies(message) {
    return isPlainObject(message) && message.role === "tool";
  }

  validate(message, validator, index) {
    const where = `History seed message ${index}`;
    if (typeof message.tool_call_id !== "string" || message.tool_call_id === "") {
      throw new Error(`${where} (tool) needs a tool_call_id.`);
    }
    if (typeof message.content !== "string") {
      throw new Error(`${where} (tool) content must be a string.`);
    }
    validator.expectPending(message.tool_call_id, where);
  }
}

/**
 * Base class for the tool call validation strategies.
 */
class ToolCallValidationStrategy {
  /**
   * Whether this rule applies to the tool call.
   *
   * @param {Object} call The tool call to inspect.
   * @return {boolean} True when the rule applies.
   */
  getApplies(call) {
    return true;
  }

  /**
   * Validate the tool call, throwing on a violation.
   *
   * @param {Object} call The tool call to validate.
   * @param {string} at Human-readable location for error messages.
   */
  validate(call, at) {
    throw new Error("validate must be implemented by subclasses.");
  }
}

/**
 * A tool call must be a plain object.
 */
class CallObjectStrategy extends ToolCallValidationStrategy {
  validate(call, at) {
    if (!isPlainObject(call)) {
      throw new Error(`${at} must be an object.`);
    }
  }
}

/**
 * A tool call id must be a non-empty string.
 */
class CallIdStrategy extends ToolCallValidationStrategy {
  getApplies(call) {
    return isPlainObject(call);
  }

  validate(call, at) {
    if (typeof call.id !== "string" || call.id === "") {
      throw new Error(`${at} needs a non-empty string id.`);
    }
  }
}

/**
 * A tool call's function must name a callable function.
 */
class CallFunctionStrategy extends ToolCallValidationStrategy {
  getApplies(call) {
    return isPlainObject(call);
  }

  validate(call, at) {
    const fn = call.function;
    if (!isPlainObject(fn)) {
      throw new Error(`${at} needs a function object.`);
    }
    if (typeof fn.name !== "string" || fn.name === "") {
      throw new Error(`${at} needs a function name.`);
    }
  }
}

/**
 * A tool call's arguments must be a JSON string.
 */
class CallArgumentsStrategy extends ToolCallValidationStrategy {
  getApplies(call) {
    return isPlainObject(call) && isPlainObject(call.function);
  }

  validate(call, at) {
    if (typeof call.function.arguments !== "string" ||
        !tryParseJson(call.function.arguments).getIsValid()) {
      throw new Error(`${at} arguments must be a JSON string.`);
    }
  }
}

/**
 * Validates the tool calls of one assistant message, and registers their ids as pending.
 *
 * Usage: one validator per assistant message; ids are tracked by the owning seed validator.
 */
class ToolCallValidator {
  constructor() {
    this._strategies = [
      new CallObjectStrategy(),
      new CallIdStrategy(),
      new CallFunctionStrategy(),
      new CallArgumentsStrategy(),
    ];
  }

  /**
   * Validate the tool calls of one assistant message and register their ids as pending.
   *
   * @param {Array<Object>} calls The tool_calls array from the assistant message.
   * @param {HistorySeedValidator} validator The validator owning the pending ids.
   * @param {number} index The index of the assistant message in the seed.
   */
  validate(calls, validator, index) {
    const where = `History seed message ${index}`;
    if (!Array.isArray(calls) || calls.length === 0) {
      throw new Error(`${where} (assistant) tool_calls must be a non-empty array.`);
    }
    calls.forEach((call, callIndex) => {
      const at = `${where} tool call ${callIndex}`;
      for (const strategy of this._strategies) {
        if (strategy.getApplies(call)) {
          strategy.validate(call, at);
        }
      }
      validator.addPending(call.id);
    });
  }
}

/**
 * Automaton which validates a conversation seed message by message.
 *
 * Walks the seed once, keeping the ids of tool calls which are still unanswered in _pending
 * and the answered ones in _answered. Strategies validate each message as it is seen;
 * checkUnanswered does the final cross-message check.
 */
class HistorySeedValidator {
  constructor() {
    this._pending = new Map();
    this._answered = new Set();
    this._strategies = [
      new MessageObjectStrategy(),
      new MessageRoleStrategy(),
      new UserMessageStrategy(),
      new AssistantMessageStrategy(),
      new ToolMessageStrategy(),
    ];
  }

  /**
   * Validate a whole seed, including the cross-message checks.
   *
   * @param {Array<Object>} messages The messages to validate.
   */
  validateSeed(messages) {
    if (!Array.isArray(messages)) {
      throw new Error("History seed must be an array of messages.");
    }
    messages.forEach((message, index) => this.processMessage(message, index));
    this.checkUnanswered();
  }

  /**
   * Validate a single message, applying every strategy whose getApplies holds.
   *
   * @param {Object} message The message to process.
   * @param {number} index The index of the message in the seed.
   */
  processMessage(message, index) {
    for (const strategy of this._strategies) {
      if (strategy.getApplies(message)) {
        strategy.validate(message, this, index);
      }
    }
  }

  /**
   * Register a tool call id from an assistant message.
   *
   * @param {string} id The tool call id.
   */
  addPending(id) {
    if (this._pending.has(id)) {
      throw new Error(`History seed tool call "${id}" appears more than once.`);
    }
    this._pending.set(id, true);
  }

  /**
   * Check that a tool message answers a pending tool call exactly once.
   *
   * @param {string} id The tool call id answered.
   * @param {string} where Human-readable location for error messages.
   */
  expectPending(id, where) {
    if (!this._pending.has(id)) {
      throw new Error(`${where} references unknown tool_call_id "${id}".`);
    }
    if (this._answered.has(id)) {
      throw new Error(`${where} answers tool_call_id "${id}" more than once.`);
    }
    this._answered.add(id);
  }

  /**
   * Throw if any tool call in the seed is left unanswered.
   */
  checkUnanswered() {
    for (const id of this._pending.keys()) {
      if (!this._answered.has(id)) {
        throw new Error(`History seed has an unanswered tool call "${id}".`);
      }
    }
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
   * @param {string|null} content Text the model produced, empty for none.
   * @param {Array<Object>} toolCalls Tool calls the model made, in OpenAI wire format.
   * @param {string|null} reasoning The reasoning text, if any.
   * @param {boolean} includeReasoning Whether to include the reasoning text.
   * @return {Optional<Object>} The assistant message, or empty when there is nothing to record.
   */
  buildAssistantMessage(content, toolCalls, reasoning, includeReasoning) {
    const text = typeof content === "string" ? content : undefined;
    const think = typeof reasoning === "string" ? reasoning : undefined;
    const calls = Array.isArray(toolCalls) ? toolCalls : [];
    if (text === undefined && calls.length === 0) {
      return makeEmpty();
    }
    const message = {role: "assistant", content: text === undefined ? null : text};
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
    if (includeReasoning && typeof think === "string" && think !== "") {
      message.reasoning = think;
    }
    return makeOptionalOf(message);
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
   * @param {Array<Object>} messages The messages to validate.
   * @return {void}
   */
  validateHistorySeed(messages) {
    new HistorySeedValidator().validateSeed(messages);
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
    const assistantMessage = assistant === null || assistant === undefined ?
      undefined : assistant;
    let final = messages.slice();
    if (assistantMessage !== undefined && assistantMessage !== null) {
      final.push(assistantMessage);
    }
    final = this.dropUnansweredToolRounds(final);
    const maxMessages = model.getMaxHistoryMessages();
    final = this.trimHistory(final, maxMessages.isPresent() ? maxMessages.get() : null);
    model._setHistory(final);
  }
}

/** Shared instance of the history operations. */
const historyManager = new HistoryManager();

export {HistoryManager, historyManager};
