/**
 * Low level model access which does not run tool calls.
 *
 * @license BSD, see LICENSE.md.
 */

import {Prompt, PromptState, chatIdCounter} from "./prompt.js";
import {FetchTransportStrategy} from "./transport.js";
import {
  DEFAULT_REASONING_TYPE,
  findReasoningStrategy,
  REASONING_EFFORTS,
  REASONING_OMITTED,
  ReasoningIncludedSetting,
} from "./reasoning.js";
import {
  buildRequestBody,
  buildRequestHeaders,
  fireCallback,
  isTransientError,
  makeTimeoutError,
  parseResponse,
} from "./request.js";
import {historyManager} from "./history.js";
import {Optional, makeEmpty, makeOptionalOf} from "./support.js";
import {
  DEFAULT_TIMER,
  TOOL_CHOICES,
  getStringOrDefault,
  makeAbortError,
  raceAbort,
  requireArray,
  requireBoolean,
  requireFiniteInRange,
  requireFunction,
  requireInteger,
  requireNonEmptyString,
  requireOneOf,
  requirePositiveInteger,
  requireString,
  requireStringArray,
  requireStrategy,
} from "./validation.js";

/**
 * Endpoint used if none is given.
 *
 * @private
 */
const DEFAULT_ENDPOINT = "https://openrouter.ai/api/v1";
/**
 * Model name used if none is given.
 *
 * @private
 */
const DEFAULT_MODEL_NAME = "thinkingmachines/inkling-2-small";
/**
 * Path appended to the endpoint to reach chat completions.
 *
 * @private
 */
const COMPLETIONS_SUFFIX = "/chat/completions";
/**
 * Default response timeout in seconds.
 *
 * @private
 */
const DEFAULT_TIMEOUT_SECONDS = 300;
/**
 * Largest random session id (2^31 - 1).
 *
 * @private
 */
const MAX_SESSION_ID = 2147483647;
/**
 * Number of distinct Uint32 values (2^32), used to scale a random Uint32 into [0, 1).
 *
 * @private
 */
const UINT32_RANGE = 4294967296;

/**
 * Message for a tool choice sent with no tools to choose from.
 *
 * @private
 */
const TOOL_CHOICE_WITHOUT_TOOLS_ERROR = "Tool choice must be empty when there are no tools.";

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
  *
  * @private
 */
function getCompletionsUrl(endpoint) {
  const trimmed = endpoint.replace(/\/+$/, "");
  return trimmed.endsWith(COMPLETIONS_SUFFIX) ? trimmed : trimmed + COMPLETIONS_SUFFIX;
}

/**
 * Draw a random session id.
 *
 * Uses crypto.getRandomValues if available, dividing the random Uint32 by UINT32_RANGE (2^32, the
 * number of distinct Uint32 values) to scale it into [0, 1), and Math.random otherwise.
 *
 * @return {number} Integer from 1 to 2^31 - 1.
  *
  * @private
 */
function makeRandomSessionId() {
  const getRandom = () => {
    if (globalThis.crypto && globalThis.crypto.getRandomValues) {
      return globalThis.crypto.getRandomValues(new Uint32Array(1))[0] / UINT32_RANGE;
    } else {
      return Math.random();
    }
  };
  return Math.floor(getRandom() * MAX_SESSION_ID) + 1;
}

/**
 * Immutable model which sends messages to an OpenAI API compatible endpoint.
 */
