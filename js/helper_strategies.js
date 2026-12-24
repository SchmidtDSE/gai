/**
 * Helper strategies for agent turns, aimed at weaker models and experimental hosts.
 *
 * Each strategy is a plain object implementing one or both seams of the agent's helper layer:
 * - functions taking a model-response context (`onModelResponse(context)`), run after the reply
 *   is parsed and before anything is logged, before any tool runs and before the wrap-up logic;
 * - functions taking a tool-round context (`onToolRound(context)`), run after each round in which
 *   at least one call was answered, before the turn's next step is decided.
 *
 * The context carries `getContent()`, `getToolCalls()`, `getFinishReason()`, `getPlan()`,
 * `getRound()`, `getBudget()`, `getTools()` (model-response only) and `getState()`. `getState()`
 * is a fresh, mutable per-turn bag shared by every strategy of the turn; key your own slice of
 * it and delete nothing.
 *
 * Strategies never mutate the loop; they return one of the narrow shapes documented per seam,
 * or nothing. A strategy may implement only one seam; the phase order at the model-response seam
 * is repair → answer → reprompt → addition → checkpoint and at the tool-round seam addition →
 * checkpoint. A strategy which throws or returns an invalid value fails the turn with a
 * descriptive error. A strategy must bound itself: re-prompting unboundedly loops forever —
 * re-prompt rounds consume no tool budget by design. The built-ins re-prompt at most once per
 * turn each; the backstop is the caller's `cancel()`.
 *
 * @license BSD, see LICENSE.md.
 */

import {ToolCall} from "./tool.js";
import {
  getStringOrDefault,
  isPlainObject,
  requireBoolean,
  requireNonEmptyString,
  requirePositiveInteger,
  tryParseJson,
} from "./validation.js";

/** Prefix of the synthetic call ids the helper strategies mint. */
const HELPER_CALL_ID_PREFIX = "call_helper_";

/**
 * Counter for synthetic call ids (frozen strategy instances share it).
 *
 * Ids only need to be unique within a turn, but a shared module-level counter is used so they
 * never collide across strategies or across turns of the same frozen agent.
 *
 * @private
 */
class HelperCallCounter {
  /**
   * Create an empty counter.
   */
  constructor() {
    const self = this;
    /**
     * Number of ids handed out so far.
     *
     * @private
     * @type {number}
     */
    self._count = 0;
  }

  /**
   * Make the next synthetic call id.
   *
   * @return {string} A unique id of the form "call_helper_N".
   */
  next() {
    const self = this;
    self._count += 1;
    return [HELPER_CALL_ID_PREFIX, self._count].join("");
  }
}

/** Shared counter for synthetic call ids. */
const helperCallCounter = new HelperCallCounter();

/** Skip text used when a lookup call repeats an earlier successful one. */
const LOOKUP_SKIP_TEXT = "This was already looked up above with the same arguments; " +
  "see the earlier result.";

/** Re-prompt used when the model answers with nothing at all. */
const EMPTY_REPLY_REPROMPT = "Your reply was empty and this turn cannot continue without one. " +
  "Please answer, or make a tool call.";

/** Re-prompt used when the model announces a check it never runs. */
const ANNOUNCED_CHECK_REPROMPT = "You announced a check but did not run it. Please run it now, " +
  "or give your final answer without announcing it.";

/** Unbroken rounds of identical (call, result) after which the same-result strategy stops. */
const SAME_RESULT_LIMIT = 8;

/**
 * Canonical JSON text for a JSON value, with object keys sorted recursively.
 *
 * Used to compare two tool calls for identical arguments, ignoring key order, so a model
 * re-sending the same call compares equal to the original. Returns null for values which
 * are not JSON (the caller treats null as "never matches").
 *
 * @param {*} value The parsed value.
 * @return {string|null} Canonical text, or null when value is not JSON-serializable.
 * @private
 */
function canonicalJson(value) {
  if (Array.isArray(value)) {
    const parts = value.map(canonicalJson);
    if (parts.includes(null)) {
      return null;
    }
    return `[${parts.join(",")}]`;
  } else if (isPlainObject(value)) {
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      const part = canonicalJson(value[key]);
      if (part === null) {
        return null;
      }
      parts.push(`${JSON.stringify(key)}:${part}`);
    }
    return `{${parts.join(",")}}`;
  } else if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
    return JSON.stringify(value);
  } else {
    return null;
  }
}

