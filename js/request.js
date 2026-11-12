/**
 * Pure functions which build requests for and parse responses from chat completions endpoints.
 *
 * @license BSD, see LICENSE.md.
 */

import {findReasoningStrategy} from "./reasoning.js";
import {
  getArrayOrDefault,
  getAsString,
  getStringOrDefault,
  isThenable,
  tryParseJson,
} from "./validation.js";

/**
 * Version sent in the X-Client header.
 *
 * Browsers cannot read package.json at runtime so this is written out by hand. A test in
 * test/test_request.js compares it to package.json, so bump both together.
 */
const GAI_VERSION = "1.0.0";

/** Matches a think block in response content. */
const THINK_PATTERN = /<think>([\s\S]*?)<\/think>/g;

/**
 * Check if a URL's host matches any of the given suffixes.
 *
 * @example
 * // Returns true
 * isClientHeaderHost("https://api.nrp-nautilus.io/v1", ["nrp-nautilus.io"]);
 * // Returns false
 * isClientHeaderHost("https://evilnrp-nautilus.io/v1", ["nrp-nautilus.io"]);
 *
 * @param {string} url Full request URL.
 * @param {Array<string>} suffixes Host suffixes like nrp-nautilus.io.
 * @return {boolean} True if the host equals a suffix or is a subdomain of it.
 */
function isClientHeaderHost(url, suffixes) {
  const getHostname = () => {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch (e) {
      return null;
    }
  };

  const hostname = getHostname();
  if (hostname === null) {
    return false;
  }

  return suffixes.some((suffix) => {
    const lower = suffix.toLowerCase();
    return hostname === lower || hostname.endsWith("." + lower);
  });
}

/**
 * Build one chat message for the request body, optionally marking it for prompt caching.
 *
 * Providers that support prompt caching (for example through OpenRouter) cache everything up to
 * and including a message part carrying an ephemeral cache_control marker. Those markers can only
 * be attached to structured content parts, so a plain string message is rewritten as a single
 * text part with the marker. Messages that are not marked, and messages whose content is already
 * structured (such as tool results or multi-part content), are passed through unchanged so their
 * shape is never altered. The input message is never mutated.
 *
 * @example
 * buildRequestMessage({role: "user", content: "hi"}, true);
 * // {role: "user", content: [{type: "text", text: "hi", cache_control: {type: "ephemeral"}}]}
 *
 * @param {Object} message Chat message in OpenAI format.
 * @param {boolean} isCached True if this message should carry the cache marker.
 * @return {Object} The message to send, either the original or a copy with a cache marker.
 */
function buildRequestMessage(message, isCached) {
  if (isCached && typeof message.content === "string") {
    const part = {type: "text", text: message.content, cache_control: {type: "ephemeral"}};
    return {...message, content: [part]};
  } else {
    return message;
  }
}

/**
 * Build the JSON request body for a conversation.
 *
 * Prompt caching marks only the first user message so the cached prefix stays stable.
 *
 * @example
 * buildRequestBody(model, [{role: "user", content: "hi"}], [], null);
 *
 * @param {Model} model Model whose values are read through its getters.
 * @param {Array<Object>} messages Chat messages in OpenAI format.
 * @param {Array<Object>} tools OpenAI tool definitions, omitted from the body if empty.
 * @param {string|null} toolChoice Tool choice, omitted from the body if null.
 * @return {string} JSON string to send.
 */
function buildRequestBody(model, messages, tools, toolChoice) {
  const firstUserIndex = messages.findIndex((x) => x.role === "user");

  const getMessage = (message, index) => {
    return buildRequestMessage(message, model.getPromptCache() && index === firstUserIndex);
  };

  let body = {
    model: model.getModelName(),
    messages: messages.map(getMessage),
    temperature: model.getTemperature(),
    top_p: model.getTopP(),
    session_id: String(model.getSessionId()),
    user: String(model.getSessionId()),
  };

  if (tools.length > 0) {
    body.tools = tools;
  }
  if (toolChoice !== null) {
    body.tool_choice = toolChoice;
  }
  if (model.getSeed() !== null) {
    body.seed = model.getSeed();
  }
  if (model.getMaxTokens() !== null) {
    body.max_tokens = model.getMaxTokens();
  }

  const strategy = findReasoningStrategy(model.getReasoningType());
  body = strategy.apply(body, model.getReasoning());

  return JSON.stringify(body);
}

/**
 * Build HTTP request headers.
 *
 * @param {Model} model Model whose values are read through its getters.
 * @param {string} url Full request URL.
 * @return {Object<string, string>} Headers.
 */
function buildRequestHeaders(model, url) {
  const headers = {"Content-Type": "application/json"};
  if (model.getApiKey().trim() !== "") {
    headers["Authorization"] = "Bearer " + model.getApiKey();
  }
  if (isClientHeaderHost(url, model.getClientHeaderHosts())) {
    headers["X-Client"] = "gai/" + GAI_VERSION;
  }
  return headers;
}

