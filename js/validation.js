/**
 * Argument validation helpers. Every helper throws an Error naming the offending parameter.
 *
 * @license BSD, see LICENSE.md.
 */

import {Optional, makeEmpty, makeOptionalOf} from "./support.js";

/**
 * Check that a value is a non-empty string.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireNonEmptyString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} must be a non-empty string.`);
  }
}

/**
 * Check that a value is a string, which may be empty.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireString(value, name) {
  if (typeof value !== "string") {
    throw new Error(`${name} must be a string.`);
  }
}

/**
 * Get a value unless it is null or undefined, in which case a default is returned.
 *
 * @example
 * getIfNoneOrDefault(null, "none");  // "none"
 * getIfNoneOrDefault(undefined, "none");  // "none"
 * getIfNoneOrDefault("", "none");  // ""
 *
 * @param {*} value The value to check.
 * @param {*} defaultValue What to return if the value is null or undefined.
 * @return {*} The value if it is neither null nor undefined or the default value otherwise.
  *
  * @private
 */
function getIfNoneOrDefault(value, defaultValue) {
  if (value === null || value === undefined) {
    return defaultValue;
  } else {
    return value;
  }
}

/**
 * Get a value if it is a string, or a default otherwise.
 *
 * @example
 * getStringOrDefault("abc", "none");  // "abc"
 * getStringOrDefault(5, "none");  // "none"
 * getStringOrDefault("  ", "none", false);  // "none"
 *
 * @param {*} target The value to check.
 * @param {*} defaultValue What to return if the value is not an acceptable string.
 * @param {boolean=} emptyAllowed If false, a string empty after trimming is not acceptable.
 *     Defaults to true.
 * @return {*} The target if it is an acceptable string or the default value otherwise.
  *
  * @private
 */
function getStringOrDefault(target, defaultValue, emptyAllowed) {
  const safeEmptyAllowed = emptyAllowed === undefined ? true : emptyAllowed;
  if (typeof target !== "string") {
    return defaultValue;
  } else if (!safeEmptyAllowed && target.trim() === "") {
    return defaultValue;
  } else {
    return target;
  }
}

/**
 * Get a value if it is an array, or a default otherwise.
 *
 * @example
 * getArrayOrDefault([1, 2], []);  // [1, 2]
 * getArrayOrDefault("abc", []);  // []
 * getArrayOrDefault(undefined, null);  // null
 *
 * @param {*} target The value to check.
 * @param {*} defaultValue What to return if the target is not an array.
 * @return {*} The target if it is an array or the default value otherwise.
  *
  * @private
 */
function getArrayOrDefault(target, defaultValue) {
  if (Array.isArray(target)) {
    return target;
  } else {
    return defaultValue;
  }
}

/**
 * Get a value as a string, serializing objects as JSON.
 *
 * Strings are returned unchanged, non-null objects (including arrays) are serialized with
 * JSON.stringify, and anything else yields an empty string.
 *
 * @example
 * getAsString("abc");  // "abc"
 * getAsString({a: 1});  // "{\"a\":1}"
 * getAsString(5);  // ""
 *
 * @param {*} value The value to convert.
 * @return {string} The value as a string or an empty string if it has no string form.
  *
  * @private
 */
function getAsString(value) {
  if (isObject(value)) {
    return JSON.stringify(value);
  } else {
    return getStringOrDefault(value, "");
  }
}

/**
 * Check that a value is an array.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireArray(value, name) {
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be an array.`);
  }
}

/**
 * Check that a value is a boolean.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireBoolean(value, name) {
  if (typeof value !== "boolean") {
    throw new Error(`${name} must be a boolean.`);
  }
}

/**
 * Check that a value is an integer.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireInteger(value, name) {
  if (!Number.isInteger(value)) {
    throw new Error(`${name} must be an integer.`);
  }
}

/**
 * Check that a value is a positive integer.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requirePositiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
}

/**
 * Check that a value is a finite number within a range.
 *
 * @example
 * // Accepts 0 to 2 inclusive.
 * requireFiniteInRange(0.5, "Temperature", 0, 2);
 * // Accepts values above 0 up to and including 1.
 * requireFiniteInRange(0.9, "Top P", 0, 1, true);
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
 * @param {number} min Lower bound.
 * @param {number} max Upper bound, inclusive.
 * @param {boolean=} minExclusive If true, the lower bound itself is not allowed.
  *
  * @private
 */