/**
 * Canonical arguments text for a raw JSON arguments string.
 *
 * @param {string} raw Raw JSON text of the arguments.
 * @return {string|null} Canonical text, or null when the arguments are not valid JSON.
 * @private
 */
function canonicalArguments(raw) {
  const parsed = tryParseJson(getStringOrDefault(raw, "{}", false));
  return parsed.getIsValid() ? canonicalJson(parsed.getValue()) : null;
}

/**
 * Canonical key for an entry's arguments, tolerating malformed ones.
 *
 * @param {Object} entry Frozen log entry of the call.
 * @return {string} Canonical text, or the raw string for malformed arguments.
 * @private
 */
function entryArgsKey(entry) {
  const args = entry.arguments;
  if (isPlainObject(args)) {
    return canonicalJson(args);
  } else {
    return String(args);
  }
}

/**
 * Required shape for a helper strategy state slice owned by one strategy.
 *
 * @param {Object} state The per-turn state bag.
 * @param {string} key Owned key of this strategy.
 * @return {Object} The strategy's slice, created fresh if absent.
 * @private
 */
function stateSlice(state, key) {
  if (!isPlainObject(state[key])) {
    state[key] = {};
  }
  return state[key];
}

/**
 * Whether every entry of one round is a success.
 *
 * @param {Array<Object>} entries The round's entries.
 * @return {boolean} True if at least one entry exists and none failed.
 * @private
 */
function isAllSuccess(entries) {
  return entries.length > 0 && entries.every((x) => !x.error);
}

/**
 * Whether every entry of one round failed.
 *
 * @param {Array<Object>} entries The round's entries.
 * @return {boolean} True if at least one entry exists and all failed.
 * @private
 */
function isAllFailure(entries) {
  return entries.length > 0 && entries.every((x) => x.error);
}

/**
 * Helper strategy which answers repeated lookup calls with the earlier result.
 *
 * A lookup is a tool marked with ToolBuilder.setLookup(true) (or through MCP's readOnlyHint).
 * A call whose arguments match an earlier successful lookup in the same turn is answered with a
 * synthetic result instead of running. Registered as an answer strategy.
 */
class RepeatedLookupHelperStrategy {
  /**
   * Create the strategy.
   */
  constructor() {
    const self = this;
    /**
     * Owned key of this strategy in the per-turn state bag.
     *
     * @private
     * @type {string}
     */
    self._stateKey = "repeatedLookup";
    Object.freeze(self);
  }

  /**
   * Observe the model's reply before any tool runs.
   *
   * @param {Object} context Model-response context.
   * @return {Array<Object>|undefined} Answer objects for the repeated calls, or undefined.
   */
  onModelResponse(context) {
    const self = this;
    if (context.getPlan().isFinal()) {
      return undefined;
    }
    const state = stateSlice(context.getState(), self._stateKey);
    const successes = state.successes === undefined ? (state.successes = {}) : state.successes;
    const skipsStart = state.skips === undefined ? 0 : state.skips;
    let skips = skipsStart;
    const isLookup = context.getTools().isLookup;
    const answers = [];
    for (const call of context.getToolCalls()) {
      if (!isLookup(call.getName())) {
        continue;
      }
      const canon = canonicalArguments(call.getArguments());
      if (canon === null) {
        continue;
      }
      const key = [call.getName(), canon].join(" ");
      if (successes[key] === true) {
        skips += 1;
        answers.push({callId: call.getId(), text: LOOKUP_SKIP_TEXT});
      }
    }
    state.skips = skips;
    return answers.length > 0 ? answers : undefined;
  }
}

/**
 * Helper strategy which ends the turn after two lookups were skipped as repeats.
 *
 * Pairs with RepeatedLookupHelperStrategy, reading and writing the same per-turn state.
 * Registered as a checkpoint strategy: it returns true at the model-response seam once two
 * skips happened, and records successful lookups at the tool-round seam.
 */
class RepeatedLookupCheckpointStrategy {
  /**
   * Create the strategy.
   */
  constructor() {
    const self = this;
    /**
     * Owned key of this strategy in the per-turn state bag.
     *
     * @private
     * @type {string}
     */
    self._stateKey = "repeatedLookup";
    Object.freeze(self);
  }

