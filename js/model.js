/**
 * Low level model access which does not interpret tool calls.
 *
 * @license BSD, see LICENSE.md.
 */

import {Prompt, chatIdCounter} from "./prompt.js";
import {FetchTransportStrategy} from "./transport.js";

/** Endpoint used if none is given. */
const DEFAULT_ENDPOINT = "https://openrouter.ai/api/v1";
/** Model name used if none is given. */
const DEFAULT_MODEL_NAME = "deepseek/deepseek-v4.1-flash-1017";
/** Path appended to the endpoint to reach chat completions. */
const COMPLETIONS_SUFFIX = "/chat/completions";

/**
 * Check that a value is a non-empty string.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
 */
function requireNonEmptyString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} must be a non-empty string.`);
  }
}

/**
 * Check that a value is a transport strategy.
 *
 * @param {*} strategy The value to check.
 */
function requireStrategy(strategy) {
  if (strategy === null || typeof strategy !== "object" || typeof strategy.send !== "function") {
    throw new Error("Transport strategy must be an object with a send function.");
  }
}

/**
 * Build the chat completions URL for an endpoint.
 *
 * @example
 * // Returns "https://openrouter.ai/api/v1/chat/completions"
 * getCompletionsUrl("https://openrouter.ai/api/v1");
 *
 * @example
 * // Trailing slashes and an already complete URL are both accepted. Returns the same URL.
 * getCompletionsUrl("https://openrouter.ai/api/v1/");
 * getCompletionsUrl("https://openrouter.ai/api/v1/chat/completions");
 *
 * @param {string} endpoint Base endpoint like https://openrouter.ai/api/v1.
 * @return {string} Full chat completions URL.
 */
function getCompletionsUrl(endpoint) {
  const trimmed = endpoint.replace(/\/+$/, "");
  return trimmed.endsWith(COMPLETIONS_SUFFIX) ? trimmed : trimmed + COMPLETIONS_SUFFIX;
}

/**
 * Extract the response text from a raw chat completions response body.
 *
 * @param {string} body Raw JSON response body.
 * @return {string} The content of the first choice.
 */
function parseResponse(body) {
  const tryParse = (body) => {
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

  const parsed = tryParse(body);
  if (parsed === null) {
    throw new Error("Malformed response from model: body is not valid JSON.");
  }

  const choices = parsed.choices;
  if (!getHasChoice(choices)) {
    reportMissingMessage();
  }

  const message = choices[0].message;
  const content = message ? message.content : null;
  if (typeof content !== "string") {
    reportMissingMessage();
  }

  return content;
}

/**
 * Immutable model which sends messages to an OpenAI API compatible endpoint.
 */
class Model {
  /**
   * Create a new model. Prefer ModelBuilder.
   *
   * @param {string} endpoint Base endpoint URL.
   * @param {string} apiKey API key, possibly empty.
   * @param {string} modelName Name of the model to request.
   * @param {TransportStrategy} transportStrategy Strategy used to send requests.
   */
  constructor(endpoint, apiKey, modelName, transportStrategy) {
    const self = this;
    self._endpoint = endpoint;
    self._apiKey = apiKey;
    self._modelName = modelName;
    self._transportStrategy = transportStrategy;
    Object.freeze(self);
  }

  /**
   * Get the endpoint.
   *
   * @return {string} Base endpoint URL.
   */
  getEndpoint() {
    const self = this;
    return self._endpoint;
  }

  /**
   * Get the API key.
   *
   * @return {string} API key, possibly empty.
   */
  getApiKey() {
    const self = this;
    return self._apiKey;
  }

  /**
   * Get the model name.
   *
   * @return {string} Name of the model requested.
   */
  getModelName() {
    const self = this;
    return self._modelName;
  }

  /**
   * Get the transport strategy.
   *
   * @return {TransportStrategy} Strategy used to send requests.
   */
  getTransportStrategy() {
    const self = this;
    return self._transportStrategy;
  }

  /**
   * Send a message to the model. The request starts immediately.
   *
   * @param {string} message Non-empty user message.
   * @return {Prompt} Prompt whose getCompleteResponse resolves to the model's reply.
   */
  sendMessage(message) {
    const self = this;
    requireNonEmptyString(message, "Message");

    const url = getCompletionsUrl(self._endpoint);
    const body = JSON.stringify({
      model: self._modelName,
      messages: [{role: "user", content: message}],
    });
    const headers = {"Content-Type": "application/json"};
    if (self._apiKey.trim() !== "") {
      headers["Authorization"] = "Bearer " + self._apiKey;
    }

    const responsePromise = Promise.resolve()
      .then(() => self._transportStrategy.send(url, body, "POST", headers))
      .then(parseResponse);

    return new Prompt(chatIdCounter.getNextChatId(), message, responsePromise);
  }
}

/**
 * Builder for Model objects. Built models are not affected by later builder changes.
 */
class ModelBuilder {
  /**
   * Create a builder with OpenRouter and DeepSeek defaults.
   */
  constructor() {
    const self = this;
    self._endpoint = DEFAULT_ENDPOINT;
    self._apiKey = "";
    self._modelName = DEFAULT_MODEL_NAME;
    self._transportStrategy = new FetchTransportStrategy();
  }

  /**
   * Set the endpoint.
   *
   * @param {string} endpoint Non-empty base endpoint URL.
   */
  setEndpoint(endpoint) {
    const self = this;
    requireNonEmptyString(endpoint, "Endpoint");
    self._endpoint = endpoint;
  }

  /**
   * Set the API key.
   *
   * @param {string} apiKey API key which may be blank.
   */
  setApiKey(apiKey) {
    const self = this;
    if (typeof apiKey !== "string") {
      throw new Error("API key must be a string.");
    }
    self._apiKey = apiKey;
  }

  /**
   * Set the model name.
   *
   * @param {string} modelName Non-empty model name.
   */
  setModelName(modelName) {
    const self = this;
    requireNonEmptyString(modelName, "Model name");
    self._modelName = modelName;
  }

  /**
   * Set the transport strategy, for example to mock the network in tests.
   *
   * @param {TransportStrategy} strategy Object with a send method.
   */
  setTransportStrategy(strategy) {
    const self = this;
    requireStrategy(strategy);
    self._transportStrategy = strategy;
  }

  /**
   * Build an immutable model from the current values.
   *
   * @return {Model} New model.
   */
  build() {
    const self = this;
    return new Model(self._endpoint, self._apiKey, self._modelName, self._transportStrategy);
  }
}

export {Model, ModelBuilder, DEFAULT_ENDPOINT, DEFAULT_MODEL_NAME};
