/**
 * Low level model access which does not interpret tool calls.
 *
 * @license BSD, see LICENSE.md.
 */

import {Prompt, PromptState, chatIdCounter} from "./prompt.js";
import {FetchTransportStrategy} from "./transport.js";
import {DEFAULT_REASONING_TYPE, findReasoningStrategy} from "./reasoning.js";
import {
  buildRequestBody,
  buildRequestHeaders,
  isTransientError,
  makeAbortError,
  makeTimeoutError,
  parseResponse,
  raceAbort,
} from "./request.js";
import {
  requireBoolean,
  requireFiniteInRange,
  requireFunction,
  requireInteger,
  requireNonEmptyString,
  requirePositiveInteger,
  requireString,
  requireStringArray,
  requireStrategy,
} from "./validation.js";

/** Endpoint used if none is given. */
const DEFAULT_ENDPOINT = "https://openrouter.ai/api/v1";
/** Model name used if none is given. */
const DEFAULT_MODEL_NAME = "deepseek/deepseek-v4.1-flash-1017";
/** Path appended to the endpoint to reach chat completions. */
const COMPLETIONS_SUFFIX = "/chat/completions";
/** Default response timeout in seconds. */
const DEFAULT_TIMEOUT_SECONDS = 300;
/** Largest random session id (2^31 - 1). */
const MAX_SESSION_ID = 2147483647;

/** Names of the callbacks, used to build settings keys like onThinkingStart. */
const CALLBACK_NAMES = Object.freeze([
  "onThinkingStart",
  "onThinkingEnd",
  "onReasoning",
  "onResponse",
  "onError",
  "onRetry",
]);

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
 * Draw a random session id.
 *
 * @return {number} Integer from 1 to 2^31 - 1.
 */
function makeRandomSessionId() {
  const getRandom = () => {
    if (globalThis.crypto && globalThis.crypto.getRandomValues) {
      return globalThis.crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296;
    }
    return Math.random();
  };
  return Math.floor(getRandom() * MAX_SESSION_ID) + 1;
}

/**
 * Wrapper around the global timer functions, replaceable in tests.
 */
const DEFAULT_TIMER = Object.freeze({
  set: (callback, millis) => setTimeout(callback, millis),
  clear: (id) => clearTimeout(id),
});

/**
 * Immutable model which sends messages to an OpenAI API compatible endpoint.
 */
class Model {
  /**
   * Create a new model. Prefer ModelBuilder.
   *
   * @param {Object} settings Plain settings object, which is copied and frozen.
   */
  constructor(settings) {
    const self = this;
    self._settings = Object.freeze({...settings});
    Object.freeze(self);
  }

  /**
   * Get the endpoint.
   *
   * @return {string} Base endpoint URL.
   */
  getEndpoint() {
    const self = this;
    return self._settings.endpoint;
  }

  /**
   * Get the apiKey.
   *
   * @return {string} API key, possibly empty.
   */
  getApiKey() {
    const self = this;
    return self._settings.apiKey;
  }

  /**
   * Get the modelName.
   *
   * @return {string} Name of the model requested.
   */
  getModelName() {
    const self = this;
    return self._settings.modelName;
  }

  /**
   * Get the transportStrategy.
   *
   * @return {TransportStrategy} Strategy used to send requests.
   */
  getTransportStrategy() {
    const self = this;
    return self._settings.transportStrategy;
  }

  /**
   * Get the temperature.
   *
   * @return {number} Sampling temperature.
   */
  getTemperature() {
    const self = this;
    return self._settings.temperature;
  }

  /**
   * Get the topP.
   *
   * @return {number} Nucleus sampling probability.
   */
  getTopP() {
    const self = this;
    return self._settings.topP;
  }

  /**
   * Get the seed.
   *
   * @return {number|null} Seed or null if unset.
   */
  getSeed() {
    const self = this;
    return self._settings.seed;
  }

  /**
   * Get the maxTokens.
   *
   * @return {number|null} Maximum tokens or null if unlimited.
   */
  getMaxTokens() {
    const self = this;
    return self._settings.maxTokens;
  }

  /**
   * Get the reasoning.
   *
   * @return {boolean} Whether reasoning is requested.
   */
  getReasoning() {
    const self = this;
    return self._settings.reasoning;
  }

  /**
   * Get the promptCache.
   *
   * @return {boolean} Whether prompt caching is requested.
   */
  getPromptCache() {
    const self = this;
    return self._settings.promptCache;
  }

  /**
   * Get the responseTimeout.
   *
   * @return {number|null} Timeout in seconds or null if cleared.
   */
  getResponseTimeout() {
    const self = this;
    return self._settings.responseTimeout;
  }