  /**
   * End the turn once two lookups were skipped in the turn.
   *
   * @param {Object} context Model-response context.
   * @return {true|undefined} True to wrap up as a resumable checkpoint, else undefined.
   */
  onModelResponse(context) {
    const self = this;
    const root = context.getState()[self._stateKey];
    if (isPlainObject(root) && typeof root.skips === "number" && root.skips >= 2) {
      return true;
    }
    return undefined;
  }

  /**
   * Record successful lookups of the round.
   *
   * @param {Object} context Tool-round context.
   * @return {undefined} Nothing to return.
   */
  onToolRound(context) {
    const self = this;
    const state = stateSlice(context.getState(), self._stateKey);
    const successes = state.successes === undefined ? (state.successes = {}) : state.successes;
    for (const entry of context.getEntries()) {
      if (entry.error) {
        continue;
      }
      const canon = entryArgsKey(entry);
      successes[[entry.name, canon].join(" ")] = true;
    }
    return undefined;
  }
}

/**
 * Helper strategy which stops a turn whose tools keep returning the same result.
 *
 * An unbroken streak of 8 rounds in which every call carries the same name, canonical arguments
 * and result text ends the turn as a resumable checkpoint. Any different result, error or
 * different arguments reset the streak. Applies to all tools, including lookups. Registered as a
 * checkpoint strategy at the tool-round seam.
 */
class SameResultHelperStrategy {
  /**
   * Create the strategy.
   */
  constructor() {
    const self = this;
    /**
     * Owned key of this strategy in the per-turn state bag.
     *
     * @private
     * @type {string}
     */
    self._stateKey = "sameResult";
    Object.freeze(self);
  }

  /**
   * Watch the round's results for an unbroken repetition streak.
   *
   * @param {Object} context Tool-round context.
   * @return {true|undefined} True to wrap up as a resumable checkpoint, else undefined.
   */
  onToolRound(context) {
    const self = this;
    const state = stateSlice(context.getState(), self._stateKey);
    const entries = context.getEntries();
    if (!isAllSuccess(entries)) {
      state.key = undefined;
      state.count = 0;
      return undefined;
    }
    const key = entries
      .map((x) => [x.name, entryArgsKey(x), String(x.result)].join(" "))
      .sort()
      .join("\n");
    if (key === state.key) {
      state.count = (state.count === undefined ? 0 : state.count) + 1;
    } else {
      state.key = key;
      state.count = 1;
    }
    if (state.count >= SAME_RESULT_LIMIT) {
      state.count = 0;
      return true;
    }
    return undefined;
  }
}

/**
 * Helper strategy which asks the model again when its reply is empty.
 *
 * A reply with no text and no tool calls is re-asked once per turn. The wrap-up round is left
 * alone so the strategy cannot loop. Registered as a re-prompt strategy.
 */
class EmptyReplyHelperStrategy {
  /**
   * Create the strategy.
   */
  constructor() {
    const self = this;
    /**
     * Owned key of this strategy in the per-turn state bag.
     *
     * @private
     * @type {string}
     */
    self._stateKey = "emptyReply";
    Object.freeze(self);
  }

  /**
   * Observe the model's reply before any tool runs.
   *
   * @param {Object} context Model-response context.
   * @return {string|undefined} The re-prompt message, or undefined to pass through.
   */
  onModelResponse(context) {
    const self = this;
    if (context.getPlan().isFinal()) {
      return undefined;
    }
    const state = stateSlice(context.getState(), self._stateKey);
    if (state.reprompted === true) {
      return undefined;
    }
    const content = context.getContent();
    const hasText = content.getIsPresent() && content.getValue().trim() !== "";
    if (hasText || context.getToolCalls().length > 0) {
      return undefined;
    }
    state.reprompted = true;
    return EMPTY_REPLY_REPROMPT;
  }
}

/**
 * Helper strategy which recovers tool calls written into the reply text.
 *
 * A `<tool_call>{...}</tool_call>` block (or a JSON array of the same inside one block) with a
 * usable tool name is rewritten into a real tool call; the markup is stripped from the logged
 * content. Malformed JSON arguments are left in place for the argument-repair strategy or for
 * the built-in malformed-arguments path. Synthetic ids are generated since there is no provider
 * id. The wrap-up round is left alone. Registered as a rewrite strategy.
 */