/**
 * Immutable tool call requested by a model.
 *
 * @example
 * const call = prompt.getToolCalls()[0];
 * call.getName();  // "calculate"
 * JSON.parse(call.getArguments());  // {expression: "5 + 5"}
 */
class ToolCall {
  /**
   * Create a tool call.
   *
   * @param {string} id Identifier the tool result must echo.
   * @param {string} name Name of the requested tool.
   * @param {string} args Raw JSON text of the arguments as sent by the model.
   */
  constructor(id, name, args) {
    const self = this;
    /** @private {string} Identifier the tool result must echo. */
    self._id = id;
    /** @private {string} Name of the requested tool. */
    self._name = name;
    /** @private {string} Raw JSON text of the arguments. */
    self._arguments = args;
    Object.freeze(self);
  }

  /**
   * Get the identifier of this call.
   *
   * @return {string} Call identifier.
   */
  getId() {
    const self = this;
    return self._id;
  }

  /**
   * Get the name of the requested tool.
   *
   * @return {string} Tool name, which may be empty if the model omitted it.
   */
  getName() {
    const self = this;
    return self._name;
  }

  /**
   * Get the arguments as raw JSON text.
   *
   * @return {string} Raw JSON text, not validated.
   */
  getArguments() {
    const self = this;
    return self._arguments;
  }
}

/**
 * Immutable content, reasoning and tool calls extracted from a model response.
 *
 * @example
 * const parsed = parseResponse(body);
 * parsed.getContent();
 * parsed.getReasoning();
 * parsed.getToolCalls();
 */
class ParsedResponse {
  /**
   * Create a parsed response.
   *
   * @param {string} content Response text without think blocks.
   * @param {string|null} reasoning Reasoning text or null if there was none.
   * @param {Array<ToolCall>} toolCalls Tool calls requested by the model, possibly empty.
   */
  constructor(content, reasoning, toolCalls) {
    const self = this;
    /** @private {string} Response text without think blocks. */
    self._content = content;
    /** @private {string|null} Reasoning text or null if there was none. */
    self._reasoning = reasoning;
    /** @private {Array<ToolCall>} Tool calls requested by the model. */
    self._toolCalls = Object.freeze(toolCalls.slice());
    Object.freeze(self);
  }

  /**
   * Get the response text.
   *
   * @return {string} Content with think blocks removed.
   */
  getContent() {
    const self = this;
    return self._content;
  }

  /**
   * Get the reasoning text.
   *
   * @return {string|null} Reasoning or null if there was none.
   */
  getReasoning() {
    const self = this;
    return self._reasoning;
  }

  /**
   * Get the tool calls the model requested.
   *
   * @return {Array<ToolCall>} Frozen list, empty if none.
   */
  getToolCalls() {
    const self = this;
    return self._toolCalls;
  }
}

/**
 * Split think blocks out of content.
 *
 * @param {string} content Raw message content.
 * @return {{content: string, thoughts: Array<string>}} Content without think blocks and the
 *     trimmed text of each block.
 */
function extractThinkBlocks(content) {
  const thoughts = [];
  const stripped = content.replace(THINK_PATTERN, (match, thought) => {
    thoughts.push(thought.trim());
    return "";
  });
  return {content: thoughts.length === 0 ? content : stripped.trim(), thoughts: thoughts};
}

/**
 * Get reasoning text from the structured fields of a message.
 *
 * @param {Object} message The first choice's message.
 * @return {string|null} First non-empty reasoning field or null.
 */
function getStructuredReasoning(message) {
  const isText = (x) => getStringOrDefault(x, null, false) !== null;

  if (isText(message.reasoning)) {
    return message.reasoning;
  } else if (isText(message.reasoning_content)) {
    return message.reasoning_content;
  }

  const details = message.reasoning_details;
  if (Array.isArray(details)) {
    const texts = details.map((x) => (x ? x.text : null)).filter(isText);
    if (texts.length > 0) {
      return texts.join("\n\n");
    }
  }
  return null;
}

/**
 * Read the tool calls from the message of a response.
 *
 * A missing id becomes call_<index>, a missing name becomes an empty string, object arguments
 * are written out as JSON and missing arguments become an empty string.
 *
 * @param {Object|undefined} message The first choice's message.
 * @return {Array<ToolCall>} Tool calls, empty if there are none.
 */
function parseToolCalls(message) {
  const safeMessage = message || {};

  const getCall = (entry, index) => {
    const safeEntry = entry || {};
    const fn = safeEntry.function || {};
    const getId = () => getStringOrDefault(safeEntry.id, "call_" + index, false);
    const getName = () => getStringOrDefault(fn.name, "");
    return new ToolCall(getId(), getName(), getAsString(fn.arguments));
  };

  return getArrayOrDefault(safeMessage.tool_calls, []).map(getCall);
}

