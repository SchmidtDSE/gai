/**
 * Support utilities and the Optional value, which is either present or absent.
 *
 * Optional is used wherever a value may be unset, instead of null. Public setters accept raw
 * values and wrap them, while internal methods pass Optionals through.
 *
 * @license BSD, see LICENSE.md.
 */

/**
 * Optional wrapper for a value which may be absent.
 *
 * @example
 * makeOptionalOf(1).getValue();  // 1
 * makeEmpty().getIsPresent();  // false
 *
 * @template T
 */
class Optional {
  /**
   * Create an optional. Use makeEmpty() and makeOptionalOf() rather than calling this
   * directly.
   *
   * @param {boolean} empty True for an empty optional, false when a value is given.
   * @param {*} value The value, or null for an empty optional.
   */
  constructor(empty, value) {
    const self = this;
    /**
     * The wrapped value, or null when absent.
     *
     * @private
     * @type {*}
     */
    self._value = empty ? null : value;
    /**
     * Whether the optional is empty.
     *
     * @private
     * @type {boolean}
     */
    self._empty = Boolean(empty);
    Object.freeze(self);
  }

  /**
   * Check whether a value is present.
   *
   * @return {boolean} True when a value is present.
   */
  getIsPresent() {
    const self = this;
    return !self._empty;
  }

  /**
   * Run an action on the wrapped value when one is present.
   *
   * The callback receives the value as its only argument and its result is ignored.
   *
   * @example
   * makeOptionalOf("x").doIfPresent((x) => console.log(x));
   * makeEmpty().doIfPresent((x) => console.log(x));  // does nothing
   *
   * @param {function(*): void} callback Action to run on the value.
   * @throws {Error} If callback is not a function.
   */
  doIfPresent(callback) {
    const self = this;
    if (typeof callback !== "function") {
      throw new Error("doIfPresent requires a function.");
    }
    if (!self._empty) {
      callback(self._value);
    }
  }

  /**
   * Run an action when no value is present.
   *
   * The callback takes no arguments and its result is ignored.
   *
   * @example
   * makeEmpty().doIfAbsent(() => console.log("empty"));
   * makeOptionalOf("x").doIfAbsent(() => console.log("empty"));  // does nothing
   *
   * @param {function(): void} callback Action to run when empty.
   * @throws {Error} If callback is not a function.
   */
  doIfAbsent(callback) {
    const self = this;
    if (typeof callback !== "function") {
      throw new Error("doIfAbsent requires a function.");
    }
    if (self._empty) {
      callback();
    }
  }

  /**
   * Run one of two actions depending on whether a value is present.
   *
   * The ifPresent callback receives the value as its only argument; the ifAbsent
   * callback takes no arguments. Returns the result of the chosen callback.
   *
   * @example
   * makeOptionalOf("x").doIf((x) => x.length, () => 0);  // 1
   * makeEmpty().doIf((x) => x.length, () => 0);  // 0
   *
   * @param {function(*): *} ifPresent Action to run on the value.
   * @param {function(): *} ifAbsent Action to run when empty.
   * @return {*} The result of the chosen callback.
   * @throws {Error} If either callback is not a function.
   */
  doIf(ifPresent, ifAbsent) {
    const self = this;
    if (typeof ifPresent !== "function") {
      throw new Error("doIf requires ifPresent to be a function.");
    }
    if (typeof ifAbsent !== "function") {
      throw new Error("doIf requires ifAbsent to be a function.");
    }
    if (self._empty) {
      return ifAbsent();
    }
    return ifPresent(self._value);
  }

  /**
   * Get the wrapped value.
   *
   * @return {*} The value.
   * @throws {Error} If no value is present.
   */
  getValue() {
    const self = this;
    if (self._empty) {
      throw new Error("Optional is empty.");
    }
    return self._value;
  }

  /**
   * Get the wrapped value, or a default when the optional is empty.
   *
   * @example
   * makeEmpty().getValueOrDefault("fallback");  // "fallback"
   * makeOptionalOf("x").getValueOrDefault("fallback");  // "x"
   *
   * @param {*} defaultValue What to return when no value is present.
   * @return {*} The value, or defaultValue.
   */
  getValueOrDefault(defaultValue) {
    const self = this;
    if (self._empty) {
      return defaultValue;
    }
    return self._value;
  }

  /**
   * Get the wrapped value, or compute one with a callback when the optional is empty.
   *
   * The callback is only called when the optional is empty.
   *
   * @example
   * makeEmpty().getValueOrDo(() => "fallback");  // "fallback"
   * makeOptionalOf("x").getValueOrDo(() => "fallback");  // "x"
   *
   * @param {function(): *} callback Computes the fallback.
   * @return {*} The value, or the result of callback.
   * @throws {Error} If callback is not a function.
   */
  getValueOrDo(callback) {
    const self = this;
    if (typeof callback !== "function") {
      throw new Error("getValueOrDo requires a function.");
    }
    if (self._empty) {
      return callback();
    }
    return self._value;
  }
}

/**
 * Shared empty Optional, frozen.
 *
 * @private
 */
const EMPTY = Object.freeze(new Optional(true, null));

/**
 * Make an empty optional, holding no value.
 *
 * @example
 * makeEmpty().getIsPresent();  // false
 *
 * @return {Optional<*>} The empty optional.
 */
function makeEmpty() {
  return EMPTY;
}

/**
 * Check that a value was given.
 *
 * @example
 * assertGiven(0, "Count");  // passes
 * assertGiven(null, "Count");  // throws
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the value, used in the error message.
 * @throws {Error} If the value is null or undefined.
 */
function assertGiven(value, name) {
  if (value === null || value === undefined) {
    throw new Error(`${name} must not be null or undefined.`);
  }
}

/**
 * Make an optional holding a value.
 *
 * @example
 * makeOptionalOf(5).getIsPresent();  // true
 *
 * @param {*} value The value.
 * @return {Optional<*>} The optional.
 * @throws {Error} If the value is null or undefined.
 */
function makeOptionalOf(value) {
  assertGiven(value, "makeOptionalOf value");
  return new Optional(false, value);
}

export {Optional, assertGiven, makeEmpty, makeOptionalOf};