class TextToolCallHelperStrategy {
  /**
   * Create the strategy.
   */
  constructor() {
    const self = this;
    /**
     * Owned key of this strategy in the per-turn state bag.
     *
     * @private
     * @type {string}
     */
    self._stateKey = "textToolCall";
    Object.freeze(self);
  }

  /**
   * Determine if one parsed block is a usable tool call description.
   *
   * @private
   * @param {*} value The parsed block.
   * @return {Object|undefined} The call-like object, or undefined when unusable.
   */
  _callLike(value) {
    if (!isPlainObject(value)) {
      return undefined;
    }
    if (typeof value.name !== "string" || value.name.trim() === "") {
      return undefined;
    }
    return value;
  }

  /**
   * Build one ToolCall from a call-like object.
   *
   * @private
   * @param {Object} value The call-like object with name and arguments.
   * @return {ToolCall} The new call with a synthetic id.
   */
  _makeCall(value) {
    const raw = value.arguments;
    let argumentsJson;
    if (typeof raw === "string") {
      argumentsJson = raw;
    } else if (raw === undefined || raw === null) {
      argumentsJson = "{}";
    } else {
      argumentsJson = JSON.stringify(raw);
    }
    return new ToolCall(helperCallCounter.next(), value.name, argumentsJson);
  }

  /**
   * Observe the model's reply before any tool runs.
   *
   * @param {Object} context Model-response context.
   * @return {Object|undefined} A rewrite object with the content and calls, or undefined.
   */
  onModelResponse(context) {
    const self = this;
    if (context.getPlan().isFinal()) {
      return undefined;
    }
    const content = context.getContent();
    if (!content.getIsPresent()) {
      return undefined;
    }
    const text = content.getValue();
    const markup = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
    const calls = context.getToolCalls();
    const recovered = [];
    const stripped = [];
    let lastIndex = 0;
    let match;
    while ((match = markup.exec(text)) !== null) {
      const block = match[1];
      let values = undefined;
      const parsed = tryParseJson(block);
      if (parsed.getIsValid()) {
        const value = parsed.getValue();
        values = Array.isArray(value) ? value : [value];
      }
      const usable = values === undefined ?
        [] :
        values.map((x) => self._callLike(x)).filter((x) => x !== undefined);
      if (usable.length === 0) {
        continue;
      }
      stripped.push(text.slice(lastIndex, match.index));
      lastIndex = match.index + match[0].length;
      for (const x of usable) {
        recovered.push(self._makeCall(x));
      }
    }
    if (recovered.length === 0) {
      return undefined;
    }
    stripped.push(text.slice(lastIndex));
    return {
      content: stripped.join("").trim(),
      toolCalls: [...calls, ...recovered],
    };
  }
}

/**
 * Helper strategy which repairs malformed JSON tool-call arguments.
 *
 * Arguments which are not valid JSON are rewritten before they enter history or execute: the
 * repair strips markdown fences, closes unbalanced brackets and braces, quotes bare object keys
 * and drops trailing commas; text which still does not parse is replaced with "{}". A call whose
 * arguments were already valid is untouched. The wrap-up round is left alone. Registered as a
 * rewrite strategy.
 */
class ArgumentRepairHelperStrategy {
  /**
   * Create the strategy.
   */
  constructor() {
    const self = this;
    Object.freeze(self);
  }