  /**
   * Get the clientHeaderHosts.
   *
   * @return {Array<string>} Frozen array of host suffixes.
   */
  getClientHeaderHosts() {
    const self = this;
    return self._settings.clientHeaderHosts;
  }

  /**
   * Get the reasoningType.
   *
   * @return {string} Canonical reasoning strategy name.
   */
  getReasoningType() {
    const self = this;
    return self._settings.reasoningType;
  }

  /**
   * Get the sessionId.
   *
   * @return {number} Session identifier.
   */
  getSessionId() {
    const self = this;
    return self._settings.sessionId;
  }

  /**
   * Get the callback for onThinkingStart.
   *
   * @return {function(Prompt): void} Callback, a no-op by default.
   */
  getOnThinkingStart() {
    const self = this;
    return self._settings.onThinkingStart;
  }

  /**
   * Get the callback for onThinkingEnd.
   *
   * @return {function(Prompt): void} Callback, a no-op by default.
   */
  getOnThinkingEnd() {
    const self = this;
    return self._settings.onThinkingEnd;
  }

  /**
   * Get the callback for onReasoning.
   *
   * @return {function(Prompt): void} Callback, a no-op by default.
   */
  getOnReasoning() {
    const self = this;
    return self._settings.onReasoning;
  }

  /**
   * Get the callback for onResponse.
   *
   * @return {function(Prompt): void} Callback, a no-op by default.
   */
  getOnResponse() {
    const self = this;
    return self._settings.onResponse;
  }

  /**
   * Get the callback for onError.
   *
   * @return {function(Prompt): void} Callback, a no-op by default.
   */
  getOnError() {
    const self = this;
    return self._settings.onError;
  }

  /**
   * Get the callback for onRetry.
   *
   * @return {function(Prompt): void} Callback, a no-op by default.
   */
  getOnRetry() {
    const self = this;
    return self._settings.onRetry;
  }

  /**
   * Send a message to the model. The request starts on the next microtask.
   *
   * @example
   * const prompt = model.sendMessage("What is 5 + 5?");
   * const text = await prompt.getCompleteResponse();
   *
   * @param {string} message Non-empty user message.
   * @return {Prompt} Prompt whose getCompleteResponse resolves to the model's reply.
   */
  sendMessage(message) {
    const self = this;
    requireNonEmptyString(message, "Message");

    const state = new PromptState();
    const prompt = new Prompt(chatIdCounter.getNextChatId(), message, state);

    Promise.resolve()
      .then(() => self._run(state, prompt, message))
      .catch((error) => console.error("Gai internal error", error));

    return prompt;
  }

  /**
   * Run a prompt: attempt, retry once if transient, fire callbacks and settle.
   *
   * @private
   * @param {PromptState} state State to update and settle.
   * @param {Prompt} prompt Prompt passed to callbacks.
   * @param {string} message The user message.
   */
  async _run(state, prompt, message) {
    const self = this;
    const settings = self._settings;
    const url = getCompletionsUrl(settings.endpoint);
    const body = buildRequestBody(settings, message);
    const headers = buildRequestHeaders(settings, url);

    const attempt = async () => {
      try {
        return {result: await self._attempt(state, url, body, headers), error: null};
      } catch (error) {
        return {result: null, error: error};
      }
    };

    self._fire(settings.onThinkingStart, prompt);
    let outcome = await attempt();

    const shouldRetry = outcome.error !== null && !state.isCancelled() &&
      isTransientError(outcome.error);
    if (shouldRetry) {
      state.setError(outcome.error);
      state.incrementRetryCount();
      self._fire(settings.onRetry, prompt);
      outcome = await attempt();
    }

    self._fire(settings.onThinkingEnd, prompt);

    if (state.isCancelled()) {
      state.reject(makeAbortError());
      return;
    }

    if (outcome.error !== null) {
      state.setError(outcome.error);
      state.reject(outcome.error);
      self._fire(settings.onError, prompt);
      return;
    }

    state.setError(null);
    state.setReasoning(outcome.result.reasoning);
    if (outcome.result.reasoning !== null) {
      self._fire(settings.onReasoning, prompt);
    }
    state.resolve(outcome.result.content);
    self._fire(settings.onResponse, prompt);
  }