/**
 * Extract the response text and reasoning from a raw chat completions response body.
 *
 * Reasoning comes from message.reasoning, message.reasoning_content, message.reasoning_details
 * and any think blocks in the content, which are removed from the returned content. Content may
 * be null only if the model requested tools, in which case it is returned as an empty string.
 *
 * @param {string} body Raw JSON response body.
 * @return {ParsedResponse} Content, reasoning and tool calls.
 */
function parseResponse(body) {
  const getHasChoice = (choices) => {
    if (Array.isArray(choices)) {
      return choices[0] !== undefined && choices[0] !== null;
    } else {
      return false;
    }
  };

  const reportMissingMessage = () => {
    throw new Error("Malformed response from model: missing choices[0].message.content.");
  };

  const parsed = tryParseJson(body).getValue();
  if (parsed === null) {
    throw new Error("Malformed response from model: body is not valid JSON.");
  }

  const choices = parsed.choices;
  if (!getHasChoice(choices)) {
    reportMissingMessage();
  }

  const message = choices[0].message;
  const toolCalls = parseToolCalls(message);
  const rawContent = message ? message.content : null;
  const hasContent = typeof rawContent === "string";
  if (!hasContent && toolCalls.length === 0) {
    reportMissingMessage();
  }

  const text = getStringOrDefault(rawContent, "");
  const extracted = extractThinkBlocks(text);
  const structured = getStructuredReasoning(message);
  const parts = (structured === null ? [] : [structured]).concat(extracted.thoughts);
  const reasoning = parts.length === 0 ? null : parts.join("\n\n");

  return new ParsedResponse(extracted.content, reasoning, toolCalls);
}

/**
 * Decide if an error is worth one automatic retry.
 *
 * Timeouts, network failures (TypeError from fetch), HTTP 5xx and HTTP 429 are transient.
 *
 * @param {Error} error The failure.
 * @return {boolean} True if transient.
 */
function isTransientError(error) {
  if (!error || (error.name === "AbortError" && !error.timedOut)) {
    return false;
  }
  if (error.timedOut === true || error instanceof TypeError) {
    return true;
  }
  const status = error.status;
  return typeof status === "number" && (status >= 500 || status === 429);
}

/**
 * Timer hooks used for response and tool timeouts.
 *
 * @typedef {{set: function(Function, number): *, clear: function(*): void}} TimerHooks
 */

/**
 * Wrapper around the global timer functions, replaceable in tests.
 */
const DEFAULT_TIMER = Object.freeze({
  set: (callback, millis) => setTimeout(callback, millis),
  clear: (id) => clearTimeout(id),
});

/**
 * Make the error used when a request is cancelled.
 *
 * @return {Error} Error whose name is AbortError.
 */
function makeAbortError() {
  const error = new Error("Request was cancelled.");
  error.name = "AbortError";
  return error;
}

/**
 * Make the error used when a request times out.
 *
 * @param {number} seconds The timeout that elapsed.
 * @return {Error} Error with timedOut set.
 */
function makeTimeoutError(seconds) {
  const error = new Error(`Request timed out after ${seconds} seconds`);
  error.timedOut = true;
  return error;
}

/**
 * Race a promise against an abort signal so that strategies ignoring the signal still abort.
 *
 * @param {Promise<*>} promise The promise to wait for.
 * @param {AbortSignal} signal Signal whose abort rejects the result with an AbortError.
 * @return {Promise<*>} Settles with promise or rejects when the signal aborts.
 */
function raceAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(makeAbortError());
    if (signal.aborted) {
      onAbort();
    }
    signal.addEventListener("abort", onAbort, {once: true});
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Call a user callback, logging rather than propagating any exception.
 *
 * If the callback returns a thenable, a rejection is logged the same way so an async callback
 * never causes an unhandled rejection.
 *
 * @example
 * fireCallback((turn) => console.log(turn), turn);
 *
 * @param {Function} callback The callback.
 * @param {...*} args Arguments for the callback.
 */
function fireCallback(callback, ...args) {
  const report = (error) => console.error("Gai callback threw an exception", error);

  try {
    const outcome = callback(...args);
    if (isThenable(outcome)) {
      outcome.then(undefined, report);
    }
  } catch (error) {
    report(error);
  }
}

export {
  DEFAULT_TIMER,
  GAI_VERSION,
  fireCallback,
  ParsedResponse,
  ToolCall,
  isClientHeaderHost,
  buildRequestBody,
  buildRequestMessage,
  buildRequestHeaders,
  parseResponse,
  isTransientError,
  makeAbortError,
  makeTimeoutError,
  raceAbort,
};