function requireFiniteInRange(value, name, min, max, minExclusive) {
  const isNumber = typeof value === "number" && Number.isFinite(value);
  const aboveMin = minExclusive ? value > min : value >= min;
  if (!isNumber || !aboveMin || value > max) {
    const lower = minExclusive ? "greater than" : "at least";
    throw new Error(`${name} must be a number ${lower} ${min} and at most ${max}.`);
  }
}

/**
 * Require an Optional of string.
 *
 * @private
 * @param {*} value The value to require.
 * @param {string} name Name of the value, for error messages.
 * @return {Optional<string>} The Optional.
 * @throws {Error} If the present value is not a string.
 */
function requireOptionalString(value, name) {
  if (value.getIsPresent() && typeof value.getValue() !== "string") {
    throw new Error(`${name} must be an Optional of string.`);
  }
  return value;
}

/**
 * Check that a value is a function.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireFunction(value, name) {
  if (typeof value !== "function") {
    throw new Error(`${name} must be a function.`);
  }
}

/**
 * Check that a value is one of an allowed list.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
 * @param {Array<*>} allowed Allowed values.
  *
  * @private
 */
function requireOneOf(value, name, allowed) {
  if (!allowed.includes(value)) {
    throw new Error(`${name} must be one of: ${allowed.join(", ")}.`);
  }
}

/**
 * Check if a value exposes the accessor style of abort signal.
 *
 * This is the style of ToolAbortSignal: getAborted, getReason, addAbortListener and
 * removeAbortListener functions.
 *
 * @example
 * hasAbortAccessors({
 *   getAborted: () => false,
 *   getReason: () => undefined,
 *   addAbortListener: () => {},
 *   removeAbortListener: () => {},
 * });  // true
 * hasAbortAccessors(new AbortController().signal);  // false
 *
 * @param {*} value The value to check.
 * @return {boolean} True if all four accessor functions are present.
  *
  * @private
 */
function hasAbortAccessors(value) {
  return (
    isObject(value) &&
    ["getAborted", "getReason", "addAbortListener", "removeAbortListener"].every(
      (name) => typeof value[name] === "function",
    )
  );
}

/**
 * Check that a value acts like an abort signal.
 *
 * Duck typed, so any signal-like object is accepted: either one like the browser AbortSignal
 * with an aborted boolean and addEventListener and removeEventListener functions or one with
 * the accessors described by hasAbortAccessors.
 *
 * @example
 * requireAbortSignal(new AbortController().signal, "Signal");  // Accepted
 * requireAbortSignal("signal", "Signal");  // Throws
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireAbortSignal(value, name) {
  const nativeLike =
    isObject(value) &&
    typeof value.aborted === "boolean" &&
    typeof value.addEventListener === "function" &&
    typeof value.removeEventListener === "function";
  if (!nativeLike && !hasAbortAccessors(value)) {
    throw new Error(`${name} must be an abort signal.`);
  }
}

/**
 * Check that a value is an array of non-empty strings.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireStringArray(value, name) {
  const isValid = Array.isArray(value) && value.every(
    (x) => typeof x === "string" && x.trim() !== "",
  );
  if (!isValid) {
    throw new Error(`${name} must be an array of non-empty strings.`);
  }
}

/**
 * Determine if a value is a non-null object.
 *
 * Arrays and functions are not special-cased beyond typeof semantics: arrays count as objects.
 *
 * @param {*} value The value to check.
 * @return {boolean} True if the value is non-null and typeof object.
  *
  * @private
 */
function isObject(value) {
  return value !== null && typeof value === "object";
}

