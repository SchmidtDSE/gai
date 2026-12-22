/**
 * Helper strategies for agent turns, aimed at weaker models and experimental hosts: stackable,
 * opt-in guards registered with AgentBuilder.addHelperStrategy. Each strategy is a plain object
 * with a `modelResponse(context)` and/or a `toolRound(context)` method; hooks return nothing, a
 * directive object or an array of directive objects (processed in registration order).
 *
 * Directives understood by the agent:
 * - `{type: "rewrite", content?, toolCalls?}` replace the reply text and/or tool calls.
 * - `{type: "answer", callId, text}` answer the call with a synthetic result, without running it.
 * - `{type: "reprompt", message}` ask the model again with the message appended as a transient
 *   user message instead of running the round's calls.
 * - `{type: "inject", message}` append the message as a transient user message, without a re-ask.
 * - `{type: "checkpoint", error?}` end the turn via the wrap-up round as a resumable checkpoint;
 *   with `error` (a string), reject the turn immediately with that error instead.
 *
 * A strategy must bound itself: a strategy that re-prompts unboundedly will loop forever —
 * re-prompt rounds consume no tool budget by design. The built-ins re-prompt at most once per
 * turn each and the backstop is the caller's cancel().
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

/** Counter for synthetic call ids (frozen instances share it). */
let helperCallCounter = 0;

/**
 * Make the next synthetic call id.
 *
 * @return {string} A unique id of the form "call_helper_N".
 * @private
 */
function nextHelperCallId() {
  helperCallCounter += 1;
  return `call_helper_${helperCallCounter}`;
}

/** Skip text used when a lookup call repeats an earlier successful one. */
const LOOKUP_SKIP_TEXT = "This was already looked up above with the same arguments; " +
  "see the earlier result.";

/** Re-prompt used when the model answers with nothing at all. */
const EMPTY_REPLY_REPROMPT = "Your reply was empty and this turn cannot continue without one. " +
  "Please answer, or make a tool call.";

/** Re-prompt used when the model announces a check it never runs. */
const ANNOUNCED_CHECK_REPROMPT = "You announced a check but did not run it. Please run it now, " +
  "or give your final answer without announcing it.";

/** Suffix for the re-prompt that asks a truncated reply to continue as a final answer. */
const SAME_RESULT_LIMIT = 8;

/**
 * Canonical JSON text for a JSON value, with object keys sorted recursively.
 *
 * Used to compare calls by arguments. Returns null for values which are not JSON.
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
 * synthetic result instead of running; two such skips in a turn end it as a resumable checkpoint.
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
   * @return {Array<Object>|undefined} Directives, or undefined to pass through.
   */
  modelResponse(context) {
    const self = this;
    if (context.getPlan().isFinal()) {
      return undefined;
    }
    const state = stateSlice(context.getState(), self._stateKey);
    const successes = state.successes ?? (state.successes = {});
    let skips = state.skips ?? 0;
    const isLookup = context.getTools().isLookup;
    const directives = [];
    for (const call of context.getToolCalls()) {
      if (!isLookup(call.getName())) {
        continue;
      }
      const canon = canonicalArguments(call.getArguments());
      if (canon === null) {
        continue;
      }
      const key = `${call.getName()} ${canon}`;
      if (successes[key] === true) {
        skips += 1;
        directives.push({type: "answer", callId: call.getId(), text: LOOKUP_SKIP_TEXT});
      }
    }
    state.skips = skips;
    if (skips >= 2) {
      directives.push({type: "checkpoint"});
    }
    return directives.length > 0 ? directives : undefined;
  }

  /**
   * Record successful lookups of the round.
   *
   * @param {Object} context Tool-round context.
   * @return {undefined} Nothing to direct.
   */
  toolRound(context) {
    const self = this;
    const state = stateSlice(context.getState(), self._stateKey);
    const successes = state.successes ?? (state.successes = {});
    for (const entry of context.getEntries()) {
      if (entry.error) {
        continue;
      }
      const canon = entryArgsKey(entry);
      successes[`${entry.name} ${canon}`] = true;
    }
    return undefined;
  }
}