  /**
   * Attempt to repair one arguments string.
   *
   * @private
   * @param {string} raw The raw JSON text.
   * @return {string} Valid JSON text: the original if already valid, a repair, or "{}".
   */
  _repair(raw) {
    if (ArgumentRepairHelperStrategy._parses(raw)) {
      return raw;
    }
    let text = raw.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
    if (fence !== null) {
      text = fence[1].trim();
    }
    text = text.replace(/,(\s*[}\]])/g, "$1");
    text = text.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, "$1\"$2\"$3");
    text = ArgumentRepairHelperStrategy._closeOpenBrackets(text);
    if (ArgumentRepairHelperStrategy._parses(text)) {
      return text;
    }
    return "{}";
  }

  /**
   * Determine if a string is valid JSON holding an object.
   *
   * @private
   * @param {string} text The text to try.
   * @return {boolean} True when the text parses to a plain object.
   */
  static _parses(text) {
    const parsed = tryParseJson(text);
    return parsed.getIsValid() && isPlainObject(parsed.getValue());
  }

  /**
   * Close unbalanced brackets and braces at the end of the text.
   *
   * Only brackets opened outside of strings are counted; mismatched closers are left alone.
   *
   * @private
   * @param {string} text The text to balance.
   * @return {string} The text with closers appended as needed.
   */
  static _closeOpenBrackets(text) {
    let inString = false;
    let escaped = false;
    const open = [];
    for (const char of text) {
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === "\"") {
          inString = false;
        }
      } else if (char === "\"") {
        inString = true;
      } else if (char === "{" || char === "[") {
        open.push(char);
      } else if (char === "}") {
        if (open[open.length - 1] === "{") {
          open.pop();
        }
      } else if (char === "]") {
        if (open[open.length - 1] === "[") {
          open.pop();
        }
      }
    }
    let suffix = "";
    while (open.length > 0) {
      suffix += open.pop() === "{" ? "}" : "]";
    }
    return text + suffix;
  }

  /**
   * Observe the model's reply before any tool runs.
   *
   * @param {Object} context Model-response context.
   * @return {Object|undefined} A rewrite object with the repaired calls, or undefined.
   */
  onModelResponse(context) {
    const self = this;
    if (context.getPlan().isFinal()) {
      return undefined;
    }
    const calls = context.getToolCalls();
    let changed = false;
    const rewritten = calls.map((x) => {
      const repaired = self._repair(x.getArguments());
      if (repaired !== x.getArguments()) {
        changed = true;
        return new ToolCall(x.getId(), x.getName(), repaired);
      }
      return x;
    });
    return changed ? {toolCalls: rewritten} : undefined;
  }
}

/**
 * Helper strategy which asks the model again when it announces a check it never runs.
 *
 * A final answer matching a small set of "announces a verification" patterns is re-asked once
 * per turn to run the check, or to give the final answer plainly. The wrap-up round is left
 * alone. This is a heuristic; patterns are deliberately narrow to keep false positives low.
 * Registered as a re-prompt strategy.
 */
class AnnouncedCheckHelperStrategy {
  /**
   * Create the strategy.
   */
  constructor() {
    const self = this;
    /**
     * Owned key of this strategy in the per-turn state bag.
     *
     * @private
     * @type {string}
     */
    self._stateKey = "announcedCheck";
    Object.freeze(self);
  }

  /**
   * Observe the model's reply before any tool runs.
   *
   * @param {Object} context Model-response context.
   * @return {string|undefined} The re-prompt message, or undefined to pass through.
   */
  onModelResponse(context) {
    const self = this;
    if (context.getPlan().isFinal()) {
      return undefined;
    }
    if (context.getToolCalls().length > 0) {
      return undefined;
    }
    const state = stateSlice(context.getState(), self._stateKey);
    if (state.reprompted === true) {
      return undefined;
    }
    const content = context.getContent();
    if (!content.getIsPresent()) {
      return undefined;
    }
    const text = content.getValue();
    const announced = PATTERNS.some((x) => x.test(text));
    if (!announced) {
      return undefined;
    }
    state.reprompted = true;
    return ANNOUNCED_CHECK_REPROMPT;
  }
}