/**
 * Determine if a value is a non-null object which is not an array.
 *
 * @example
 * isPlainObject({a: 1});  // true
 * isPlainObject([1]);  // false
 * isPlainObject(null);  // false
 *
 * @param {*} value The value to check.
 * @return {boolean} True if the value is an object and not an array.
  *
  * @private
 */
function isPlainObject(value) {
  if (isObject(value) && !Array.isArray(value)) {
    return true;
  } else {
    return false;
  }
}

/**
 * Make a deep, mutable JSON copy of a value.
 *
 * @example
 * const copy = deepJsonCopy({a: {b: 1}}, "Value");
 * copy.a.b = 2;  // The source is unchanged.
 *
 * @param {*} value JSON serializable value.
 * @param {string} name Name of the parameter for the error message.
 * @return {*} Deep copy which shares nothing with the value.
 * @throws {Error} If the value is not JSON serializable.
  *
  * @private
 */
function deepJsonCopy(value, name) {
  const tryStringify = () => {
    try {
      return JSON.stringify(value);
    } catch (e) {
      return undefined;
    }
  };

  const copy = parseJsonOrDefault(tryStringify(), undefined);
  if (copy === undefined) {
    throw new Error(`${name} must be JSON serializable.`);
  } else {
    return copy;
  }
}

/**
 * Make a deep frozen JSON copy of a value.
 *
 * @example
 * const copy = deepFreezeJsonCopy({a: {b: 1}}, "Value");
 * Object.isFrozen(copy.a);  // true
 *
 * @param {*} value JSON serializable value.
 * @param {string} name Name of the parameter for the error message.
 * @return {*} Deep frozen copy.
 * @throws {Error} If the value is not JSON serializable.
  *
  * @private
 */
function deepFreezeJsonCopy(value, name) {
  const freeze = (x) => {
    if (isObject(x)) {
      Object.values(x).forEach(freeze);
      Object.freeze(x);
    }
    return x;
  };

  return freeze(deepJsonCopy(value, name));
}

/**
 * Determine if a value is a string, a number or a boolean.
 *
 * @example
 * isScalar("a");  // true
 * isScalar(false);  // true
 * isScalar(null);  // false
 * isScalar([1]);  // false
 *
 * @param {*} value The value to check.
 * @return {boolean} True if the value is a string, number or boolean.
  *
  * @private
 */
function isScalar(value) {
  return ["string", "number", "boolean"].includes(typeof value);
}

/**
 * Check if a value fits a scalar property type.
 *
 * @example
 * isValueOfType(5, "integer");  // true
 * isValueOfType(5.5, "integer");  // false
 * isValueOfType("5", "number");  // false
 *
 * @param {*} value The value to check.
 * @param {string} type One of string, number, integer or boolean.
 * @return {boolean} True if the value is of that type.
  *
  * @private
 */
function isValueOfType(value, type) {
  if (type === "string") {
    return typeof value === "string";
  } else if (type === "number") {
    return typeof value === "number" && Number.isFinite(value);
  } else if (type === "integer") {
    return Number.isInteger(value);
  } else if (type === "boolean") {
    return typeof value === "boolean";
  } else {
    return false;
  }
}

/**
 * Determine if a value is thenable, meaning an object or function with a then function.
 *
 * @example
 * isThenable(Promise.resolve(1));  // true
 * isThenable({then: () => {}});  // true
 * isThenable(5);  // false
 *
 * @param {*} value The value to check.
 * @return {boolean} True if the value has a then function.
  *
  * @private
 */
function isThenable(value) {
  const isContainer = isObject(value) || typeof value === "function";
  return isContainer && typeof value.then === "function";
}

/**
 * Values allowed for the tool choice of an agent.
 *
 * AUTO lets the model choose, REQUIRED makes it call a tool in the first round of a turn and NONE
 * stops it calling tools.
 *
 * @readonly
 * @enum {string}
 */
const AgentToolChoice = Object.freeze({AUTO: "auto", REQUIRED: "required", NONE: "none"});

/**
 * The values of AgentToolChoice in one frozen list.
 *
 * @private
 */
const TOOL_CHOICES = Object.freeze(Object.values(AgentToolChoice));

