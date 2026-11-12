/**
 * Argument validation helpers. Every helper throws an Error naming the offending parameter.
 *
 * @license BSD, see LICENSE.md.
 */

/**
 * Check that a value is a non-empty string.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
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
 */
function requireString(value, name) {
  if (typeof value !== "string") {
    throw new Error(`${name} must be a string.`);
  }
}

/**
 * Check that a value is an array.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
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
 * Check that a value is a function.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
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
 */
function requireOneOf(value, name, allowed) {
  if (!allowed.includes(value)) {
    throw new Error(`${name} must be one of: ${allowed.join(", ")}.`);
  }
}

/**
 * Check that a value is an array of non-empty strings.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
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
 */
function isObject(value) {
  return value !== null && typeof value === "object";
}

/**
 * Check that a value is a transport strategy.
 *
 * @param {*} strategy The value to check.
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
 * Check that a value is a model, meaning an object with a _sendConversation function.
 *
 * @param {*} model The value to check.
 */
function requireModel(model) {
  const getIsValid = () => {
    return isObject(model) && typeof model._sendConversation === "function";
  };
  if (!getIsValid()) {
    throw new Error("Model must be an object with a _sendConversation function.");
  }
}

/** Pattern for tool names allowed by the OpenAI function name rule. */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Check that a value is a valid tool name: 1 to 64 letters, digits, underscores or hyphens.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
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
 */
function requireToolParams(value, name) {
  const getIsValid = () => {
    return isObject(value) && !Array.isArray(value) && value.type === "object";
  };
  if (!getIsValid()) {
    throw new Error(`${name} must be an object with type "object".`);
  }
}

/**
 * Check that a value is a tool, meaning an object with getDefinition and run functions.
 *
 * @param {*} value The value to check.
 * @param {string} name Name of the parameter for the error message.
 */
function requireTool(value, name) {
  const getIsValid = () => {
    return isObject(value) && typeof value.getDefinition === "function" &&
      typeof value.run === "function";
  };
  if (!getIsValid()) {
    throw new Error(`${name} must be a Tool.`);
  }
}

export {
  isObject,
  requireNonEmptyString,
  requireString,
  requireArray,
  requireBoolean,
  requireInteger,
  requirePositiveInteger,
  requireFiniteInRange,
  requireFunction,
  requireOneOf,
  requireStringArray,
  requireStrategy,
  requireModel,
  requireToolName,
  requireToolParams,
  requireTool,
};
