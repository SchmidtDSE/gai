/**
 * Optional value: either present, or absent.
 *
 * Used as a return type (and the internal representation behind it) wherever a value may
 * be unset, instead of null. Following the usual Optional contract, parameters stay
 * nullable; Optionals are constructed by the builder from what was set or cleared.
 *
 * @license BSD, see LICENSE.md.
 */

/**
 * Optional wrapper for a value which may be absent.
 *
 * @example
 * makeOptionalOf(1).get();  // 1
 * makeEmpty().isPresent();  // false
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
  isPresent() {
    const self = this;
    return !self._empty;
  }

  /**
   * Get the wrapped value.
   *
   * @return {*} The value.
   * @throws {Error} If no value is present.
   */
  get() {
    const self = this;
    if (self._empty) {
      throw new Error("Optional is empty.");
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
 * makeEmpty().isPresent();  // false
 *
 * @return {Optional<*>} The empty optional.
 */
function makeEmpty() {
  return EMPTY;
}

/**
 * Make an optional holding a value.
 *
 * @example
 * makeOptionalOf(5).isPresent();  // true
 *
 * @param {*} value The value.
 * @return {Optional<*>} The optional.
 * @throws {Error} If the value is null or undefined.
 */
function makeOptionalOf(value) {
  if (value === null || value === undefined) {
    throw new Error("makeOptionalOf requires a non-null value.");
  }
  return new Optional(false, value);
}

export {Optional, makeEmpty, makeOptionalOf};