/**
 * Immutable outcome of trying to parse JSON text.
 *
 * Tells apart text which is not valid JSON from text which is valid JSON holding null.
  *
  * @private
 */
class JsonParseResult {
  /**
   * Create a result.
   *
   * @param {boolean} isValid True if the text parsed.
   * @param {*} value The parsed value or null if the text did not parse.
   * @param {Optional<string>} errorMessage Why parsing failed, empty if it parsed.
   */
  constructor(isValid, value, errorMessage) {
    const self = this;
    /**
     * True if the text parsed.
     *
     * @private
     * @type {boolean}
     */
    self._isValid = isValid;
    /**
     * The parsed value or null.
     *
     * @private
     * @type {*}
     */
    self._value = value;
    /**
     * Why parsing failed.
     *
     * @private
     * @type {Optional<string>}
     */
    self._errorMessage = errorMessage;
    Object.freeze(self);
  }

  /**
   * Determine if the text was valid JSON.
   *
   * @return {boolean} True if it parsed, even if the value is null.
   */
  getIsValid() {
    const self = this;
    return self._isValid;
  }

  /**
   * Get the parsed value.
   *
   * @return {*} The value or null if the text was not valid JSON.
   */
  getValue() {
    const self = this;
    return self._value;
  }

  /**
   * Get why parsing failed.
   *
   * @return {Optional<string>} The parser message, or empty if the text was valid JSON.
   */
  getErrorMessage() {
    const self = this;
    return self._errorMessage;
  }
}

/**
 * Parse JSON text without throwing.
 *
 * @example
 * const result = tryParseJson("{\"a\": 1}");
 * result.getIsValid();  // true
 * result.getValue();  // {a: 1}
 *
 * @param {string} text The text to parse.
 * @return {JsonParseResult} The value if the text parsed or the error message if not.
  *
  * @private
 */
function tryParseJson(text) {
  try {
    return new JsonParseResult(true, JSON.parse(text), makeEmpty());
  } catch (e) {
    return new JsonParseResult(false, null, makeOptionalOf(e.message));
  }
}

/**
 * Canonical JSON text for a JSON value, with object keys sorted recursively.
 *
 * Used to compare two tool calls for identical arguments, ignoring key order, so a model
 * re-sending the same call compares equal to the original. Returns null for values which
 * are not JSON (the caller treats null as "never matches").
 *
 * @param {*} value The parsed value.
 * @return {string|null} Canonical text, or null when value is not JSON-serializable.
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
 * Get the canonical arguments text for a raw JSON arguments string.
 *
 * @param {string} raw Raw JSON text of the arguments.
 * @return {string|null} Canonical text, or null when the arguments are not valid JSON.
 */
function getCanonicalArguments(raw) {
  const parsed = tryParseJson(getStringOrDefault(raw, "{}", false));
  return parsed.getIsValid() ? canonicalJson(parsed.getValue()) : null;
}

/**
 * Parse JSON text, falling back to a default value if it is not valid JSON.
 *
 * @example
 * parseJsonOrDefault("{\"a\": 1}", null);  // {a: 1}
 * parseJsonOrDefault("{oops", null);  // null
 *
 * @param {string} text The text to parse.
 * @param {*} defaultValue What to return if the text is not valid JSON.
 * @return {*} The parsed value or the default value.
  *
  * @private
 */
function parseJsonOrDefault(text, defaultValue) {
  const result = tryParseJson(text);
  if (result.getIsValid()) {
    return result.getValue();
  } else {
    return defaultValue;
  }
}

/**
 * Get JSON text unchanged if it is valid JSON, or a default text otherwise.
 *
 * @example
 * getJsonTextOrDefault("{\"a\": 1}", "{}");  // "{\"a\": 1}"
 * getJsonTextOrDefault("{oops", "{}");  // "{}"
 *
 * @param {string} text The text to check.
 * @param {string} defaultText What to return if the text is not valid JSON.
 * @return {string} The text itself if it parses or the default text otherwise.
  *
  * @private
 */