/**
 * Helper strategy which stops a turn whose tools keep returning the same result.
 *
 * An unbroken streak of 8 rounds in which every call carries the same name, canonical arguments
 * and result text ends the turn as a resumable checkpoint. Any different result, error or
 * different arguments reset the streak. Applies to all tools, including lookups.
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
   * @return {Object|undefined} A checkpoint directive at the limit, else undefined.
   */
  toolRound(context) {
    const self = this;
    const state = stateSlice(context.getState(), self._stateKey);
    const entries = context.getEntries();
    if (!isAllSuccess(entries)) {
      state.key = null;
      state.count = 0;
      return undefined;
    }
    const key = entries
      .map((x) => `${x.name} ${entryArgsKey(x)} ${String(x.result)}`)
      .sort()
      .join("\n");
    if (key === state.key) {
      state.count = (state.count ?? 0) + 1;
    } else {
      state.key = key;
      state.count = 1;
    }
    if (state.count >= SAME_RESULT_LIMIT) {
      state.count = 0;
      return {type: "checkpoint"};
    }
    return undefined;
  }
}

/**
 * Helper strategy which asks the model again when its reply is empty.
 *
 * A reply with no text and no tool calls is re-asked once per turn. The wrap-up round is left
 * alone so the strategy cannot loop.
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
   * @return {Object|undefined} A re-prompt directive, or undefined to pass through.
   */
  modelResponse(context) {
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
    return {type: "reprompt", message: EMPTY_REPLY_REPROMPT};
  }
}