  /**
   * Make one request with its own abort controller and timeout.
   *
   * @private
   * @param {PromptState} state State whose cancel aborts this attempt.
   * @param {string} url Request URL.
   * @param {string} body JSON request body.
   * @param {Object<string, string>} headers Request headers.
   * @return {Promise<{content: string, reasoning: (string|null)}>} Parsed response.
   */
  async _attempt(state, url, body, headers) {
    const self = this;
    const settings = self._settings;
    const timer = settings.timer;

    const controller = new AbortController();
    state.setController(controller);
    if (state.isCancelled()) {
      throw makeAbortError();
    }

    let timedOut = false;
    let timerId = null;
    if (settings.responseTimeout !== null) {
      timerId = timer.set(() => {
        timedOut = true;
        controller.abort();
      }, settings.responseTimeout * 1000);
    }

    try {
      const sent = settings.transportStrategy.send(url, body, "POST", headers, controller.signal);
      const raw = await raceAbort(Promise.resolve(sent), controller.signal);
      return parseResponse(raw);
    } catch (error) {
      if (state.isCancelled()) {
        throw makeAbortError();
      }
      if (timedOut) {
        throw makeTimeoutError(settings.responseTimeout);
      }
      throw error;
    } finally {
      if (timerId !== null) {
        timer.clear(timerId);
      }
    }
  }

  /**
   * Call a user callback, logging rather than propagating any exception.
   *
   * @private
   * @param {function(Prompt): void} callback The callback.
   * @param {Prompt} prompt Argument for the callback.
   */
  _fire(callback, prompt) {
    try {
      callback(prompt);
    } catch (error) {
      console.error("Gai callback threw an exception", error);
    }
  }
}

/**
 * Builder for Model objects. Built models are not affected by later builder changes.
 *
 * @example
 * const builder = new ModelBuilder();
 * builder.setApiKey("sk-or-...");
 * builder.setReasoningType("vLLM");
 * const model = builder.build();
 */
class ModelBuilder {
  /**
   * Create a builder with OpenRouter and DeepSeek defaults.
   */
  constructor() {
    const self = this;
    self._settings = {
      endpoint: DEFAULT_ENDPOINT,
      apiKey: "",
      modelName: DEFAULT_MODEL_NAME,
      transportStrategy: new FetchTransportStrategy(),
      temperature: 0,
      topP: 1,
      seed: null,
      maxTokens: 16000,
      reasoning: true,
      promptCache: false,
      responseTimeout: DEFAULT_TIMEOUT_SECONDS,
      clientHeaderHosts: Object.freeze([]),
      reasoningType: DEFAULT_REASONING_TYPE,
      sessionId: makeRandomSessionId(),
      timer: DEFAULT_TIMER,
    };
    CALLBACK_NAMES.forEach((name) => {
      self._settings[name] = () => {};
    });
  }

  /**
   * Set the endpoint.
   *
   * @param {string} endpoint Non-empty base endpoint URL.
   */
  setEndpoint(endpoint) {
    const self = this;
    requireNonEmptyString(endpoint, "Endpoint");
    self._settings.endpoint = endpoint;
  }

  /**
   * Set the API key.
   *
   * @param {string} apiKey API key which may be blank.
   */
  setApiKey(apiKey) {
    const self = this;
    requireString(apiKey, "API key");
    self._settings.apiKey = apiKey;
  }

  /**
   * Set the model name.
   *
   * @param {string} modelName Non-empty model name.
   */
  setModelName(modelName) {
    const self = this;
    requireNonEmptyString(modelName, "Model name");
    self._settings.modelName = modelName;
  }

  /**
   * Set the transport strategy, for example to mock the network in tests.
   *
   * @param {TransportStrategy} strategy Object with a send method.
   */
  setTransportStrategy(strategy) {
    const self = this;
    requireStrategy(strategy);
    self._settings.transportStrategy = strategy;
  }

  /**
   * Set the sampling temperature (default 0).
   *
   * @param {number} temperature Finite number from 0 to 2.
   */
  setTemperature(temperature) {
    const self = this;
    requireFiniteInRange(temperature, "Temperature", 0, 2);
    self._settings.temperature = temperature;
  }

  /**
   * Set nucleus sampling probability (default 1).
   *
   * @param {number} p Finite number greater than 0 and at most 1.
   */
  setTopP(p) {
    const self = this;
    requireFiniteInRange(p, "Top P", 0, 1, true);
    self._settings.topP = p;
  }

  /**
   * Set the seed (default none).
   *
   * @param {number} seed Integer.
   */
  setSeed(seed) {
    const self = this;
    requireInteger(seed, "Seed");
    self._settings.seed = seed;
  }

  /**
   * Remove the seed so none is sent.
   */
  clearSeed() {
    const self = this;
    self._settings.seed = null;
  }

  /**
   * Set the maximum tokens (default 16000), which covers reasoning plus answer.
   *
   * @param {number} maxTokens Positive integer.
   */
  setMaxTokens(maxTokens) {
    const self = this;
    requirePositiveInteger(maxTokens, "Max tokens");
    self._settings.maxTokens = maxTokens;
  }

