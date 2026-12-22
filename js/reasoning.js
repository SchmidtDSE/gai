/**
 * Reasoning strategies and settings for a chat completions request body.
 *
 * @license BSD, see LICENSE.md.
 */

import {Optional, makeEmpty, makeOptionalOf} from "./support.js";

/**
 * How (or whether) a request asks the model to reason.
 *
 * This is a docs-only interface implemented by ReasoningOmittedSetting and
 * ReasoningIncludedSetting. Model and ModelBuilder expose it via getReasoningSettings().
 *
 * @typedef {Object} ReasoningSettings
 * @property {function(): boolean} getIsOmitted
 *     True when no reasoning field is sent at all, in which case the provider's own default
 *     applies.
 * @property {function(): Optional<string>} getValue
 *     The reasoning level to send (one of REASONING_EFFORTS), or empty when omitted.
 */

/**
 * Reasoning setting which omits the reasoning field from the request (the default).
 *
 * @example
 * new ReasoningOmittedSetting().getIsOmitted();  // true
 * new ReasoningOmittedSetting().getValue().getIsPresent();  // false
 */
class ReasoningOmittedSetting {
  /**
   * Get whether the reasoning field is omitted.
   *
   * @return {boolean} Always true.
   */
  getIsOmitted() {
    return true;
  }

  /**
   * Get the reasoning level.
   *
   * @return {Optional<string>} Always the empty optional.
   */
  getValue() {
    return makeEmpty();
  }
}

/**
 * Reasoning setting which sends a reasoning level.
 *
 * @example
 * new ReasoningIncludedSetting("high").getValue().getValue();  // "high"
 */
class ReasoningIncludedSetting {
  /**
   * Create a setting which sends a level.
   *
   * @param {string} level One of REASONING_EFFORTS.
   */
  constructor(level) {
    const self = this;
    /**
     * The reasoning level to send.
     *
     * @private
     * @type {string}
     */
    self._level = level;
    Object.freeze(self);
  }

  /**
   * Get whether the reasoning field is omitted.
   *
   * @return {boolean} Always false.
   */
  getIsOmitted() {
    return false;
  }

  /**
   * Get the reasoning level.
   *
   * @return {Optional<string>} The level passed to the constructor.
   */
  getValue() {
    const self = this;
    return makeOptionalOf(self._level);
  }
}

/**
 * Reasoning request format used by OpenRouter.
  *
  * @private
 */
class OpenRouterReasoningStrategy {
  /**
   * Get the canonical name of this strategy.
   *
   * @return {string} Name accepted by ModelBuilder.setReasoningType.
   */
  getName() {
    return "OpenRouter";
  }

  /**
   * Express the reasoning level as OpenRouter's reasoning object.
   *
   * @example
   * // Returns {model: "m", reasoning: {effort: "high"}}
   * new OpenRouterReasoningStrategy().apply({model: "m"}, "high");
   *
   * @param {Object} body Request body which is not modified.
   * @param {string} level The reasoning level (one of REASONING_EFFORTS).
   * @return {Object} New request body.
   */
  apply(body, level) {
    return {...body, reasoning: {effort: level}};
  }
}

/**
 * Reasoning request format for models served by a vLLM OpenAI server.
 *
 * vLLM reads the switch from `chat_template_kwargs.enable_thinking`. A top-level
 * `enable_thinking` is also sent because GLEN style proxies read that form; vLLM itself ignores
 * unknown top-level fields.
  *
  * @private
 */
class VllmReasoningStrategy {
  /**
   * Get the canonical name of this strategy.
   *
   * @return {string} Name accepted by ModelBuilder.setReasoningType.
   */
  getName() {
    return "vLLM";
  }

  /**
   * Express the reasoning level as chat template arguments.
   *
   * @example
   * // Returns {model: "m", chat_template_kwargs: {enable_thinking: false, ...},
   * //   reasoning_effort: "none"}
   * new VllmReasoningStrategy().apply({model: "m"}, "none");
   *
   * @param {Object} body Request body which is not modified.
   * @param {string} level The reasoning level (one of REASONING_EFFORTS).
   * @return {Object} New request body.
   */
  apply(body, level) {
    return {
      ...body,
      chat_template_kwargs: {enable_thinking: level !== "none", reasoning_effort: level},
      reasoning_effort: level,
    };
  }
}

/**
 * The reasoning effort levels shared by OpenAI and OpenRouter.
 *
 * @private
 */
const REASONING_EFFORTS = Object.freeze([
  "none", "minimal", "low", "medium", "high", "xhigh", "max",
]);

/**
 * Shared instance of the omitted reasoning setting.
 *
 * @private
 */
const REASONING_OMITTED = Object.freeze(new ReasoningOmittedSetting());

/**
 * Default reasoning strategy name.
 *
 * @private
 */
const DEFAULT_REASONING_TYPE = "OpenRouter";

/**
 * Map from canonical name to strategy. Adding a provider is one class and one entry.
 *
 * @private
 */
const REASONING_STRATEGIES = Object.freeze({
  "OpenRouter": new OpenRouterReasoningStrategy(),
  "vLLM": new VllmReasoningStrategy(),
});

/**
 * Find a reasoning strategy by name, ignoring case.
 *
 * @example
 * // Returns the vLLM strategy.
 * findReasoningStrategy("VLLM");
 *
 * @param {string} name Strategy name in any case.
 * @return {Optional<Object>} Strategy, or empty if the name is unknown.
  *
  * @private
 */
function findReasoningStrategy(name) {
  if (typeof name !== "string") {
    return makeEmpty();
  }
  const lower = name.toLowerCase();
  const strategies = Object.values(REASONING_STRATEGIES);
  const matches = strategies.filter((x) => x.getName().toLowerCase() === lower);
  return matches.length === 0 ? makeEmpty() : makeOptionalOf(matches[0]);
}

export {
  OpenRouterReasoningStrategy,
  VllmReasoningStrategy,
  ReasoningOmittedSetting,
  ReasoningIncludedSetting,
  REASONING_STRATEGIES,
  REASONING_EFFORTS,
  REASONING_OMITTED,
  DEFAULT_REASONING_TYPE,
  findReasoningStrategy,
};
