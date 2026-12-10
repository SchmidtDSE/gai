/**
 * Conversation history helpers shared by the model and the agent.
 *
 * History is the full OpenAI chat conversation (user, assistant and tool
 * messages). The model stores it so a conversation can span sends; the agent
 * seeds its per-turn conversation from it and writes the settled conversation
 * back at the end of the turn.
 *
 * @license BSD, see LICENSE.md.
 */

import {getJsonTextOrDefault} from "./validation.js";

/**
 * Deep copy of a list of chat messages.
 *
 * @param {Array<Object>} messages Messages to copy.
 * @return {Array<Object>} A copy that shares no references with the input.
 */
function copyMessages(messages) {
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
 * @return {Array<Object>} The longest suffix of messages which is coherent.
 */
function dropUnansweredToolRounds(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const isToolCallAssistant = message.role === "assistant" &&
        Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
    if (isToolCallAssistant) {
      const answered = new Set(
        messages.slice(i + 1).filter((x) => x.role === "tool").map((x) => x.tool_call_id),
      );
      const allAnswered = message.tool_calls.every((call) => answered.has(call.id));
      return allAnswered ? messages : messages.slice(0, i);
    }
    if (message.role === "assistant" || message.role === "user") {
      return messages;
    }
  }
  return messages;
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
function trimHistory(messages, maxMessages) {
  if (maxMessages === null || messages.length <= maxMessages) {
    return messages.slice();
  }
  const boundaries = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user") {
      boundaries.push(i);
    }
  }
  // Drop whole oldest rounds, but never the current (last) round, even if it alone exceeds the cap.
  for (let b = 0; b < boundaries.length - 1; b++) {
    const next = boundaries[b + 1];
    if (messages.length - next <= maxMessages) {
      return messages.slice(next);
    }
  }
  return messages.slice(boundaries[boundaries.length - 1]);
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
function buildAssistantMessage(content, toolCalls, reasoning, includeReasoning) {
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
        arguments: call.getArguments ?
          getJsonTextOrDefault(call.getArguments(), "{}") :
          call.function.arguments,
      },
    }));
  }
  if (includeReasoning && typeof reasoning === "string" && reasoning !== "") {
    message.reasoning = reasoning;
  }
  return message;
}

/**
 * Record the settled conversation on a model, honoring its history settings.
 *
 * @param {Object} model The model whose history to update.
 * @param {Array<Object>} messages The conversation so far.
 * @param {Object|null} assistant The assistant message to append, if any.
 * @param {boolean} failed True if the turn failed or was cancelled.
 */
function recordHistory(model, messages, assistant, failed) {
  if (!model._historyEnabled) {
    return;
  }
  if (failed && !model._historyIncludeFailedTurns) {
    return;
  }
  let final = messages.slice();
  if (assistant !== null) {
    final.push(assistant);
  }
  final = dropUnansweredToolRounds(final);
  final = trimHistory(final, model._maxHistoryMessages);
  const store = model._history;
  store.length = 0;
  for (const message of copyMessages(final)) {
    store.push(message);
  }
}

export {copyMessages, dropUnansweredToolRounds, trimHistory, buildAssistantMessage, recordHistory};
