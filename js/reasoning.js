/**
 * Strategies for expressing the reasoning flag in a chat completions request body.
 *
 * @license BSD, see LICENSE.md.
 */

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
   * Express the reasoning flag as OpenRouter's reasoning object.
   *
   * @example
   * // Returns {model: "m", reasoning: {enabled: true}}
   * new OpenRouterReasoningStrategy().apply({model: "m"}, true);
   *
   * @param {Object} body Request body which is not modified.
   * @param {boolean} enabled Whether reasoning is requested.
   * @param {string|null} effort The effort level, or null when unset.
   * @return {Object} New request body.
   */
  apply(body, enabled, effort) {
    if (effort !== null && effort !== undefined) {
      return {...body, reasoning: {effort: effort}};
    }
    return {...body, reasoning: {enabled: enabled}};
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
   * Express the reasoning flag as chat template arguments.
   *
   * @example
   * // Returns {model: "m", chat_template_kwargs: {enable_thinking: false}, enable_thinking: false}
   * new VllmReasoningStrategy().apply({model: "m"}, false);
   *
   * @param {Object} body Request body which is not modified.
   * @param {boolean} enabled Whether reasoning is requested.
   * @param {string|null} effort The effort level, or null when unset.
   * @return {Object} New request body.
   */
  apply(body, enabled, effort) {
    if (effort !== null && effort !== undefined) {
      return {
        ...body,
        chat_template_kwargs: {enable_thinking: effort !== "none", reasoning_effort: effort},
        reasoning_effort: effort,
      };
    }
    return {
      ...body,
      chat_template_kwargs: {enable_thinking: enabled},
      enable_thinking: enabled,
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
 * @return {Object|null} Strategy or null if the name is unknown.
  *
  * @private
 */
function findReasoningStrategy(name) {
  if (typeof name !== "string") {
    return null;
  }
  const lower = name.toLowerCase();
  const strategies = Object.values(REASONING_STRATEGIES);
  const matches = strategies.filter((x) => x.getName().toLowerCase() === lower);
  return matches.length === 0 ? null : matches[0];
}

export {
  OpenRouterReasoningStrategy,
  VllmReasoningStrategy,
  REASONING_STRATEGIES,
  REASONING_EFFORTS,
  DEFAULT_REASONING_TYPE,
  findReasoningStrategy,
};