class Model {
  /**
   * Create a new model, saving a copy of every value read from the builder. Prefer calling
   * ModelBuilder.build.
   *
   * @param {ModelBuilder} builder Builder whose current values are read through its getters.
   */
  constructor(builder) {
    const self = this;
    /**
     * Base endpoint URL.
     *
     * @private
     * @type {string}
     */
    self._endpoint = builder.getEndpoint();
    /**
     * API key, possibly empty.
     *
     * @private
     * @type {string}
     */
    self._apiKey = builder.getApiKey();
    /**
     * Name of the model requested.
     *
     * @private
     * @type {string}
     */
    self._modelName = builder.getModelName();
    /**
     * Strategy used to send requests.
     *
     * @private
     * @type {TransportStrategy}
     */
    self._transportStrategy = builder.getTransportStrategy();
    /**
     * Sampling temperature, or null when unset.
     *
     * @private
     * @type {Optional<number>}
     */
    self._temperature = builder.getTemperature();
    /**
     * Nucleus sampling probability, or null when unset.
     *
     * @private
     * @type {Optional<number>}
     */
    self._topP = builder.getTopP();
    /**
     * Seed or null if unset.
     *
     * @private
     * @type {Optional<number>}
     */
    self._seed = builder.getSeed();
    /**
     * Maximum tokens or null if unlimited.
     *
     * @private
     * @type {Optional<number>}
     */
    self._maxTokens = builder.getMaxTokens();
    /**
     * How (or whether) the request asks the model to reason.
     *
     * @private
     * @type {ReasoningSettings}
     */
    self._reasoningSettings = builder.getReasoningSettings();
    /**
     * Whether prompt caching is requested.
     *
     * @private
     * @type {boolean}
     */
    self._promptCache = builder.getPromptCache();
    /**
     * Optional system prompt prepended to every request.
     *
     * @private
     * @type {Optional<string>}
     */
    self._systemPrompt = builder.getSystemPrompt();
    /**
     * Timeout in seconds or null if cleared.
     *
     * @private
     * @type {Optional<number>}
     */
    self._responseTimeout = builder.getResponseTimeout();
    /**
     * Frozen array of host suffixes.
     *
     * @private
     * @type {Array<string>}
     */
    self._clientHeaderHosts = builder.getClientHeaderHosts();
    /**
     * Canonical reasoning strategy name.
     *
     * @private
     * @type {string}
     */
    self._reasoningType = builder.getReasoningType();
    /**
     * Session identifier.
     *
     * @private
     * @type {number}
     */
    self._sessionId = builder.getSessionId();
    /**
     * Timer hooks used for response timeouts.
     *
     * @private
     * @type {TimerHooks}
     */
    self._timer = builder.getTimer();
    /**
     * Whether the model keeps a conversation history across sends.
     *
     * @private
     * @type {boolean}
     */
    self._historyEnabled = builder.getHistoryEnabled();
    /**
     * Whether reasoning text is stored on assistant messages in the history.
     *
     * @private
     * @type {boolean}
     */
    self._historyIncludeReasoning = builder.getHistoryIncludeReasoning();
    /**
     * Whether failed turns are recorded in the history.
     *
     * @private
     * @type {boolean}
     */
    self._historyIncludeFailedTurns = builder.getHistoryIncludeFailedTurns();
    /**
     * Maximum number of messages kept in the history, or null for no limit.
     *
     * @private
     * @type {Optional<number>}
     */
    self._maxHistoryMessages = builder.getMaxHistoryMessages();
    /**
     * Stored conversation, oldest first.
     *
     * @private
     * @type {Array<Object>}
     */
    self._history = historyManager.trimHistory(
      builder.getHistory(),
      self._maxHistoryMessages,
    );
    /**
     * Callback for onThinkingStart, a no-op by default.
     *
     * @private
     * @type {function(Prompt): void}
     */
    self._onThinkingStart = builder.getOnThinkingStart();
    /**
     * Callback for onThinkingEnd, a no-op by default.
     *
     * @private
     * @type {function(Prompt): void}
     */
    self._onThinkingEnd = builder.getOnThinkingEnd();
    /**
     * Callback for onReasoning, a no-op by default.
     *
     * @private
     * @type {function(Prompt): void}
     */
    self._onReasoning = builder.getOnReasoning();
    /**
     * Callback for onResponse, a no-op by default.
     *
     * @private
     * @type {function(Prompt): void}
     */
    self._onResponse = builder.getOnResponse();
    /**
     * Callback for onError, a no-op by default.
     *
     * @private
     * @type {function(Prompt): void}
     */
    self._onError = builder.getOnError();
    /**
     * Callback for onRetry, a no-op by default.
     *
     * @private
     * @type {function(Prompt): void}
     */
    self._onRetry = builder.getOnRetry();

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
   * Get the apiKey.
   *
   * @return {string} API key, possibly empty.
   */
  getApiKey() {
    const self = this;
    return self._apiKey;
  }

  /**
   * Get the modelName.
   *
   * @return {string} Name of the model requested.
   */
  getModelName() {
    const self = this;
    return self._modelName;
  }

  /**
   * Get the transportStrategy.
   *
   * @return {TransportStrategy} Strategy used to send requests.
   */
  getTransportStrategy() {
    const self = this;
    return self._transportStrategy;
  }

  /**
   * Get the temperature.
   *
   * @return {Optional<number>} Sampling temperature, or null when unset.
   */
  getTemperature() {
    const self = this;
    return self._temperature;
  }

  /**
   * Get the topP.
   *
   * @return {Optional<number>} Nucleus sampling probability, or null when unset.
   */
  getTopP() {
    const self = this;
    return self._topP;
  }

  /**
   * Get the seed.
   *
   * @return {Optional<number>} Seed or null if unset.
   */
  getSeed() {
    const self = this;
    return self._seed;
  }

  /**
   * Get the maxTokens.
   *
   * @return {Optional<number>} Maximum tokens or null if unlimited.
   */
  getMaxTokens() {
    const self = this;
    return self._maxTokens;
  }

  /**
   * Get the reasoning settings.
   *
   * @return {ReasoningSettings} The reasoning setting to send.
   */
  getReasoningSettings() {
    const self = this;
    return self._reasoningSettings;
  }

  /**
   * Get the promptCache.
   *
   * @return {boolean} Whether prompt caching is requested.
   */
  getPromptCache() {
    const self = this;
    return self._promptCache;
  }

  /**
   * Get the system prompt.
   *
   * @return {Optional<string>} The system prompt, or null when unset.
   */
  getSystemPrompt() {
    const self = this;
    return self._systemPrompt;
  }

  /**
   * Get the responseTimeout.
   *
   * @return {Optional<number>} Timeout in seconds or null if cleared.
   */
  getResponseTimeout() {
    const self = this;
    return self._responseTimeout;
  }

  /**
   * Get the clientHeaderHosts.
   *
   * @return {Array<string>} Frozen array of host suffixes.
   */
  getClientHeaderHosts() {
    const self = this;
    return self._clientHeaderHosts;
  }

  /**
   * Get the reasoningType.
   *
   * @return {string} Canonical reasoning strategy name.
   */
  getReasoningType() {
    const self = this;
    return self._reasoningType;
  }

  /**
   * Get the sessionId.
   *
   * @return {number} Session identifier.
   */
  getSessionId() {
    const self = this;
    return self._sessionId;
  }

  /**
   * Get the timer.
   *
   * @return {TimerHooks} Timer hooks used for response timeouts.
   */
  getTimer() {
    const self = this;
    return self._timer;
  }

  /**
   * Get the onThinkingStart.
   *
   * @return {function(Prompt): void} Callback for onThinkingStart, a no-op by default.
   */
  getOnThinkingStart() {
    const self = this;
    return self._onThinkingStart;
  }

  /**
   * Get the onThinkingEnd.
   *
   * @return {function(Prompt): void} Callback for onThinkingEnd, a no-op by default.
   */
  getOnThinkingEnd() {
    const self = this;
    return self._onThinkingEnd;
  }

  /**
   * Get the onReasoning.
   *
   * @return {function(Prompt): void} Callback for onReasoning, a no-op by default.
   */
  getOnReasoning() {
    const self = this;
    return self._onReasoning;
  }

  /**
   * Get the onResponse.
   *
   * @return {function(Prompt): void} Callback for onResponse, a no-op by default.
   */
  getOnResponse() {
    const self = this;
    return self._onResponse;
  }

  /**
   * Get the onError.
   *
   * @return {function(Prompt): void} Callback for onError, a no-op by default.
   */
  getOnError() {
    const self = this;
    return self._onError;
  }

  /**
   * Get the onRetry.
   *
   * @return {function(Prompt): void} Callback for onRetry, a no-op by default.
   */
  getOnRetry() {
    const self = this;
    return self._onRetry;
  }

  /**
   * Get whether the model keeps a conversation history.
   *
   * @return {boolean} True if the history is enabled.
   */
  getHistoryEnabled() {
    const self = this;
    return self._historyEnabled;
  }

  /**
   * Get whether reasoning is stored on assistant messages in the history.
   *
   * @return {boolean} True if reasoning is included.
   */
  getHistoryIncludeReasoning() {
    const self = this;
    return self._historyIncludeReasoning;
  }

  /**
   * Get whether failed turns are recorded in the history.
   *
   * @return {boolean} True if failed turns are recorded.
   */
  getHistoryIncludeFailedTurns() {
    const self = this;
    return self._historyIncludeFailedTurns;
  }

  /**
   * Get the maximum number of messages kept in the history.
   *
   * @return {Optional<number>} The maximum, or null for no limit.
   */
  getMaxHistoryMessages() {
    const self = this;
    return self._maxHistoryMessages;
  }

  /**
   * Get a copy of the stored conversation history, oldest first.
   *
   * @return {Array<Object>} The stored messages.
   */
  getHistory() {
    const self = this;
    return historyManager.copyMessages(self._history);
  }

  /**
   * Drop all stored history messages.
   */
  clearHistory() {
    const self = this;
    self._history.length = 0;
  }

  /**
   * Replace the stored history. Package-internal, used by HistoryManager.
   *
   * @private
   * @param {Array<Object>} messages The messages to store. Copied before storing.
   */
  _setHistory(messages) {
    const self = this;
    self._history.length = 0;
    for (const message of historyManager.copyMessages(messages)) {
      self._history.push(message);
    }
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
    const outbound = self._constructOutboundMessage(message);
    const prompt = self._sendConversation(outbound, [], makeEmpty());
    prompt.getCompleteResponse().then(
      (content) => {
        const assistantMaybe = historyManager.buildAssistantMessage(
          makeOptionalOf(content),
          prompt.getToolCalls(),
          prompt.getReasoning(),
          self.getHistoryIncludeReasoning(),
        );
        historyManager.recordHistory(self, outbound, assistantMaybe, false);
      },
      () => historyManager.recordHistory(self, outbound, makeEmpty(), true),
    );
    return prompt;
  }

  /**
   * Build the outbound conversation for a user message.
   *
   * @private
   * @param {string} message The user message.
   * @return {Array<Object>} The messages to send, oldest first.
   */
  _constructOutboundMessage(message) {
    const self = this;
    if (self.getHistoryEnabled()) {
      return [...historyManager.copyMessages(self._history), {role: "user", content: message}];
    } else {
      return [{role: "user", content: message}];
    }
  }

  /**
   * Send a whole conversation, optionally with tools. Package-internal, used by Agent.
   *
   * @private
   * @example
   * const prompt = model._sendConversation([{role: "user", content: "hi"}], [], makeEmpty());
   *
   * @param {Array<Object>} messages Non-empty chat messages in OpenAI format.
   * @param {Array<Object>} tools OpenAI tool definitions, possibly empty.
   * @param {Optional<string>} toolChoice Tool choice (auto, required or none), empty to leave it
   *     to the provider. Must be empty if there are no tools.
   * @param {Optional<function(Prompt): void>} [onRetry] Called right after this model's own
   *     onRetry when a transient failure is about to be retried, empty (default) for none.
   * @return {Prompt} Prompt whose getToolCalls lists any requested tools once resolved.
   */
  _sendConversation(messages, tools, toolChoice, onRetry = makeEmpty()) {
    const self = this;
    requireArray(messages, "Messages");
    requireArray(tools, "Tools");
    if (messages.length === 0) {
      throw new Error("Messages must not be empty.");
    }
    toolChoice.doIfPresent((x) => requireOneOf(x, "Tool choice", TOOL_CHOICES));
    if (toolChoice.getIsPresent() && tools.length === 0) {
      throw new Error(TOOL_CHOICE_WITHOUT_TOOLS_ERROR);
    }
    onRetry.doIfPresent((x) => requireFunction(x, "onRetry"));

    const userText = self._getLastUserText(messages);

    const outgoing = self._makeOutgoing(messages);

    const state = new PromptState();
    const prompt = new Prompt(chatIdCounter.getNextChatId(), userText, state);
    const body = buildRequestBody(self, outgoing, tools, toolChoice);

    Promise.resolve()
      .then(() => self._run(state, prompt, body, onRetry))
      .catch((error) => console.error("Gai internal error", error));

    return prompt;
  }

  /**
   * Build the messages to send for a request.
   *
   * The system prompt is never part of the conversation the caller holds, so it is neither
   * recorded in the history nor counted against the history cap.
   *
   * @private
   * @param {Array<Object>} messages The conversation to extend.
   * @return {Array<Object>} The messages to send.
   */
  _makeOutgoing(messages) {
    const self = this;
    if (!self._systemPrompt.getIsPresent()) {
      return messages;
    } else {
      return [{role: "system", content: self._systemPrompt.getValue()}, ...messages];
    }
  }

  /**
   * Get the content of the last user message, or an empty string if it has no text.
   *
   * @private
   * @example
   * const text = model._getLastUserText([{role: "user", content: "hi"}]);
   *
   * @param {Array<Object>} messages Chat messages in OpenAI format.
   * @return {string} Text of the last user message or empty string if there is none.
   */
  _getLastUserText(messages) {
    const self = this;
    const userMessages = messages.filter((x) => x.role === "user");
    const lastUser = userMessages[userMessages.length - 1];
    if (lastUser === undefined) {
      return "";
    } else {
      return getStringOrDefault(lastUser.content, "");
    }
  }

  /**
   * Run a prompt: attempt, retry once if transient, fire callbacks and settle.
   *
   * @private
   * @param {PromptState} state State to update and settle.
   * @param {Prompt} prompt Prompt passed to callbacks.
   * @param {string} body JSON request body.
   * @param {Optional<function(Prompt): void>} onRetry Extra callback for a retry, possibly empty.
   */
  async _run(state, prompt, body, onRetry) {
    const self = this;
    const url = getCompletionsUrl(self._endpoint);
    const headers = buildRequestHeaders(self, url);

    const attempt = async () => {
      try {
        return {result: await self._attempt(state, url, body, headers), error: null};
      } catch (error) {
        return {result: null, error: error};
      }
    };

    const getShouldRetry = () => {
      if (outcome.error === null) {
        return false;
      } else if (state.isCancelled()) {
        return false;
      } else if (!isTransientError(outcome.error)) {
        return false;
      } else {
        return true;
      }
    };

    self._fire(self._onThinkingStart, prompt);
    let outcome = await attempt();

    if (getShouldRetry()) {
      state.setError(outcome.error);
      state.incrementRetryCount();
      self._fire(self._onRetry, prompt);
      onRetry.doIfPresent((x) => fireCallback(x, prompt));
      outcome = await attempt();
    }

    self._fire(self._onThinkingEnd, prompt);

    if (state.isCancelled()) {
      state.reject(makeAbortError());
    } else if (outcome.error !== null) {
      state.setError(outcome.error);
      state.reject(outcome.error);
      self._fire(self._onError, prompt);
    } else {
      const parsed = outcome.result;
      state.setNoError();
      parsed.getReasoning().doIfPresent((x) => state.setReasoning(x));
      state.setToolCalls(parsed.getToolCalls());
      parsed.getFinishReason().doIfPresent((x) => state.setFinishReason(x));
      parsed.getReasoning().doIfPresent(() => self._fire(self._onReasoning, prompt));
      state.resolve(parsed.getContent());
      self._fire(self._onResponse, prompt);
    }
  }

  /**
   * Make one request with its own abort controller and timeout.
   *
   * @private
   * @param {PromptState} state State whose cancel aborts this attempt.
   * @param {string} url Request URL.
   * @param {string} body JSON request body.
   * @param {Object<string, string>} headers Request headers.
   * @return {Promise<ParsedResponse>} Parsed response.
   */
  async _attempt(state, url, body, headers) {
    const self = this;
    const timer = self._timer;

    const controller = new AbortController();
    state.setController(controller);
    if (state.isCancelled()) {
      throw makeAbortError();
    }

    let timedOut = false;
    let timerId = null;
    if (self._responseTimeout.getIsPresent()) {
      timerId = timer.set(() => {
        timedOut = true;
        controller.abort();
      }, self._responseTimeout.getValue() * 1000);
    }

    try {
      const sent = self._transportStrategy.send(url, body, "POST", headers, controller.signal);
      const raw = await raceAbort(Promise.resolve(sent), controller.signal);
      return parseResponse(raw);
    } catch (error) {
      if (state.isCancelled()) {
        throw makeAbortError();
      }
      if (timedOut) {
        throw makeTimeoutError(self._responseTimeout.getValue());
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
    fireCallback(callback, prompt);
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
   * Create a builder with OpenRouter and Inkling defaults.
   */
  constructor() {
    const self = this;
    /**
     * Base endpoint URL.
     *
     * @private
     * @type {string}
     */
    self._endpoint = DEFAULT_ENDPOINT;
    /**
     * API key, possibly empty.
     *
     * @private
     * @type {string}
     */
    self._apiKey = "";
    /**
     * Name of the model requested.
     *
     * @private
     * @type {string}
     */
    self._modelName = DEFAULT_MODEL_NAME;
    /**
     * Strategy used to send requests.
     *
     * @private
     * @type {TransportStrategy}
     */
    self._transportStrategy = new FetchTransportStrategy();
    /**
     * Sampling temperature, or null when unset.
     *
     * @private
     * @type {Optional<number>}
     */
    self._temperature = makeEmpty();
    /**
     * Nucleus sampling probability, or null when unset.
     *
     * @private
     * @type {Optional<number>}
     */
    self._topP = makeEmpty();
    /**
     * Seed or null if unset.
     *
     * @private
     * @type {Optional<number>}
     */
    self._seed = makeEmpty();
    /**
     * Maximum tokens or null if unlimited.
     *
     * @private
     * @type {Optional<number>}
     */
    self._maxTokens = makeOptionalOf(16000);
    /**
     * How (or whether) the request asks the model to reason. Defaults to omitted.
     *
     * @private
     * @type {ReasoningSettings}
     */
    self._reasoningSettings = REASONING_OMITTED;
    /**
     * Whether prompt caching is requested.
     *
     * @private
     * @type {boolean}
     */
    self._promptCache = false;
    /**
     * Optional system prompt sent with every request.
     *
     * @private
     * @type {Optional<string>}
     */
    self._systemPrompt = makeEmpty();
    /**
     * Timeout in seconds or null if cleared.
     *
     * @private
     * @type {Optional<number>}
     */
    self._responseTimeout = makeOptionalOf(DEFAULT_TIMEOUT_SECONDS);
    /**
     * Frozen array of host suffixes.
     *
     * @private
     * @type {Array<string>}
     */
    self._clientHeaderHosts = Object.freeze([]);
    /**
     * Canonical reasoning strategy name.
     *
     * @private
     * @type {string}
     */
    self._reasoningType = DEFAULT_REASONING_TYPE;
    /**
     * Session identifier.
     *
     * @private
     * @type {number}
     */
    self._sessionId = makeRandomSessionId();
    /**
     * Whether the model keeps a conversation history across sends.
     *
     * @private
     * @type {boolean}
     */
    self._historyEnabled = true;
    /**
     * Whether reasoning text is stored on assistant messages in the history.
     *
     * @private
     * @type {boolean}
     */
    self._historyIncludeReasoning = false;
    /**
     * Whether failed turns are recorded in the history.
     *
     * @private
     * @type {boolean}
     */
    self._historyIncludeFailedTurns = false;
    /**
     * Maximum number of messages kept in the history, or null for no limit.
     *
     * @private
     * @type {Optional<number>}
     */
    self._maxHistoryMessages = makeEmpty();
    /**
     * Conversation the built model starts with, or null to start empty.
     *
     * @private
     * @type {Optional<Array<Object>>}
     */
    self._historySeed = makeEmpty();
    /**
     * Timer hooks used for response timeouts.
     *
     * @private
     * @type {TimerHooks}
     */
    self._timer = DEFAULT_TIMER;

    self._setDefaultCallbacks();
  }

  /**
   * Get the current endpoint.
   *
   * @return {string} Base endpoint URL.
   */
  getEndpoint() {
    const self = this;
    return self._endpoint;
  }

  /**
   * Get the current apiKey.
   *
   * @return {string} API key, possibly empty.
   */
  getApiKey() {
    const self = this;
    return self._apiKey;
  }

  /**
   * Get the current modelName.
   *
   * @return {string} Name of the model requested.
   */
  getModelName() {
    const self = this;
    return self._modelName;
  }

  /**
   * Get the current transportStrategy.
   *
   * @return {TransportStrategy} Strategy used to send requests.
   */
  getTransportStrategy() {
    const self = this;
    return self._transportStrategy;
  }

  /**
   * Get the current temperature.
   *
   * @return {Optional<number>} Sampling temperature, or null when unset.
   */
  getTemperature() {
    const self = this;
    return self._temperature;
  }

  /**
   * Get the current topP.
   *
   * @return {Optional<number>} Nucleus sampling probability, or null when unset.
   */
  getTopP() {
    const self = this;
    return self._topP;
  }

  /**
   * Get the current seed.
   *
   * @return {Optional<number>} Seed or null if unset.
   */
  getSeed() {
    const self = this;
    return self._seed;
  }

  /**
   * Get the current maxTokens.
   *
   * @return {Optional<number>} Maximum tokens or null if unlimited.
   */
  getMaxTokens() {
    const self = this;
    return self._maxTokens;
  }

  /**
   * Get the current reasoning settings.
   *
   * @return {ReasoningSettings} The reasoning setting to send.
   */
  getReasoningSettings() {
    const self = this;
    return self._reasoningSettings;
  }

  /**
   * Get the current promptCache.
   *
   * @return {boolean} Whether prompt caching is requested.
   */
  getPromptCache() {
    const self = this;
    return self._promptCache;
  }

  /**
   * Get the current system prompt.
   *
   * @return {Optional<string>} The system prompt, or null when unset.
   */
  getSystemPrompt() {
    const self = this;
    return self._systemPrompt;
  }

  /**
   * Get the current responseTimeout.
   *
   * @return {Optional<number>} Timeout in seconds or null if cleared.
   */
  getResponseTimeout() {
    const self = this;
    return self._responseTimeout;
  }

  /**
   * Get the current clientHeaderHosts.
   *
   * @return {Array<string>} Frozen array of host suffixes.
   */
  getClientHeaderHosts() {
    const self = this;
    return self._clientHeaderHosts;
  }

  /**
   * Get the current reasoningType.
   *
   * @return {string} Canonical reasoning strategy name.
   */
  getReasoningType() {
    const self = this;
    return self._reasoningType;
  }

  /**
   * Get the current sessionId.
   *
   * @return {number} Session identifier.
   */
  getSessionId() {
    const self = this;
    return self._sessionId;
  }

  /**
   * Get the current timer.
   *
   * @return {TimerHooks} Timer hooks used for response timeouts.
   */
  getTimer() {
    const self = this;
    return self._timer;
  }

  /**
   * Get whether the model keeps a conversation history.
   *
   * @return {boolean} True if the history is enabled.
   */
  getHistoryEnabled() {
    const self = this;
    return self._historyEnabled;
  }

  /**
   * Get whether reasoning is stored on assistant messages in the history.
   *
   * @return {boolean} True if reasoning is included.
   */
  getHistoryIncludeReasoning() {
    const self = this;
    return self._historyIncludeReasoning;
  }

  /**
   * Get whether failed turns are recorded in the history.
   *
   * @return {boolean} True if failed turns are recorded.
   */
  getHistoryIncludeFailedTurns() {
    const self = this;
    return self._historyIncludeFailedTurns;
  }

  /**
   * Get the maximum number of messages kept in the history.
   *
   * @return {Optional<number>} The maximum, or null for no limit.
   */
  getMaxHistoryMessages() {
    const self = this;
    return self._maxHistoryMessages;
  }

  /**
   * Get the current onThinkingStart.
   *
   * @return {function(Prompt): void} Callback for onThinkingStart, a no-op by default.
   */
  getOnThinkingStart() {
    const self = this;
    return self._onThinkingStart;
  }

  /**
   * Get the current onThinkingEnd.
   *
   * @return {function(Prompt): void} Callback for onThinkingEnd, a no-op by default.
   */
  getOnThinkingEnd() {
    const self = this;
    return self._onThinkingEnd;
  }

  /**
   * Get the current onReasoning.
   *
   * @return {function(Prompt): void} Callback for onReasoning, a no-op by default.
   */
  getOnReasoning() {
    const self = this;
    return self._onReasoning;
  }

  /**
   * Get the current onResponse.
   *
   * @return {function(Prompt): void} Callback for onResponse, a no-op by default.
   */
  getOnResponse() {
    const self = this;
    return self._onResponse;
  }

  /**
   * Get the current onError.
   *
   * @return {function(Prompt): void} Callback for onError, a no-op by default.
   */
  getOnError() {
    const self = this;
    return self._onError;
  }

  /**
   * Get the current onRetry.
   *
   * @return {function(Prompt): void} Callback for onRetry, a no-op by default.
   */
  getOnRetry() {
    const self = this;
    return self._onRetry;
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
    requireString(apiKey, "API key");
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
   * Set the sampling temperature (default unset, so the provider default applies).
   *
   * @param {number} temperature Finite number from 0 to 2.
   */
  setTemperature(temperature) {
    const self = this;
    requireFiniteInRange(temperature, "Temperature", 0, 2);
    self._temperature = makeOptionalOf(temperature);
  }

  /**
   * Remove the temperature so none is sent.
   */
  clearTemperature() {
    const self = this;
    self._temperature = makeEmpty();
  }

  /**
   * Set nucleus sampling probability (default unset, so the provider default applies).
   *
   * @param {number} p Finite number greater than 0 and at most 1.
   */
  setTopP(p) {
    const self = this;
    requireFiniteInRange(p, "Top P", 0, 1, true);
    self._topP = makeOptionalOf(p);
  }

  /**
   * Remove the top P so none is sent.
   */
  clearTopP() {
    const self = this;
    self._topP = makeEmpty();
  }

  /**
   * Set the seed (default none).
   *
   * @param {number} seed Integer.
   */
  setSeed(seed) {
    const self = this;
    requireInteger(seed, "Seed");
    self._seed = makeOptionalOf(seed);
  }

  /**
   * Remove the seed so none is sent.
   */
  clearSeed() {
    const self = this;
    self._seed = makeEmpty();
  }

  /**
   * Set the maximum tokens (default 16000), which covers reasoning plus answer.
   *
   * @param {number} maxTokens Positive integer.
   */
  setMaxTokens(maxTokens) {
    const self = this;
    requirePositiveInteger(maxTokens, "Max tokens");
    self._maxTokens = makeOptionalOf(maxTokens);
  }

  /**
   * Remove the maximum tokens so none is sent.
   */
  clearMaxTokens() {
    const self = this;
    self._maxTokens = makeEmpty();
  }

  /**
   * Set the reasoning level to send (default unset, so no reasoning field is sent).
   *
   * One of "none", "minimal", "low", "medium", "high", "xhigh", "max". The value is passed
   * through to the provider, which decides how to map it. "none" asks for reasoning to be
   * disabled. Setting a level sends the reasoning field again after omitReasoning().
   *
   * @param {string} level The reasoning level.
   */
  setReasoningLevel(level) {
    const self = this;
    requireOneOf(level, "Reasoning level", REASONING_EFFORTS);
    self._reasoningSettings = new ReasoningIncludedSetting(level);
  }

  /**
   * Omit the reasoning field from requests (the default).
   *
   * The provider's own default applies. Calling setReasoningLevel() sends the field again.
   */
  omitReasoning() {
    const self = this;
    self._reasoningSettings = REASONING_OMITTED;
  }

  /**
   * Set whether prompt caching is requested (default false).
   *
   * @param {boolean} promptCacheFlag True to mark the user message with cache_control.
   */
  setPromptCache(promptCacheFlag) {
    const self = this;
    requireBoolean(promptCacheFlag, "Prompt cache flag");
    self._promptCache = promptCacheFlag;
  }

  /**
   * Set a system prompt sent with every request (default unset).
   *
   * The prompt is sent as the first message with role "system" on every
   * request, is not stored in the history and does not count toward the
   * history cap.
   *
   * @param {string} prompt The system prompt text.
   */
  setSystemPrompt(prompt) {
    const self = this;
    requireNonEmptyString(prompt, "System prompt");
    self._systemPrompt = makeOptionalOf(prompt);
  }

  /**
   * Remove the system prompt, if any.
   */
  clearSystemPrompt() {
    const self = this;
    self._systemPrompt = makeEmpty();
  }

  /**
   * Set the response timeout per attempt (default 300).
   *
   * @param {number} timeoutSeconds Positive integer number of seconds.
   */
  setResponseTimeout(timeoutSeconds) {
    const self = this;
    requirePositiveInteger(timeoutSeconds, "Response timeout");
    self._responseTimeout = makeOptionalOf(timeoutSeconds);
  }

  /**
   * Remove the response timeout so requests wait indefinitely.
   */
  clearResponseTimeout() {
    const self = this;
    self._responseTimeout = makeEmpty();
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
    self._clientHeaderHosts = Object.freeze([...hosts]);
  }

  /**
   * Set how the reasoning level is expressed in requests (default "OpenRouter").
   *
   * @param {string} strategyName "OpenRouter" or "vLLM" in any case.
   */
  setReasoningType(strategyName) {
    const self = this;
    requireString(strategyName, "Reasoning type");
    const strategy = findReasoningStrategy(strategyName);
    strategy.doIfAbsent(() => {
      throw new Error("Reasoning type must be one of: OpenRouter, vLLM.");
    });
    self._reasoningType = strategy.getValue().getName();
  }

  /**
   * Set the session id sent with each request (default random).
   *
   * @param {number} sessionId Positive integer.
   */
  setSessionId(sessionId) {
    const self = this;
    requirePositiveInteger(sessionId, "Session ID");
    self._sessionId = sessionId;
  }

  /**
   * Replace the session id with a new random one.
   */
  useRandomSessionId() {
    const self = this;
    self._sessionId = makeRandomSessionId();
  }

  /**
   * Set whether the model keeps a conversation history across sends. Default true.
   *
   * @param {boolean} flag True to enable the history.
   */
  setHistoryEnabled(flag) {
    const self = this;
    requireBoolean(flag, "History enabled");
    self._historyEnabled = flag;
  }

  /**
   * Set whether reasoning text is stored on assistant messages in the history. Default false.
   *
   * Storing reasoning is best effort and provider-dependent: OpenRouter accepts
   * reasoning fields on assistant messages, other providers may ignore them.
   *
   * @param {boolean} flag True to store reasoning in the history.
   */
  setHistoryIncludeReasoning(flag) {
    const self = this;
    requireBoolean(flag, "History include reasoning");
    self._historyIncludeReasoning = flag;
  }

  /**
   * Set whether turns which fail or are cancelled are recorded in the history. Default false.
   *
   * A cancel which lands once the turn max tools limit is reached and every tool call is
   * answered is treated as a completed turn and is recorded regardless of this flag.
   *
   * @param {boolean} flag True to record failed turns in the history.
   */
  setHistoryIncludeFailedTurns(flag) {
    const self = this;
    requireBoolean(flag, "History include failed turns");
    self._historyIncludeFailedTurns = flag;
  }

  /**
   * Set the maximum number of messages kept in the history. Oldest whole rounds are
   * dropped first, so tool calls always travel with their tool results. A single round
   * larger than the limit is kept whole.
   *
   * @param {number} maxMessages Positive integer.
   */
  setMaxHistoryMessages(maxMessages) {
    const self = this;
    requirePositiveInteger(maxMessages, "Max history messages");
    self._maxHistoryMessages = makeOptionalOf(maxMessages);
  }

  /**
   * Remove the limit on the number of messages kept in the history.
   */
  clearMaxHistoryMessages() {
    const self = this;
    self._maxHistoryMessages = makeEmpty();
  }

  /**
   * Seed the conversation the built model starts with (default empty).
   *
   * The seed must be a list of messages in OpenAI wire format: each a plain object with a
   * role of "user", "assistant" or "tool"; assistant messages may carry tool_calls, each of
   * which must be answered by exactly one later tool message in the same seed. The seed is
   * validated here and throws on any violation. If the seed exceeds the configured
   * setMaxHistoryMessages cap, whole oldest rounds are dropped at build time.
   *
   * @param {Array<Object>} messages The conversation to start from. Copied.
   */
  setHistory(messages) {
    const self = this;
    historyManager.validateHistorySeed(messages);
    let copy;
    try {
      copy = historyManager.copyMessages(messages);
    } catch (error) {
      throw new Error("History seed must be JSON-serializable.");
    }
    self._historySeed = makeOptionalOf(copy);
  }

  /**
   * Get the seeded conversation, or an empty array if none is set.
   *
   * @return {Array<Object>} A copy of the seed.
   */
  getHistory() {
    const self = this;
    return self._historySeed.doIf(
      (messages) => historyManager.copyMessages(messages),
      () => [],
    );
  }

  /**
   * Remove the seeded conversation, if any.
   */
  clearHistory() {
    const self = this;
    self._historySeed = makeEmpty();
  }

  /**
   * Set the callback called when the first attempt begins.
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnThinkingStart(callback) {
    const self = this;
    requireFunction(callback, "onThinkingStart");
    self._onThinkingStart = callback;
  }

  /**
   * Set the callback called when the final attempt finishes, whatever the outcome.
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnThinkingEnd(callback) {
    const self = this;
    requireFunction(callback, "onThinkingEnd");
    self._onThinkingEnd = callback;
  }

  /**
   * Set the callback called when reasoning text was returned, after thinking ends.
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnReasoning(callback) {
    const self = this;
    requireFunction(callback, "onReasoning");
    self._onReasoning = callback;
  }

  /**
   * Set the callback called when the response succeeded, after the response promise resolves.
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnResponse(callback) {
    const self = this;
    requireFunction(callback, "onResponse");
    self._onResponse = callback;
  }

  /**
   * Set the callback called when the request fails (not on cancel).
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnError(callback) {
    const self = this;
    requireFunction(callback, "onError");
    self._onError = callback;
  }

  /**
   * Set the callback called when a transient failure is about to be retried once.
   *
   * @param {function(Prompt): void} callback Function taking the Prompt.
   */
  setOnRetry(callback) {
    const self = this;
    requireFunction(callback, "onRetry");
    self._onRetry = callback;
  }

  /**
   * Replace the timer used for response timeouts. Intended for tests.
   *
   * @private
   * @param {TimerHooks} timer Timer hooks.
   */
  _setTimer(timer) {
    const self = this;
    self._timer = timer;
  }

  /**
   * Set every callback to a no-op.
   *
   * @private
   */
  _setDefaultCallbacks() {
    const self = this;
    self._onThinkingStart = () => {};
    self._onThinkingEnd = () => {};
    self._onReasoning = () => {};
    self._onResponse = () => {};
    self._onError = () => {};
    self._onRetry = () => {};
  }

  /**
   * Build an immutable model from the current values.
   *
   * @return {Model} New model.
   */
  build() {
    const self = this;
    return new Model(self);
  }
}

export {Model, ModelBuilder, DEFAULT_ENDPOINT, DEFAULT_MODEL_NAME};