  /**
   * Remove the maximum tokens so none is sent.
   */
  clearMaxTokens() {
    const self = this;
    self._settings.maxTokens = null;
  }

  /**
   * Set whether reasoning is requested (default true).
   *
   * @param {boolean} reasoningFlag True to request reasoning.
   */
  setReasoning(reasoningFlag) {
    const self = this;
    requireBoolean(reasoningFlag, "Reasoning flag");
    self._settings.reasoning = reasoningFlag;
  }

  /**
   * Set whether prompt caching is requested (default false).
   *
   * @param {boolean} promptCacheFlag True to mark the user message with cache_control.
   */
  setPromptCache(promptCacheFlag) {
    const self = this;
    requireBoolean(promptCacheFlag, "Prompt cache flag");
    self._settings.promptCache = promptCacheFlag;
  }

  /**
   * Set the response timeout per attempt (default 300).
   *
   * @param {number} timeoutSeconds Positive integer number of seconds.
   */
  setResponseTimeout(timeoutSeconds) {
    const self = this;
    requirePositiveInteger(timeoutSeconds, "Response timeout");
    self._settings.responseTimeout = timeoutSeconds;
  }

  /**
   * Remove the response timeout so requests wait indefinitely.
   */
  clearResponseTimeout() {
    const self = this;
    self._settings.responseTimeout = null;
  }

  /**
   * Set hosts which receive the X-Client attribution header (default none).
   *
   * @example
   * builder.setClientHeaderHosts(["nrp-nautilus.io"]);
   *
   * @param {Array<string>} hosts Host suffixes, which are copied.
   */
  setClientHeaderHosts(hosts) {
    const self = this;
    requireStringArray(hosts, "Client header hosts");
    self._settings.clientHeaderHosts = Object.freeze([...hosts]);
  }

  /**
   * Set how the reasoning flag is expressed in requests (default "OpenRouter").
   *
   * @param {string} strategyName "OpenRouter" or "vLLM" in any case.
   */
  setReasoningType(strategyName) {
    const self = this;
    requireString(strategyName, "Reasoning type");
    const strategy = findReasoningStrategy(strategyName);
    if (strategy === null) {
      throw new Error("Reasoning type must be one of: OpenRouter, vLLM.");
    }
    self._settings.reasoningType = strategy.getName();
  }

  /**
   * Set the session id sent with each request (default random).
   *
   * @param {number} sessionId Positive integer.
   */
  setSessionId(sessionId) {
    const self = this;
    requirePositiveInteger(sessionId, "Session ID");
    self._settings.sessionId = sessionId;
  }

  /**
   * Replace the session id with a new random one.
   */
  useRandomSessionId() {
    const self = this;
    self._settings.sessionId = makeRandomSessionId();
  }

  /**
   * Set the callback called when the first attempt begins.
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnThinkingStart(callback) {
    const self = this;
    self._setCallback("onThinkingStart", callback);
  }

  /**
   * Set the callback called when the final attempt finishes, whatever the outcome.
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnThinkingEnd(callback) {
    const self = this;
    self._setCallback("onThinkingEnd", callback);
  }

  /**
   * Set the callback called when reasoning text was returned, after thinking ends.
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnReasoning(callback) {
    const self = this;
    self._setCallback("onReasoning", callback);
  }

  /**
   * Set the callback called when the response succeeded, after the response promise resolves.
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnResponse(callback) {
    const self = this;
    self._setCallback("onResponse", callback);
  }

  /**
   * Set the callback called when the request fails (not on cancel).
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnError(callback) {
    const self = this;
    self._setCallback("onError", callback);
  }

  /**
   * Set the callback called when a transient failure is about to be retried once.
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnRetry(callback) {
    const self = this;
    self._setCallback("onRetry", callback);
  }

  /**
   * Replace the timer used for response timeouts. Intended for tests.
   *
   * @private
   * @param {{set: function(Function, number): *, clear: function(*): void}} timer Timer hooks.
   */
  _setTimer(timer) {
    const self = this;
    self._settings.timer = timer;
  }

  /**
   * Validate and store a callback.
   *
   * @private
   * @param {string} key Settings key like onResponse.
   * @param {function(Prompt): void} callback Function to store.
   */
  _setCallback(key, callback) {
    const self = this;
    requireFunction(callback, key);
    self._settings[key] = callback;
  }

  /**
   * Build an immutable model from the current values.
   *
   * @return {Model} New model.
   */
  build() {
    const self = this;
    return new Model(self._settings);
  }
}

export {Model, ModelBuilder, DEFAULT_ENDPOINT, DEFAULT_MODEL_NAME};