function getJsonTextOrDefault(text, defaultText) {
  if (tryParseJson(text).getIsValid()) {
    return text;
  } else {
    return defaultText;
  }
}

/**
 * Check that a value is a transport strategy.
 *
 * @param {*} strategy The value to check.
  *
  * @private
 */
function requireStrategy(strategy) {
  const getIsValid = () => {
    return isObject(strategy) && typeof strategy.send === "function";
  };
  if (!getIsValid()) {
    throw new Error("Transport strategy must be an object with a send function.");
  }
}

/**
 * Check that a value is a transport strategy which can also return response headers.
 *
 * @param {*} strategy The value to check.
  *
  * @private
 */
function requireResponseStrategy(strategy) {
  if (!isObject(strategy) || typeof strategy.sendWithResponse !== "function") {
    throw new Error("Transport strategy must be an object with a sendWithResponse function.");
  }
}

/**
 * Pattern of a valid HTTP header name (an RFC 9110 token).
 *
 * @private
 */
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * Pattern of the characters which may not appear in a header value (controls other than tab).
 *
 * @private
 */
const HEADER_VALUE_FORBIDDEN_PATTERN = /[\u0000-\u0008\u000A-\u001F\u007F]/;

/**
 * Check that a value is a plain object of HTTP headers with string values.
 *
 * Names must be valid header names and values may not hold line breaks or control characters, so
 * a header cannot be used to smuggle in another one.
 *
 * @example
 * requireHeaders({Authorization: "Bearer abc"}, "Headers");  // Accepted
 * requireHeaders({Authorization: 5}, "Headers");  // Throws
 * requireHeaders({A: "x\r\nB: y"}, "Headers");  // Throws
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireHeaders(value, name) {
  /**
   * Throw the validation error with the reason the value was rejected.
   *
   * @param {string} reason Why the value is not valid headers.
   */
  const raiseError = (reason) => {
    throw new Error(`${name} must be an object of string values. ${reason}`);
  };

  if (!isObject(value)) {
    raiseError("Was not an object.");
  } else if (Array.isArray(value)) {
    raiseError("Was an array.");
  } else {
    Object.entries(value).forEach(([key, x]) => {
      if (!HEADER_NAME_PATTERN.test(key)) {
        raiseError(`Name ${JSON.stringify(key)} was not a valid header name.`);
      } else if (typeof x !== "string") {
        raiseError(`Value of ${key} was not a string.`);
      } else if (HEADER_VALUE_FORBIDDEN_PATTERN.test(x)) {
        raiseError(`Value of ${key} had a line break or control character.`);
      }
    });
  }
}

/**
 * Determine if a value is a string parsing as an http or https URL.
 *
 * @example
 * isHttpUrl("https://example.com/mcp");  // true
 * isHttpUrl("ftp://example.com");  // false
 * isHttpUrl("example");  // false
 *
 * @param {*} value The value to check.
 * @return {boolean} True if the value is an http: or https: URL.
  *
  * @private
 */
function isHttpUrl(value) {
  let parsed = null;
  try {
    parsed = new URL(value);
  } catch (e) {
    parsed = null;
  }

  if (parsed === null) {
    return false;
  } else if (["http:", "https:"].includes(parsed.protocol)) {
    return true;
  } else {
    return false;
  }
}

/**
 * Check that a value is an http or https URL.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireHttpUrl(value, name) {
  if (typeof value !== "string" || !isHttpUrl(value)) {
    throw new Error(`${name} must be an http or https URL.`);
  }
}

/**
 * Check that a value is a model, meaning an object with a _sendConversation function.
 *
 * @param {*} model The value to check.
  *
  * @private
 */
function requireModel(model) {
  const getIsValid = () => {
    return isObject(model) && typeof model._sendConversation === "function";
  };
  if (!getIsValid()) {
    throw new Error("Model must be an object with a _sendConversation function.");
  }
}

/**
 * Pattern for tool names allowed by the OpenAI function name rule.
 *
 * @private
 */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Check that a value is a valid tool name: 1 to 64 letters, digits, underscores or hyphens.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireToolName(value, name) {
  if (typeof value !== "string" || !TOOL_NAME_PATTERN.test(value)) {
    throw new Error(`${name} must be 1 to 64 letters, digits, underscores or hyphens.`);
  }
}

