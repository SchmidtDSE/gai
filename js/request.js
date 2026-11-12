/**
 * Pure functions which build requests for and parse responses from chat completions endpoints.
 *
 * @license BSD, see LICENSE.md.
 */

import {findReasoningStrategy} from "./reasoning.js";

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
 * Build the JSON request body for a message.
 *
 * @param {Model} model Model whose values are read through its getters.
 * @param {string} message The user message.
 * @return {string} JSON string to send.
 */
function buildRequestBody(model, message) {
  const getContent = () => {
    if (!model.getPromptCache()) {
      return message;
    }
    return [{type: "text", text: message, cache_control: {type: "ephemeral"}}];
  };

  let body = {
    model: model.getModelName(),
    messages: [{role: "user", content: getContent()}],
    temperature: model.getTemperature(),
    top_p: model.getTopP(),
    session_id: String(model.getSessionId()),
    user: String(model.getSessionId()),
  };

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
 * Immutable content and reasoning extracted from a model response.
 *
 * @example
 * const parsed = parseResponse(body);
 * parsed.getContent();
 * parsed.getReasoning();
 */
class ParsedResponse {
  /**
   * Create a parsed response.
   *
   * @param {string} content Response text without think blocks.
   * @param {string|null} reasoning Reasoning text or null if there was none.
   */
  constructor(content, reasoning) {
    const self = this;
    /** @private {string} Response text without think blocks. */
    self._content = content;
    /** @private {string|null} Reasoning text or null if there was none. */
    self._reasoning = reasoning;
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
  const isText = (x) => typeof x === "string" && x.trim() !== "";

  if (isText(message.reasoning)) {
    return message.reasoning;
  }
  if (isText(message.reasoning_content)) {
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
 * Extract the response text and reasoning from a raw chat completions response body.
 *
 * Reasoning comes from message.reasoning, message.reasoning_content, message.reasoning_details
 * and any think blocks in the content, which are removed from the returned content. Tool calls
 * are ignored.
 *
 * @param {string} body Raw JSON response body.
 * @return {ParsedResponse} Content and reasoning.
 */
function parseResponse(body) {
  const tryParse = () => {
    try {
      return JSON.parse(body);
    } catch (e) {
      return null;
    }
  };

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

  const parsed = tryParse();
  if (parsed === null) {
    throw new Error("Malformed response from model: body is not valid JSON.");
  }

  const choices = parsed.choices;
  if (!getHasChoice(choices)) {
    reportMissingMessage();
  }

  const message = choices[0].message;
  const rawContent = message ? message.content : null;
  if (typeof rawContent !== "string") {
    reportMissingMessage();
  }

  const extracted = extractThinkBlocks(rawContent);
  const structured = getStructuredReasoning(message);
  const parts = (structured === null ? [] : [structured]).concat(extracted.thoughts);
  const reasoning = parts.length === 0 ? null : parts.join("\n\n");

  return new ParsedResponse(extracted.content, reasoning);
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

export {
  GAI_VERSION,
  ParsedResponse,
  isClientHeaderHost,
  buildRequestBody,
  buildRequestHeaders,
  parseResponse,
  isTransientError,
  makeAbortError,
  makeTimeoutError,
  raceAbort,
};