/** Patterns for a final answer announcing a check it never runs. */
const PATTERNS = Object.freeze([
  /\blet me (also )?(double[- ]?check|re-?check|verify)\b/i,
  /\bI('ll| will) (also )?(double[- ]?check|re-?check|verify)\b/i,
  /\bto (make sure|ensure|double[- ]?check|verify),? I('ll| will)\b/i,
  /\bI need to (check|verify|double[- ]?check)\b/i,
  /\bbefore (I )?(answer|finalize|final|respond),? I('ll| will) (check|verify|double[- ]?check)\b/i,
]);

/**
 * Helper strategy which stops a turn after consecutive rounds of failing tool calls.
 *
 * A round fails when it answered at least one call and every entry failed — built-in errors
 * and tool onError output count; a synthetic answer produced by a helper strategy counts as a
 * success. After `count` consecutive failed rounds the turn either ends as a resumable
 * checkpoint (`autoCheckpoint: true`) or rejects immediately with an error without another
 * model call (`autoCheckpoint: false`). The turn-max-tools limit wins a tie, and the streak
 * resets on any round with a success, a no-call round, a cancel or a denial. Registered as a
 * checkpoint strategy at the tool-round seam.
 */
class StopOnFailedTurnsHelperStrategy {
  /**
   * Create the strategy.
   *
   * @param {number} count Positive integer number of consecutive failed rounds.
   * @param {boolean} autoCheckpoint True for a resumable checkpoint, false to reject with an
   *     error without another model call.
   */
  constructor(count, autoCheckpoint) {
    const self = this;
    requirePositiveInteger(count, "Count");
    requireBoolean(autoCheckpoint, "Auto checkpoint");
    /**
     * Consecutive failed rounds which stop the turn.
     *
     * @private
     * @type {number}
     */
    self._count = count;
    /**
     * Whether to end as a resumable checkpoint instead of rejecting.
     *
     * @private
     * @type {boolean}
     */
    self._autoCheckpoint = autoCheckpoint;
    Object.freeze(self);
  }

  /**
   * Watch the failing streak of the round.
   *
   * @param {Object} context Tool-round context.
   * @return {boolean|Object|undefined} True to checkpoint, or an object with an error string,
   *     or undefined to keep going.
   */
  onToolRound(context) {
    const self = this;
    const entries = context.getEntries();
    if (!isAllFailure(entries)) {
      return undefined;
    }
    if (context.getBudget().failedRoundStreak < self._count) {
      return undefined;
    }
    if (self._autoCheckpoint) {
      return true;
    } else {
      return {error: makeStopOnFailedTurnsMessage(self._count)};
    }
  }
}

/**
 * Make the rejection message for the failed-turns stop.
 *
 * @param {number} count The configured number of consecutive failed rounds.
 * @return {string} The message.
 * @private
 */
function makeStopOnFailedTurnsMessage(count) {
  return `Agent stopped after ${count} consecutive rounds of failing tool calls.`;
}

/**
 * Helper strategy which adds a nudge once per streak of all-failed rounds.
 *
 * When a round fails (it answered at least one call and every entry failed) and it is the
 * first all-failed round of a streak, the strategy appends `message` as a transient user
 * message: it stays in the working conversation for the rest of the turn (and in any resumed
 * checkpoint) but is never recorded in history. Gai ships no default text — the application
 * owns the wording. Registered as an addition strategy at the tool-round seam.
 */
class AllToolFailsNudgeHelperStrategy {
  /**
   * Create the strategy.
   *
   * @param {string} message Non-empty nudge text.
   */
  constructor(message) {
    const self = this;
    requireNonEmptyString(message, "Message");
    /**
     * The nudge text to add once per streak.
     *
     * @private
     * @type {string}
     */
    self._message = message;
    Object.freeze(self);
  }

  /**
   * Add the nudge at the start of an all-failed streak.
   *
   * @param {Object} context Tool-round context.
   * @return {string|undefined} The nudge text at the start of a streak, else undefined.
   */
  onToolRound(context) {
    const self = this;
    const entries = context.getEntries();
    if (!isAllFailure(entries)) {
      return undefined;
    }
    if (context.getBudget().failedRoundStreak !== 1) {
      return undefined;
    }
    return self._message;
  }
}

/**
 * Factory which stacks the pre-provided helper strategies onto an AgentBuilder.
 *
 * Keeps the client-facing surface small: instead of importing each strategy class, the common
 * path is one HelperStore with an add method per pre-provided helper. Construction does not
 * configure the builder; each add method registers the strategy on the builder, in call order.
 * See DEVELOPING.md for the strategy contract and how to write a custom strategy with
 * AgentBuilder#getHooks.
 */
class HelperStore {
  /**
   * Create the store for one builder.
   *
   * @param {AgentBuilder} agentBuilder The builder to stack strategies onto.
   * @throws {Error} If the value is not an AgentBuilder.
   */
  constructor(agentBuilder) {
    const self = this;
    if (typeof agentBuilder !== "object" || agentBuilder === null ||
        typeof agentBuilder.getHooks !== "function") {
      throw new Error("HelperStore needs an AgentBuilder.");
    }
    /**
     * The builder strategies are stacked onto.
     *
     * @private
     * @type {AgentBuilder}
     */
    self._builder = agentBuilder;
    /**
     * The set the strategies register on.
     *
     * @private
     * @type {HookSet}
     */
    self._hooks = agentBuilder.getHooks();
    Object.freeze(self);
  }

  /**
   * Stack the repeated-lookup strategy.
   *
   * A lookup call whose arguments match an earlier successful lookup in the turn is answered
   * with a synthetic result instead of running; two skips in a turn end it as a checkpoint.
   * Tools are marked as lookups with ToolBuilder.setLookup(true) or MCP's readOnlyHint.
   *
   * @return {HelperStore} The store, for chaining.
   */
  addRepeatedLookup() {
    const self = this;
    self._hooks.addAnswerStrategy(new RepeatedLookupHelperStrategy());
    self._hooks.addCheckpointStrategy(new RepeatedLookupCheckpointStrategy());
    return self;
  }

  /**
   * Stack the same-result strategy.
   *
   * An unbroken streak of 8 rounds in which every call carries the same name, canonical
   * arguments and result text ends the turn as a checkpoint.
   *
   * @return {HelperStore} The store, for chaining.
   */
  addSameResult() {
    const self = this;
    self._hooks.addCheckpointStrategy(new SameResultHelperStrategy());
    return self;
  }

  /**
   * Stack the empty-reply strategy.
   *
   * A reply with no text and no tool calls is re-asked once per turn.
   *
   * @return {HelperStore} The store, for chaining.
   */
  addEmptyReply() {
    const self = this;
    self._hooks.addRepromptStrategy(new EmptyReplyHelperStrategy());
    return self;
  }

  /**
   * Stack the text-tool-call strategy.
   *
   * A `<tool_call>{...}</tool_call>` block with a usable tool name is rewritten into a real
   * tool call; the markup is stripped from the logged content.
   *
   * @return {HelperStore} The store, for chaining.
   */
  addTextToolCall() {
    const self = this;
    self._hooks.addRewriteStrategy(new TextToolCallHelperStrategy());
    return self;
  }

  /**
   * Stack the argument repair strategy.
   *
   * Tool-call arguments which are not valid JSON are rewritten before they enter history or
   * execute; unrepairable arguments become "{}".
   *
   * @return {HelperStore} The store, for chaining.
   */
  addArgumentRepair() {
    const self = this;
    self._hooks.addRewriteStrategy(new ArgumentRepairHelperStrategy());
    return self;
  }

  /**
   * Stack the announced-check strategy.
   *
   * A final answer announcing a check it never ran is re-asked once per turn.
   *
   * @return {HelperStore} The store, for chaining.
   */
  addAnnouncedCheck() {
    const self = this;
    self._hooks.addRepromptStrategy(new AnnouncedCheckHelperStrategy());
    return self;
  }

  /**
   * Stack the failed-turns stop strategy.
   *
   * After `count` consecutive rounds in which every call failed, the turn either ends as a
   * resumable checkpoint (`autoCheckpoint: true`) or rejects with an error (`false`). The
   * turn-max-tools limit wins a tie.
   *
   * @param {number} count Positive integer number of consecutive failed rounds.
   * @param {boolean} autoCheckpoint True for a resumable checkpoint, false to reject.
   * @return {HelperStore} The store, for chaining.
   */
  addStopOnFailedTurns(count, autoCheckpoint) {
    const self = this;
    self._hooks.addCheckpointStrategy(new StopOnFailedTurnsHelperStrategy(count, autoCheckpoint));
    return self;
  }

  /**
   * Stack the all-fails nudge strategy.
   *
   * The first all-failed round of a streak appends `message` as a transient user message,
   * never recorded in history. Gai ships no default text.
   *
   * @param {string} message Non-empty nudge text.
   * @return {HelperStore} The store, for chaining.
   */
  addAllToolFailsNudge(message) {
    const self = this;
    self._hooks.addAdditionStrategy(new AllToolFailsNudgeHelperStrategy(message));
    return self;
  }
}

export {
  AllToolFailsNudgeHelperStrategy,
  AnnouncedCheckHelperStrategy,
  ArgumentRepairHelperStrategy,
  EmptyReplyHelperStrategy,
  HelperStore,
  RepeatedLookupCheckpointStrategy,
  RepeatedLookupHelperStrategy,
  SameResultHelperStrategy,
  StopOnFailedTurnsHelperStrategy,
  TextToolCallHelperStrategy,
};
