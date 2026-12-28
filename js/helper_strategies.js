/**
 * Helper strategies for agent turns, aimed at weaker models and experimental hosts.
 *
 * Each strategy is a plain object implementing both seams of the agent's helper layer:
 * - `onModelResponse(context)`, run after the reply is parsed and before anything is logged,
 *   before any tool runs and before the wrap-up logic;
 * - `onToolRound(context)`, run after each round in which
 *   at least one call was answered, before the turn's next step is decided.
 *
 * A strategy which does not care about a seam implements the callback as an empty function
 * returning an empty array.
 *
 * The context carries `getContent()`, `getToolCalls()`, `getFinishReason()`, `getPlan()`,
 * `getRound()`, `getBudget()`, `getTools()` (model-response only) and `getClientScratchpad()`.
 * `getClientScratchpad()` is a fresh, mutable `Map` per turn, shared by every strategy of the
 * turn and never sent to the remote endpoint; key your own entries in it and delete nothing.
 *
 * Strategies never mutate the loop; they return an array of the narrow shapes documented
 * per seam (possibly empty). The phase order at the model-response seam is
 * repair -> answer -> reprompt -> addition -> checkpoint and at the
 * tool-round seam addition -> checkpoint. A strategy which throws or returns an invalid value
 * fails the turn with a descriptive error. A strategy must bound itself: re-prompting
 * unboundedly loops forever — re-prompt rounds consume no tool budget by design. The built-ins
 * re-prompt at most once per turn each; the backstop is the caller's `cancel()`.
 *
 * @license BSD, see LICENSE.md.
 */