/**
 * Helper strategy which recovers tool calls written into the reply text.
 *
 * A `<tool_call>{...}</tool_call>` block (or a JSON array of the same inside one block) with a
 * usable tool name is rewritten into a real tool call; the markup is stripped from the logged
 * content. Malformed JSON arguments are left in place for the argument-repair strategy or for
 * the built-in malformed-arguments path. Synthetic ids are generated since there is no provider
 * id. The wrap-up round is left alone.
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
   * @return {Object|null} The call-like object, or null when unusable.
   */
  _callLike(value) {
    if (!isPlainObject(value)) {
      return null;
    }
    if (typeof value.name !== "string" || value.name.trim() === "") {
      return null;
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
    const self = this;
    const raw = value.arguments;
    let argumentsJson;
    if (typeof raw === "string") {
      argumentsJson = raw;
    } else if (raw === undefined || raw === null) {
      argumentsJson = "{}";
    } else {
      argumentsJson = JSON.stringify(raw);
    }
    return new ToolCall(nextHelperCallId(), value.name, argumentsJson);
  }

  /**
   * Observe the model's reply before any tool runs.
   *
   * @param {Object} context Model-response context.
   * @return {Object|undefined} A rewrite directive, or undefined to pass through.
   */
  modelResponse(context) {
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
      let values = null;
      const parsed = tryParseJson(block);
      if (parsed.getIsValid()) {
        const value = parsed.getValue();
        if (Array.isArray(value)) {
          values = value;
        } else {
          values = [value];
        }
      }
      const usable = values === null ?
        [] :
        values.map((x) => self._callLike(x)).filter((x) => x !== null);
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
    const rewritten = stripped.join("").trim();
    return {
      type: "rewrite",
      content: rewritten,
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
 * arguments were already valid is untouched. The wrap-up round is left alone.
 */
class ArgumentRepairHelperStrategy {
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
    self._stateKey = "argumentRepair";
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
   * @return {Object|undefined} A rewrite directive, or undefined to pass through.
   */
  modelResponse(context) {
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
    return changed ? {type: "rewrite", toolCalls: rewritten} : undefined;
  }
}

/**
 * Helper strategy which asks the model again when it announces a check it never runs.
 *
 * A final answer matching a small set of "announces a verification" patterns is re-asked once per
 * turn to run the check, or to give the final answer plainly. The wrap-up round is left alone.
 * This is a heuristic; patterns are deliberately narrow to keep false positives low.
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
    /**
     * Patterns matching a final answer that announces a verification without running it.
     *
     * @private
     * @type {Array<RegExp>}
     */
    self._patterns = PATTERNS;
    Object.freeze(self);
  }

  /**
   * Observe the model's reply before any tool runs.
   *
   * @param {Object} context Model-response context.
   * @return {Object|undefined} A re-prompt directive, or undefined to pass through.
   */
  modelResponse(context) {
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
    const announced = self._patterns.some((x) => x.test(text));
    if (!announced) {
      return undefined;
    }
    state.reprompted = true;
    return {type: "reprompt", message: ANNOUNCED_CHECK_REPROMPT};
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
 * A round fails when it answered at least one call and every entry failed — built-in errors and
 * tool onError output count; a synthetic answer produced by a helper strategy counts as a
 * success. After `count` consecutive failed rounds the turn either ends as a resumable checkpoint
 * (`autoCheckpoint: true`) or rejects immediately with an error (`autoCheckpoint: false`). The
 * turn-max-tools limit wins a tie, and the streak resets on any round with a success, a no-call
 * round, a cancel or a denial.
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
   * @return {Object|undefined} A checkpoint directive at the limit, else undefined.
   */
  toolRound(context) {
    const self = this;
    const entries = context.getEntries();
    if (!isAllFailure(entries)) {
      return undefined;
    }
    if (context.getBudget().failedRoundStreak < self._count) {
      return undefined;
    }
    if (self._autoCheckpoint) {
      return {type: "checkpoint"};
    } else {
      return {type: "checkpoint", error: makeStopOnFailedTurnsMessage(self._count)};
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
 * Helper strategy which injects a nudge once per streak of all-failed rounds.
 *
 * When a round fails (it answered at least one call and every entry failed) and it is the first
 * all-failed round of a streak, the strategy appends `message` as a transient user message: it
 * stays in the working conversation for the rest of the turn (and in any resumed checkpoint) but
 * is never recorded in history. Gai ships no default text — the application owns the wording.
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
     * The nudge text to inject once per streak.
     *
     * @private
     * @type {string}
     */
    self._message = message;
    Object.freeze(self);
  }

  /**
   * Inject the nudge at the start of an all-failed streak.
   *
   * @param {Object} context Tool-round context.
   * @return {Object|undefined} An inject directive at the start of a streak, else undefined.
   */
  toolRound(context) {
    const self = this;
    const entries = context.getEntries();
    if (!isAllFailure(entries)) {
      return undefined;
    }
    if (context.getBudget().failedRoundStreak !== 1) {
      return undefined;
    }
    return {type: "inject", message: self._message};
  }
}

/**
 * Factory which stacks the pre-provided helper strategies onto an AgentBuilder.
 *
 * Keeps the client-facing surface small: instead of importing each strategy class, the common
 * path is one HelperStore with an add method per pre-provided helper. Construction does not
 * configure the builder; each add method registers the strategy on the builder, in call order.
 * Ordering is the caller's responsibility; the recommended stack is repair (argument repair,
 * text-call recovery) → detect (all-fails nudge, empty reply, announced check, lookup skip,
 * same-result streak) → stop (failed-turns stop). See DEVELOPING.md for the strategy contract
 * and how to write a custom strategy for the builder's addHelperStrategy.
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
        typeof agentBuilder.addHelperStrategy !== "function") {
      throw new Error("HelperStore needs an AgentBuilder.");
    }
    /**
     * The builder strategies are stacked onto.
     *
     * @private
     * @type {AgentBuilder}
     */
    self._builder = agentBuilder;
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
    self._builder.addHelperStrategy(new RepeatedLookupHelperStrategy());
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
    self._builder.addHelperStrategy(new SameResultHelperStrategy());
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
    self._builder.addHelperStrategy(new EmptyReplyHelperStrategy());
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
    self._builder.addHelperStrategy(new TextToolCallHelperStrategy());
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
    self._builder.addHelperStrategy(new ArgumentRepairHelperStrategy());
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
    self._builder.addHelperStrategy(new AnnouncedCheckHelperStrategy());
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
    self._builder.addHelperStrategy(new StopOnFailedTurnsHelperStrategy(count, autoCheckpoint));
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
    self._builder.addHelperStrategy(new AllToolFailsNudgeHelperStrategy(message));
    return self;
  }
}

export {
  AllToolFailsNudgeHelperStrategy,
  AnnouncedCheckHelperStrategy,
  ArgumentRepairHelperStrategy,
  EmptyReplyHelperStrategy,
  HelperStore,
  RepeatedLookupHelperStrategy,
  SameResultHelperStrategy,
  StopOnFailedTurnsHelperStrategy,
  TextToolCallHelperStrategy,
};