/**
 * Check that a value is a JSON schema object for tool parameters.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireToolParams(value, name) {
  /**
   * Throw the validation error with the reason the value was rejected.
   *
   * @param {string} reason Why the value is not valid tool parameters.
   */
  const raiseError = (reason) => {
    throw new Error(`${name} must be an object with type "object". ${reason}`);
  };

  if (!isObject(value)) {
    raiseError("Was not an object.");
  } else if (Array.isArray(value)) {
    raiseError("Was an array.");
  } else if (value.type !== "object") {
    raiseError("Type was " + value.type + ".");
  }
}

/**
 * Check that a value is a tool, meaning an object with getDefinition and run functions.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
  *
  * @private
 */
function requireTool(value, name) {
  /**
   * Throw the validation error with the reason the value was rejected.
   *
   * @param {string} reason Why the value is not a Tool.
   */
  const raiseError = (reason) => {
    throw new Error(`${name} must be a Tool. ${reason}`);
  };

  if (!isObject(value)) {
    raiseError("Was not an object.");
  } else if (typeof value.getDefinition !== "function") {
    raiseError("Missing getDefinition function.");
  } else if (typeof value.run !== "function") {
    raiseError("Missing run function.");
  }
}

/**
 * Timer hooks used for response and tool timeouts.
 *
 * @typedef {{set: function(Function, number): *, clear: function(*): void}} TimerHooks
 *
 * @private
 */

/**
 * Wrapper around the global timer functions, replaceable in tests.
  *
  * @private
 */
const DEFAULT_TIMER = Object.freeze({
  set: (callback, millis) => setTimeout(callback, millis),
  clear: (id) => clearTimeout(id),
});

/**
 * Make the error used when a request is cancelled.
 *
 * @return {Error} Error whose name is AbortError.
  *
  * @private
 */
function makeAbortError() {
  const error = new Error("Request was cancelled.");
  error.name = "AbortError";
  return error;
}

/**
 * Make an error named TimeoutError, used as the reason an abort signal fires when time runs out.
 *
 * @example
 * makeTimeoutAbortError("Took too long.").name;  // "TimeoutError"
 *
 * @param {string} message What timed out.
 * @return {!Error} Error whose name is TimeoutError.
  *
  * @private
 */
function makeTimeoutAbortError(message) {
  const error = new Error(message);
  error.name = "TimeoutError";
  return error;
}

/**
 * Race a promise against an abort signal so that strategies ignoring the signal still abort.
 *
 * @param {Promise<*>} promise The promise to wait for.
 * @param {AbortSignal} signal Signal whose abort rejects the result with an AbortError.
 * @return {Promise<*>} Settles with promise or rejects when the signal aborts.
  *
  * @private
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
  AgentToolChoice,
  getCanonicalArguments,
  canonicalJson,

  DEFAULT_TIMER,
  JsonParseResult,
  TOOL_CHOICES,
  hasAbortAccessors,
  deepFreezeJsonCopy,
  deepJsonCopy,
  isHttpUrl,
  isObject,
  isPlainObject,
  isScalar,
  isThenable,
  isValueOfType,
  makeAbortError,
  makeTimeoutAbortError,
  raceAbort,
  tryParseJson,
  parseJsonOrDefault,
  getJsonTextOrDefault,
  requireNonEmptyString,
  requireOptionalString,
  requireString,
  getIfNoneOrDefault,
  getStringOrDefault,
  getArrayOrDefault,
  getAsString,
  requireAbortSignal,
  requireArray,
  requireBoolean,
  requireInteger,
  requirePositiveInteger,
  requireFiniteInRange,
  requireFunction,
  requireOneOf,
  requireStringArray,
  requireStrategy,
  requireResponseStrategy,
  requireHeaders,
  requireHttpUrl,
  requireModel,
  requireToolName,
  requireToolParams,
  requireTool,
};