import {AnswerValue, CheckpointValue, RewriteValue} from "./helper_infra.js";
import {makeEmpty, makeOptionalOf} from "./support.js";
import {ToolCall} from "./tool.js";
import {
  canonicalJson,
  getCanonicalArguments,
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

/**
 * Nudge used when a round's tool calls all failed.
 *
 * Adaptation of the nudge GLEN ships for its repeated-failure short-circuit (glen#313):
 * the original interpolated the failing round's error text; gai's nudge is static, so the
 * error-specific clause is dropped and the wording kept otherwise.
 */
const ALL_TOOL_FAILS_NUDGE = "That tool call just failed with the same error as the previous " +
  "attempt. Repeating the identical call will not help. Call it differently, use a different " +
  "tool, or reply to the user in plain text explaining the problem.";

/** Unbroken rounds of identical (call, result) after which the same-result strategy stops. */
const SAME_RESULT_LIMIT = 8;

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
 * Get the scratchpad slice owned by one strategy, creating it if absent.
 *
 * @param {Map<string, *>} scratchpad The per-turn client scratchpad.
 * @param {string} key Owned key of this strategy.
 * @param {function(): Object} makeState Make the slice to store under the key.
 * @return {Object} The strategy's slice, created fresh if absent.
 * @private
 */
function ownedScratchpadSlice(scratchpad, key, makeState) {
  let slice = scratchpad.get(key);
  if (slice === undefined) {
    slice = makeState();
    scratchpad.set(key, slice);
  }
  return slice;
}

/**
 * Per-turn state of the repeated-lookup pair, shared by the answer strategy and the
 * checkpoint strategy registered with it.
 *
 * Holds the keys of the lookups which succeeded earlier in the turn (a `Map`, since the
 * key space is open) and how many lookups were answered with the synthetic skip so far.
 *
 * @private
 */
class RepeatedLookupHelperStrategyState {
  /**
   * Create the empty per-turn state.
   */
  constructor() {
    const self = this;
    /**
     * Successful lookup keys seen this turn.
     *
     * @private
     * @type {Map<string, boolean>}
     */
    self._successes = new Map();
    /**
     * Number of lookups answered with the synthetic skip this turn.
     *
     * @private
     * @type {number}
     */
    self._numSkips = 0;
  }

  /**
   * Determine if an identical lookup succeeded earlier this turn.
   *
   * @param {string} key The lookup key.
   * @return {boolean} True if a success was recorded for the key.
   */
  getSucceeded(key) {
    const self = this;
    return self._successes.get(key) === true;
  }

  /**
   * Record a successful lookup of the key.
   *
   * @param {string} key The lookup key.
   */
  setSucceeded(key) {
    const self = this;
    self._successes.set(key, true);
  }

  /**
   * Get the number of lookups skipped as repeats this turn.
   *
   * @return {number} The number of skipped lookups.
   */
  getNumSkips() {
    const self = this;
    return self._numSkips;
  }

  /**
   * Add skips to the count for this turn.
   *
   * @param {number} count Number of skips to add.
   */
  addNumSkips(count) {
    const self = this;
    self._numSkips += count;
  }
}

/**
 * Per-turn state of the empty-reply strategy.
 *
 * @private
 */
class EmptyReplyHelperStrategyState {
  /**
   * Create the empty per-turn state.
   */
  constructor() {
    const self = this;
    /**
     * Whether the empty reply was already re-asked this turn.
     *
     * @private
     * @type {boolean}
     */
    self._reprompted = false;
  }

  /**
   * Determine if the empty reply was already re-asked this turn.
   *
   * @return {boolean} True if the model was already re-asked this turn.
   */
  getReprompted() {
    const self = this;
    return self._reprompted;
  }

  /**
   * Set whether the empty reply was already re-asked this turn.
   *
   * @param {boolean} reprompted True once the model was re-asked.
   */
  setReprompted(reprompted) {
    const self = this;
    self._reprompted = reprompted;
  }
}

/**
 * Per-turn state of the announced-check strategy.
 *
 * @private
 */
class AnnouncedCheckHelperStrategyState {
  /**
   * Create the empty per-turn state.
   */
  constructor() {
    const self = this;
    /**
     * Whether the announced check was already re-asked this turn.
     *
     * @private
     * @type {boolean}
     */
    self._reprompted = false;
  }

  /**
   * Determine if the announced check was already re-asked this turn.
   *
   * @return {boolean} True if the model was already re-asked this turn.
   */
  getReprompted() {
    const self = this;
    return self._reprompted;
  }

  /**
   * Set whether the announced check was already re-asked this turn.
   *
   * @param {boolean} reprompted True once the model was re-asked.
   */
  setReprompted(reprompted) {
    const self = this;
    self._reprompted = reprompted;
  }
}

/**
 * Per-turn state of the same-result strategy.
 *
 * @private
 */
class SameResultHelperStrategyState {
  /**
   * Create the empty per-turn state.
   */
  constructor() {
    const self = this;
    /**
     * Round signature of the current streak, if any.
     *
     * @private
     * @type {string|undefined}
     */
    self._key = undefined;
    /**
     * Number of consecutive rounds with the current signature.
     *
     * @private
     * @type {number}
     */
    self._count = 0;
  }

  /**
   * Get the round signature of the current streak.
   *
   * @return {string|undefined} The signature, or undefined when no streak is active.
   */
  getKey() {
    const self = this;
    return self._key;
  }

  /**
   * Set the round signature of the current streak.
   *
   * @param {string|undefined} key The signature, or undefined to clear it.
   */
  setKey(key) {
    const self = this;
    self._key = key;
  }

  /**
   * Get the number of consecutive rounds with the current signature.
   *
   * @return {number} The streak length, 0 for no streak.
   */
  getCount() {
    const self = this;
    return self._count;
  }

  /**
   * Set the number of consecutive rounds with the current signature.
   *
   * @param {number} count The streak length.
   */
  setCount(count) {
    const self = this;
    self._count = count;
  }

  /**
   * Forget the current streak.
   */
  reset() {
    const self = this;
    self._key = undefined;
    self._count = 0;
  }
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
 * A lookup is a tool marked with ToolBuilder.setReadOnly(true) (or through MCP's readOnlyHint).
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
     * Owned key of this strategy in the per-turn client scratchpad.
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
   * @return {Array<AnswerValue>} Answer values for the repeated calls.
   */
  onModelResponse(context) {
    const self = this;
    if (context.getPlan().isFinal()) {
      return [];
    }
    const state = ownedScratchpadSlice(
      context.getClientScratchpad(), self._stateKey, () => new RepeatedLookupHelperStrategyState());
    const isReadOnly = context.getTools().isReadOnly;
    const answers = context.getToolCalls().map((call) => {
      if (!isReadOnly(call.getName())) {
        return makeEmpty();
      }
      const canonical = getCanonicalArguments(call.getArguments());
      if (canonical === null) {
        return makeEmpty();
      }
      const key = [call.getName(), canonical].join(" ");
      if (!state.getSucceeded(key)) {
        return makeEmpty();
      }
      return makeOptionalOf(new AnswerValue(call.getId(), LOOKUP_SKIP_TEXT));
    });
    const skips = answers.filter((x) => x.getIsPresent());
    state.addNumSkips(skips.length);
    return skips.map((x) => x.getValue());
  }

  /**
   * Stay silent at the tool-round seam.
   *
   * @return {Array<*>} An empty array.
   */
  onToolRound() {
    return [];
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
     * Owned key of this strategy in the per-turn client scratchpad.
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
   * @return {Array<CheckpointValue>} A checkpoint value to wrap up as a resumable checkpoint,
   *     or an empty array to keep going.
   */
  onModelResponse(context) {
    const self = this;
    const state = ownedScratchpadSlice(
      context.getClientScratchpad(), self._stateKey, () => new RepeatedLookupHelperStrategyState());
    if (state.getNumSkips() >= 2) {
      return [new CheckpointValue()];
    }
    return [];
  }

  /**
   * Record successful lookups of the round.
   *
   * @param {Object} context Tool-round context.
   * @return {Array<*>} An empty array.
   */
  onToolRound(context) {
    const self = this;
    const state = ownedScratchpadSlice(
      context.getClientScratchpad(), self._stateKey, () => new RepeatedLookupHelperStrategyState());
    context.getEntries()
      .filter((x) => !x.error)
      .forEach((x) => {
        const canonical = entryArgsKey(x);
        state.setSucceeded([x.name, canonical].join(" "));
      });
    return [];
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
     * Owned key of this strategy in the per-turn client scratchpad.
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
   * @return {Array<CheckpointValue>} A checkpoint value to wrap up as a resumable checkpoint,
   *     or an empty array to keep going.
   */
  onToolRound(context) {
    const self = this;
    const state = ownedScratchpadSlice(
      context.getClientScratchpad(), self._stateKey, () => new SameResultHelperStrategyState());
    const entries = context.getEntries();
    if (!isAllSuccess(entries)) {
      state.reset();
      return [];
    }
    const key = entries
      .map((x) => [x.name, entryArgsKey(x), String(x.result)].join(" "))
      .sort()
      .join("\n");
    if (key === state.getKey()) {
      state.setCount(state.getCount() + 1);
    } else {
      state.setKey(key);
      state.setCount(1);
    }
    if (state.getCount() >= SAME_RESULT_LIMIT) {
      state.reset();
      return [new CheckpointValue()];
    }
    return [];
  }

  /**
   * Stay silent at the model-response seam.
   *
   * @return {Array<*>} An empty array.
   */
  onModelResponse() {
    return [];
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
     * Owned key of this strategy in the per-turn client scratchpad.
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
   * @return {Array<string>} The re-prompt message, or an empty array to pass through.
   */
  onModelResponse(context) {
    const self = this;
    if (context.getPlan().isFinal()) {
      return [];
    }
    const state = ownedScratchpadSlice(
      context.getClientScratchpad(), self._stateKey, () => new EmptyReplyHelperStrategyState());
    if (state.getReprompted()) {
      return [];
    }
    const content = context.getContent();
    const hasText = content.getIsPresent() && content.getValue().trim() !== "";
    if (hasText || context.getToolCalls().length > 0) {
      return [];
    }
    state.setReprompted(true);
    return [EMPTY_REPLY_REPROMPT];
  }

  /**
   * Stay silent at the tool-round seam.
   *
   * @return {Array<*>} An empty array.
   */
  onToolRound() {
    return [];
  }
}

/** States of the text-tool-call extraction automaton. */
const STATE_TEXT_TOOL_CALL_SEEK = 0;
const STATE_TEXT_TOOL_CALL_DONE = 1;

/** Start of the error for an unrecognized text-tool-call automaton state. */
const UNKNOWN_TEXT_TOOL_CALL_STATE = "Unknown text-tool-call automaton state: ";

/**
 * Determine if one parsed block is a usable tool call description.
 *
 * @private
 * @param {*} value The parsed block.
 * @return {Object|undefined} The call-like object, or undefined when unusable.
 */
function callLikeFromValue(value) {
  if (!isPlainObject(value)) {
    return undefined;
  }
  if (typeof value.name !== "string" || value.name.trim() === "") {
    return undefined;
  }
  return value;
}

/**
 * Determine the usable tool call descriptions inside one markup block.
 *
 * @private
 * @param {string} block The text inside one `<tool_call>` block.
 * @return {Array<Object>} The usable call-like objects, possibly empty.
 */
function usableCallsFromBlock(block) {
  const parsed = tryParseJson(block);
  if (!parsed.getIsValid()) {
    return [];
  }
  const value = parsed.getValue();
  const values = Array.isArray(value) ? value : [value];
  return values.map(callLikeFromValue).filter((x) => x !== undefined);
}

/**
 * Build one ToolCall from a call-like object.
 *
 * @private
 * @param {Object} value The call-like object with name and arguments.
 * @return {ToolCall} The new call with a synthetic id.
 */
function makeCallFromLike(value) {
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
 * Automaton which walks the reply text and splits out usable `<tool_call>` blocks.
 *
 * Mirrors `RoundProcessor` in the agent: states, a handler per state and a run loop. The SEEK
 * state matches the next block when there is one, recording it when it is usable, and the
 * automaton settles to DONE when the text is scanned. Unusable blocks are left in the text.
 *
 * @private
 */
class TextToolCallAutomaton {
  /**
   * @param {string} text The reply text to scan.
   */
  constructor(text) {
    const self = this;
    /**
     * The reply text being scanned.
     *
     * @private
     * @type {string}
     */
    self._text = text;
    /**
     * The markup matcher, kept across SEEK steps.
     *
     * @private
     * @type {RegExp}
     */
    self._markup = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
    /**
     * The tool calls recovered from the text, in text order.
     *
     * @private
     * @type {Array<ToolCall>}
     */
    self._recovered = [];
    /**
     * The text segments outside recovered blocks, in order of the blocks.
     *
     * @private
     * @type {Array<string>}
     */
    self._stripped = [];
    /**
     * Index past the last recovered block.
     *
     * @private
     * @type {number}
     */
    self._lastIndex = 0;
    /**
     * Current state of the automaton.
     *
     * @private
     * @type {number}
     */
    self._automaton_state = STATE_TEXT_TOOL_CALL_SEEK;
    /**
     * Handler per state.
     *
     * @private
     * @type {Object<number, function(): number>}
     */
    self._handlers = {
      [STATE_TEXT_TOOL_CALL_SEEK]: () => self._processSeek(),
    };
  }

  /**
   * Determine if the automaton has settled.
   *
   * @return {boolean} True if the text has been fully scanned.
   */
  getIsDone() {
    const self = this;
    return self._automaton_state === STATE_TEXT_TOOL_CALL_DONE;
  }

  /**
   * Run the automaton until the text is scanned.
   *
   * @return {void}
   */
  run() {
    const self = this;
    while (!self.getIsDone()) {
      const handler = self._handlers[self._automaton_state];
      if (handler === undefined) {
        const error = [UNKNOWN_TEXT_TOOL_CALL_STATE, self._automaton_state, "."].join("");
        throw new Error(error);
      }
      self._automaton_state = handler();
    }
  }

  /**
   * Match the next block, recording it when usable.
   *
   * @private
   * @return {number} The next state.
   */
  _processSeek() {
    const self = this;
    const match = self._markup.exec(self._text);
    if (match === null) {
      if (self._recovered.length > 0) {
        self._stripped.push(self._text.slice(self._lastIndex));
      }
      return STATE_TEXT_TOOL_CALL_DONE;
    }
    const usable = usableCallsFromBlock(match[1]);
    if (usable.length === 0) {
      return STATE_TEXT_TOOL_CALL_SEEK;
    }
    self._stripped.push(self._text.slice(self._lastIndex, match.index));
    self._lastIndex = match.index + match[0].length;
    for (const x of usable) {
      self._recovered.push(makeCallFromLike(x));
    }
    return STATE_TEXT_TOOL_CALL_SEEK;
  }

  /**
   * Get the tool calls recovered from the text.
   *
   * @return {Array<ToolCall>} The recovered calls, in text order.
   */
  getRecovered() {
    const self = this;
    return self._recovered.slice();
  }

  /**
   * Get the text with the recovered blocks' markup stripped out.
   *
   * @return {string} The stripped text, trimmed.
   */
  getText() {
    const self = this;
    return self._stripped.join("").trim();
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
    Object.freeze(self);
  }

  /**
   * Observe the model's reply before any tool runs.
   *
   * @param {Object} context Model-response context.
   * @return {Array<RewriteValue>} A rewrite value with the content and calls, or an empty array.
   */
  onModelResponse(context) {
    const self = this;
    if (context.getPlan().isFinal()) {
      return [];
    }
    const content = context.getContent();
    if (!content.getIsPresent()) {
      return [];
    }
    const text = content.getValue();
    const automaton = new TextToolCallAutomaton(text);
    automaton.run();
    const recovered = automaton.getRecovered();
    if (recovered.length === 0) {
      return [];
    }
    const calls = context.getToolCalls();
    return [new RewriteValue(
      makeOptionalOf(automaton.getText()),
      makeOptionalOf([...calls, ...recovered]),
    )];
  }

  /**
   * Stay silent at the tool-round seam.
   *
   * @return {Array<*>} An empty array.
   */
  onToolRound() {
    return [];
  }
}

/** States of the bracket-closing automaton. */
const STATE_BRACKET_OUTSIDE = 0;
const STATE_BRACKET_IN_STRING = 1;
const STATE_BRACKET_ESCAPED = 2;

/** Start of the error for an unrecognized bracket-closing automaton state. */
const UNKNOWN_BRACKET_STATE = "Unknown bracket-closing automaton state: ";

/**
 * Automaton which tracks open brackets and braces in JSON text.
 *
 * Mirrors `RoundProcessor` in the agent: states, a handler per state and a run loop over the
 * characters of the text. Strings and escapes are tracked so brackets inside them do not count;
 * mismatched closers are left alone.
 *
 * @private
 */
class CloseOpenBracketsAutomaton {
  /**
   * @param {string} text The JSON text to scan.
   */
  constructor(text) {
    const self = this;
    /**
     * The text being scanned.
     *
     * @private
     * @type {string}
     */
    self._text = text;
    /**
     * Index of the next character to scan.
     *
     * @private
     * @type {number}
     */
    self._index = 0;
    /**
     * The brackets and braces opened so far and not yet closed, in open order.
     *
     * @private
     * @type {Array<string>}
     */
    self._open = [];
    /**
     * Current state of the automaton.
     *
     * @private
     * @type {number}
     */
    self._automaton_state = STATE_BRACKET_OUTSIDE;
    /**
     * Handler per state.
     *
     * @private
     * @type {Object<number, function(): number>}
     */
    self._handlers = {
      [STATE_BRACKET_OUTSIDE]: () => self._processOutside(),
      [STATE_BRACKET_IN_STRING]: () => self._processInString(),
      [STATE_BRACKET_ESCAPED]: () => self._processEscaped(),
    };
  }

  /**
   * Determine if the automaton has settled.
   *
   * @return {boolean} True if the text has been fully scanned.
   */
  getIsDone() {
    const self = this;
    return self._index >= self._text.length;
  }

  /**
   * Run the automaton until the text is scanned.
   *
   * @return {void}
   */
  run() {
    const self = this;
    while (!self.getIsDone()) {
      const handler = self._handlers[self._automaton_state];
      if (handler === undefined) {
        const error = [UNKNOWN_BRACKET_STATE, self._automaton_state, "."].join("");
        throw new Error(error);
      }
      self._automaton_state = handler();
    }
  }

  /**
   * Get the brackets and braces left open at the end of the text.
   *
   * @return {Array<string>} The open brackets, in open order.
   */
  getOpen() {
    const self = this;
    return self._open.slice();
  }

  /**
   * Scan one character outside of strings.
   *
   * @private
   * @return {number} The next state.
   */
  _processOutside() {
    const self = this;
    const char = self._text[self._index];
    self._index += 1;
    if (char === "\"") {
      return STATE_BRACKET_IN_STRING;
    } else if (char === "{" || char === "[") {
      self._open.push(char);
      return STATE_BRACKET_OUTSIDE;
    } else if (char === "}") {
      if (self._open[self._open.length - 1] === "{") {
        self._open.pop();
      }
      return STATE_BRACKET_OUTSIDE;
    } else if (char === "]") {
      if (self._open[self._open.length - 1] === "[") {
        self._open.pop();
      }
      return STATE_BRACKET_OUTSIDE;
    } else {
      return STATE_BRACKET_OUTSIDE;
    }
  }

  /**
   * Scan one character inside a string.
   *
   * @private
   * @return {number} The next state.
   */
  _processInString() {
    const self = this;
    const char = self._text[self._index];
    self._index += 1;
    if (char === "\\") {
      return STATE_BRACKET_ESCAPED;
    } else if (char === "\"") {
      return STATE_BRACKET_OUTSIDE;
    } else {
      return STATE_BRACKET_IN_STRING;
    }
  }

  /**
   * Scan one escaped character inside a string.
   *
   * @private
   * @return {number} The next state.
   */
  _processEscaped() {
    const self = this;
    self._index += 1;
    return STATE_BRACKET_IN_STRING;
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
    const self = this;
    if (self._parses(raw)) {
      return raw;
    }
    let text = raw.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
    if (fence !== null) {
      text = fence[1].trim();
    }
    text = text.replace(/,(\s*[}\]])/g, "$1");
    text = text.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, "$1\"$2\"$3");
    text = self._closeOpenBrackets(text);
    if (self._parses(text)) {
      return text;
    }
    return "{}";
  }

  /**
   * Determine if a string is valid JSON holding an object.
   *
   * @private
   * @param {string} text The text to try.
   * @return {boolean} True when the text parses to an object.
   */
  _parses(text) {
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
  _closeOpenBrackets(text) {
    const automaton = new CloseOpenBracketsAutomaton(text);
    automaton.run();
    const open = automaton.getOpen();
    let suffix = "";
    while (open.length > 0) {
      const top = open.pop();
      if (top === "{") {
        suffix += "}";
      } else {
        suffix += "]";
      }
    }
    return text + suffix;
  }

  /**
   * Observe the model's reply before any tool runs.
   *
   * @param {Object} context Model-response context.
   * @return {Array<RewriteValue>} A rewrite value with the repaired calls, or an empty array.
   */
  onModelResponse(context) {
    const self = this;
    if (context.getPlan().isFinal()) {
      return [];
    }
    const calls = context.getToolCalls();
    let changed = false;
    const rewritten = calls.map((x) => {
      const repaired = self._repair(x.getArguments());
      if (repaired !== x.getArguments()) {
        changed = true;
        return new ToolCall(x.getId(), x.getName(), repaired);
      } else {
        return x;
      }
    });
    if (!changed) {
      return [];
    }
    return [new RewriteValue(makeEmpty(), makeOptionalOf(rewritten))];
  }

  /**
   * Stay silent at the tool-round seam.
   *
   * @return {Array<*>} An empty array.
   */
  onToolRound() {
    return [];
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
     * Owned key of this strategy in the per-turn client scratchpad.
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
   * @return {Array<string>} The re-prompt message, or an empty array to pass through.
   */
  onModelResponse(context) {
    const self = this;
    if (context.getPlan().isFinal()) {
      return [];
    }
    if (context.getToolCalls().length > 0) {
      return [];
    }
    const state = ownedScratchpadSlice(
      context.getClientScratchpad(), self._stateKey,
      () => new AnnouncedCheckHelperStrategyState());
    if (state.getReprompted()) {
      return [];
    }
    const content = context.getContent();
    if (!content.getIsPresent()) {
      return [];
    }
    const text = content.getValue();
    const announced = PATTERNS.some((x) => x.test(text));
    if (!announced) {
      return [];
    }
    state.setReprompted(true);
    return [ANNOUNCED_CHECK_REPROMPT];
  }

  /**
   * Stay silent at the tool-round seam.
   *
   * @return {Array<*>} An empty array.
   */
  onToolRound() {
    return [];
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
   * @return {Array<boolean|Object>} True in an array to checkpoint, or an object with an error
   *     string in an array, or an empty array to keep going.
   */
  onToolRound(context) {
    const self = this;
    const entries = context.getEntries();
    if (!isAllFailure(entries)) {
      return [];
    }
    if (context.getBudget().getFailedRoundStreak() < self._count) {
      return [];
    }
    if (self._autoCheckpoint) {
      return [new CheckpointValue()];
    } else {
      const message = makeStopOnFailedTurnsMessage(self._count);
      return [new CheckpointValue(makeOptionalOf(message))];
    }
  }

  /**
   * Stay silent at the model-response seam.
   *
   * @return {Array<*>} An empty array.
   */
  onModelResponse() {
    return [];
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
   * @return {Array<string>} The nudge text at the start of a streak, else an empty array.
   */
  onToolRound(context) {
    const self = this;
    const entries = context.getEntries();
    if (!isAllFailure(entries)) {
      return [];
    }
    if (context.getBudget().getFailedRoundStreak() !== 1) {
      return [];
    }
    return [self._message];
  }

  /**
   * Stay silent at the model-response seam.
   *
   * @return {Array<*>} An empty array.
   */
  onModelResponse() {
    return [];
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
   * Tools are marked as lookups with ToolBuilder.setReadOnly(true) or MCP's readOnlyHint.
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

  /**
   * Stack every pre-provided helper.
   *
   * Registers `addArgumentRepair()`, `addTextToolCall()`, `addEmptyReply()`,
   * `addAnnouncedCheck()`, `addRepeatedLookup()`, `addSameResult()`,
   * `addAllToolFailsNudge(ALL_TOOL_FAILS_NUDGE)` and `addStopOnFailedTurns(count,
   * autoCheckpoint)`, in call order (repair -> detect -> stop). The nudge and the stop match
   * the defaults of GLEN's repeated-failure short-circuit (glen#313): a nudge once the streak
   * starts, a resumable checkpoint after two consecutive all-failed rounds. Pass `count` and
   * `autoCheckpoint` to override the stop; the nudge text is fixed.
   *
   * @param {number} count Positive integer number of consecutive all-failed rounds which stop
   *     the turn. Defaults to 2, matching GLEN's repeated-failure short-circuit.
   * @param {boolean} autoCheckpoint True for a resumable checkpoint (GLEN's behavior), false to
   *     reject the turn with an error. Defaults to true.
   * @return {HelperStore} The store, for chaining.
   * @throws {Error} If the count is not a positive integer or the auto checkpoint is not a
   *     boolean.
   */
  addAll(count = 2, autoCheckpoint = true) {
    const self = this;
    requirePositiveInteger(count, "Count");
    requireBoolean(autoCheckpoint, "Auto checkpoint");
    self.addArgumentRepair()
      .addTextToolCall()
      .addEmptyReply()
      .addAnnouncedCheck()
      .addRepeatedLookup()
      .addSameResult()
      .addAllToolFailsNudge(ALL_TOOL_FAILS_NUDGE)
      .addStopOnFailedTurns(count, autoCheckpoint);
    return self;
  }
}

export {
  AllToolFailsNudgeHelperStrategy,
  AnnouncedCheckHelperStrategy,
  ArgumentRepairHelperStrategy,
  EmptyReplyHelperStrategy,
  EmptyReplyHelperStrategyState,
  AnnouncedCheckHelperStrategyState,
  HelperStore,
  RepeatedLookupCheckpointStrategy,
  RepeatedLookupHelperStrategy,
  RepeatedLookupHelperStrategyState,
  SameResultHelperStrategy,
  SameResultHelperStrategyState,
  StopOnFailedTurnsHelperStrategy,
  TextToolCallHelperStrategy,
};
