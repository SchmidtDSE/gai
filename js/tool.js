/**
 * Tools which an agent offers to a model, the helpers to build their parameter schemas and the
 * requests for a user to approve calls to them.
 *
 * @license BSD, see LICENSE.md.
 */

import {Optional, makeEmpty, makeOptionalOf} from "./support.js";
import {
  DEFAULT_TIMER,
  deepFreezeJsonCopy,
  getStringOrDefault,
  hasAbortAccessors,
  isScalar,
  isValueOfType,
  makeAbortError,
  makeTimeoutAbortError,
  raceAbort,
  requireAbortSignal,
  requireArray,
  requireBoolean,
  requireFunction,
  requireNonEmptyString,
  requireOneOf,
  requirePositiveInteger,
  requireString,
  requireToolName,
  requireToolParams,
} from "./validation.js";

/**
 * Error messages for the property value validation strategies.
 *
 * @private
 */
const ENUM_VALUES_REQUIRE_SCALAR_TYPE_ERROR = "Enum values are only allowed for scalar types.";
const ENUM_VALUES_MATCH_TYPE_ERROR_START = "Enum values must all be of type";
const DEFAULT_VALUE_REQUIRE_SCALAR_TYPE_ERROR = "A default value is only allowed for scalar types.";
const DEFAULT_VALUE_MATCHES_TYPE_ERROR_START = "Default value must be of type";
const DEFAULT_VALUE_IN_ENUM_ERROR = "Default value must be one of the enum values.";
const PROPERTY_INVALID_ERROR_START = "is not valid.";

/**
 * Immutable view of an abort signal with accessor methods.
 *
 * The browser AbortSignal only has properties so this wraps one to give getAborted, getReason
 * and listener methods. The wrapped signal is left untouched.
 *
 * @example
 * const controller = new AbortController();
 * const signal = new ToolAbortSignal(controller.signal);
 * signal.getAborted();  // false
 * controller.abort();
 * signal.getAborted();  // true
 */
class ToolAbortSignal {
  /**
   * Create a view of a signal.
   *
   * @param {AbortSignal} signal The signal to wrap.
   */
  constructor(signal) {
    const self = this;
    /**
     * The wrapped signal.
     *
     * @private
     * @type {AbortSignal}
     */
    self._signal = signal;
    Object.freeze(self);
  }

  /**
   * Determine if the signal has aborted.
   *
   * @return {boolean} True if aborted.
   */
  getAborted() {
    const self = this;
    return self._signal.aborted;
  }

  /**
   * Get why the signal aborted.
   *
   * @return {*} The abort reason or undefined if the signal has not aborted.
   */
  getReason() {
    const self = this;
    return self._signal.reason;
  }

  /**
   * Call a listener once when the signal aborts.
   *
   * @example
   * signal.addAbortListener(() => console.log("aborted"));
   *
   * @param {function(): void} listener Function to call on abort.
   */
  addAbortListener(listener) {
    const self = this;
    self._signal.addEventListener("abort", listener, {once: true});
  }

  /**
   * Stop a listener added with addAbortListener from being called.
   *
   * @param {function(): void} listener The listener to remove.
   */
  removeAbortListener(listener) {
    const self = this;
    self._signal.removeEventListener("abort", listener);
  }
}

/**
 * Abort signal which never aborts, used when a caller has none.
 *
 * @example
 * const signal = new NoOpAbortSignal();
 * signal.getAborted();  // false
 */
class NoOpAbortSignal {
  /**
   * Create a signal which never aborts.
   */
  constructor() {
    Object.freeze(this);
  }

  /**
   * Determine if the signal has aborted.
   *
   * @return {boolean} Always false.
   */
  getAborted() {
    return false;
  }

  /**
   * Get why the signal aborted.
   *
   * @return {*} Always undefined.
   */
  getReason() {
    return undefined;
  }

  /**
   * Ignore a listener as the signal never aborts.
   *
   * @param {function(): void} listener Ignored.
   */
  addAbortListener(listener) {}

  /**
   * Ignore a listener as none was added.
   *
   * @param {function(): void} listener Ignored.
   */
  removeAbortListener(listener) {}
}

/**
 * Immutable tool call requested by a model.
 *
 * @example
 * const call = prompt.getToolCalls()[0];
 * call.getName();  // "calculate"
 * JSON.parse(call.getArguments());  // {expression: "5 + 5"}
 */
class ToolCall {
  /**
   * Create a tool call.
   *
   * @param {string} id Identifier the tool result must echo.
   * @param {string} name Name of the requested tool.
   * @param {string} args Raw JSON text of the arguments as sent by the model.
   */
  constructor(id, name, args) {
    const self = this;
    /**
     * Identifier the tool result must echo.
     *
     * @private
     * @type {string}
     */
    self._id = id;
    /**
     * Name of the requested tool.
     *
     * @private
     * @type {string}
     */
    self._name = name;
    /**
     * Raw JSON text of the arguments.
     *
     * @private
     * @type {string}
     */
    self._arguments = args;
    Object.freeze(self);
  }

  /**
   * Get the identifier of this call.
   *
   * @return {string} Call identifier.
   */
  getId() {
    const self = this;
    return self._id;
  }

  /**
   * Get the name of the requested tool.
   *
   * @return {string} Tool name, which may be empty if the model omitted it.
   */
  getName() {
    const self = this;
    return self._name;
  }

  /**
   * Get the arguments as raw JSON text.
   *
   * @return {string} Raw JSON text, not validated.
   */
  getArguments() {
    const self = this;
    return self._arguments;
  }
}

/**
 * Get an optional signal as an object with the accessor style of ToolAbortSignal.
 *
 * @example
 * toAbortSignalView(undefined).getAborted();  // false, as the signal never aborts
 * toAbortSignalView(new AbortController().signal).getAborted();  // false
 *
 * @param {AbortSignal|ToolAbortSignal=} signal Any signal-like object, see requireAbortSignal, or
 *     undefined for no signal.
 * @return {ToolAbortSignal|NoOpAbortSignal|Object} A view which can be asked if it aborted.
  *
  * @private
 */
function toAbortSignalView(signal) {
  if (signal === undefined) {
    return new NoOpAbortSignal();
  } else {
    requireAbortSignal(signal, "Signal");
    return hasAbortAccessors(signal) ? signal : new ToolAbortSignal(signal);
  }
}

/**
 * Parameter schema of a tool which takes no arguments.
  *
  * @private
 */
const EMPTY_PARAMS = Object.freeze({type: "object", properties: Object.freeze({})});

/**
 * Default onError which reports the error message as JSON.
 *
 * @param {Error} error The failure.
 * @return {string} JSON text sent to the model.
  *
  * @private
 */
const defaultOnError = (error) => JSON.stringify({success: false, error: error.message});

/**
 * Immutable outcome of running a tool.
 *
 * @example
 * const result = await tool.run({expression: "5 + 5"});
 * result.getText();
 * result.getIsError();
 */
class ToolResult {
  /**
   * Create a result.
   *
   * @param {string} text Text returned to the model.
   * @param {boolean} isError True if the tool raised an error.
   */
  constructor(text, isError) {
    const self = this;
    /**
     * Text returned to the model.
     *
     * @private
     * @type {string}
     */
    self._text = text;
    /**
     * True if the tool raised an error.
     *
     * @private
     * @type {boolean}
     */
    self._isError = isError;
    Object.freeze(self);
  }

  /**
   * Get the text returned to the model.
   *
   * @return {string} Result text, or what onError produced after a failure.
   */
  getText() {
    const self = this;
    return self._text;
  }

  /**
   * Check if the tool failed.
   *
   * @return {boolean} True if execute raised an error.
   */
  getIsError() {
    const self = this;
    return self._isError;
  }
}

/**
 * Immutable tool. Make one with ToolBuilder.
 */
class Tool {
  /**
   * Create a tool from a builder. Use ToolBuilder.build instead of calling this directly.
   *
   * @param {ToolBuilder} builder Builder with name, description and execute set.
   */
  constructor(builder) {
    const self = this;
    /**
     * Name the model uses to call the tool.
     *
     * @private
     * @type {string}
     */
    self._name = builder.getName().getValue();
    /**
     * Description shown to the model.
     *
     * @private
     * @type {string}
     */
    self._description = builder.getDescription().getValue();
    /**
     * Frozen JSON schema of the arguments.
     *
     * @private
     * @type {Object}
     */
    self._params = builder.getParams();
    /**
     * Function which does the work.
     *
     * @private
     * @type {function(Object, AbortSignal): *}
     */
    self._execute = builder.getExecute().getValue();
    /**
     * Function turning a failure into text.
     *
     * @private
     * @type {function(Error): string}
     */
    self._onError = builder.getOnError();
    /**
     * Seconds execute may take or null for no limit.
     *
     * @private
     * @type {Optional<number>}
     */
    self._executeTimeout = builder.getExecuteTimeout();
    /**
     * Timer hooks used for the execute timeout.
     *
     * @private
     * @type {TimerHooks}
     */
    self._timer = builder.getTimer();
    /**
     * Whether the tool is a pure read whose result depends only on its arguments.
     *
     * @private
     * @type {boolean}
     */
    self._readOnly = builder.getReadOnly();
    Object.freeze(self);
  }

  /**
   * Get the name.
   *
   * @return {string} Tool name.
   */
  getName() {
    const self = this;
    return self._name;
  }

  /**
   * Get the description.
   *
   * @return {string} Description shown to the model.
   */
  getDescription() {
    const self = this;
    return self._description;
  }

  /**
   * Get the parameter schema.
   *
   * @return {Object} Deep frozen JSON schema.
   */
  getParams() {
    const self = this;
    return self._params;
  }

  /**
   * Get the execute function.
   *
   * @return {function(Object, AbortSignal): *} The function.
   */
  getExecute() {
    const self = this;
    return self._execute;
  }

  /**
   * Get the error function.
   *
   * @return {function(Error): string} The function.
   */
  getOnError() {
    const self = this;
    return self._onError;
  }

  /**
   * Get the execute timeout.
   *
   * @return {Optional<number>} Seconds execute may take or null if there is no limit.
   */
  getExecuteTimeout() {
    const self = this;
    return self._executeTimeout;
  }

  /**
   * Get the timer.
   *
   * @return {TimerHooks} Timer hooks used for the execute timeout.
   */
  getTimer() {
    const self = this;
    return self._timer;
  }

  /**
   * Whether this tool is a pure read whose result depends only on its arguments.
   *
   * @return {boolean} True if the tool is marked as read-only.
   */
  getIsReadOnly() {
    const self = this;
    return self._readOnly;
  }

  /**
   * Get the definition sent to the model in the OpenAI tools format.
   *
   * @return {Object} Frozen object with type "function" and the name, description and
   *     parameters.
   */
  getDefinition() {
    const self = this;
    return Object.freeze({
      type: "function",
      function: Object.freeze({
        name: self._name,
        description: self._description,
        parameters: self._params,
      }),
    });
  }

  /**
   * Run the tool. Never rejects for a tool failure: a failure is turned into text by onError.
   *
   * A string result is used as is, undefined or null become an empty string and anything else
   * is written out as JSON. Execute is given a signal which aborts when the optional signal
   * passed here aborts or the execute timeout elapses. A tool which ignores that signal is
   * still stopped waiting on, so an abort is reported as an AbortError and a timeout as a
   * TimeoutError, both through onError.
   *
   * @example
   * const result = await tool.run({expression: "5 + 5"});
   * const controller = new AbortController();
   * const cancellable = await tool.run({expression: "5 + 5"}, controller.signal);
   *
   * @param {Object} args Parsed arguments.
   * @param {AbortSignal|ToolAbortSignal=} signal Optional signal which aborts the run, for
   *     example of a turn. Any signal-like object is accepted, see requireAbortSignal.
   * @return {Promise<ToolResult>} Text for the model and whether it is an error.
   */
  async run(args, signal) {
    const self = this;
    const parentSignal = toAbortSignalView(signal);

    const outcome = await self._tryExecute(args, parentSignal);
    if (outcome.error === null) {
      return new ToolResult(outcome.text, false);
    } else {
      return new ToolResult(self._tryOnError(self._toError(outcome.error)), true);
    }
  }

  /**
   * Turn an error into text with onError, falling back to the default text if that fails.
   *
   * @private
   * @param {!Error} error The error to describe.
   * @return {string} Text for the model.
   */
  _tryOnError(error) {
    const self = this;
    try {
      const text = self._onError(error);
      return getStringOrDefault(text, defaultOnError(error));
    } catch (e) {
      return defaultOnError(error);
    }
  }

  /**
   * Turn a thrown value into an Error.
   *
   * @private
   * @param {*} value The thrown value.
   * @return {!Error} The value itself if it is an Error or a new Error wrapping its text.
   */
  _toError(value) {
    if (value instanceof Error) {
      return value;
    } else {
      return new Error(String(value));
    }
  }

  /**
   * Run the execute function and turn its outcome into text.
   *
   * @private
   * @param {Object} args Parsed arguments.
   * @param {ToolAbortSignal|NoOpAbortSignal} parentSignal Signal of the caller.
   * @return {Promise<{text: ?string, error: *}>} Text on success or the thrown value on failure.
   */
  async _tryExecute(args, parentSignal) {
    const self = this;
    const controller = new AbortController();
    const ownSignal = new ToolAbortSignal(controller.signal);
    const timerId = self._startTimer(controller);

    /**
     * Abort the run because the caller's signal aborted.
     *
     * @example
     * parentSignal.addAbortListener(onParentAbort);
     */
    const onParentAbort = () => controller.abort(makeAbortError());
    parentSignal.addAbortListener(onParentAbort);
    if (parentSignal.getAborted()) {
      onParentAbort();
    }

    try {
      const value = await raceAbort(
        self._callExecute(args, controller.signal, ownSignal),
        controller.signal,
      );
      return {text: self._toText(value), error: null};
    } catch (e) {
      const error = ownSignal.getAborted() ? ownSignal.getReason() : e;
      return {text: null, error: error};
    } finally {
      if (timerId !== null) {
        self._timer.clear(timerId);
      }
      parentSignal.removeAbortListener(onParentAbort);
    }
  }

  /**
   * Call the execute function unless the run was already aborted.
   *
   * @private
   * @param {Object} args Parsed arguments.
   * @param {AbortSignal} signal Native signal given to execute.
   * @param {ToolAbortSignal} view View of the same signal.
   * @return {Promise<*>} What execute returned.
   */
  async _callExecute(args, signal, view) {
    const self = this;
    if (view.getAborted()) {
      throw view.getReason();
    }
    return await self._execute(args, signal);
  }

  /**
   * Start the execute timeout if there is one.
   *
   * @private
   * @param {AbortController} controller Controller aborted with a TimeoutError on timeout.
   * @return {*} Timer id for the timer hooks or null if there is no timeout.
   */
  _startTimer(controller) {
    const self = this;
    const timeoutMaybe = self._executeTimeout;
    return timeoutMaybe.doIf(
      (seconds) => self._timer.set(
        () => controller.abort(self._makeTimeoutError()),
        seconds * 1000,
      ),
      () => null,
    );
  }

  /**
   * Make the error used when execute takes too long.
   *
   * @private
   * @return {!Error} Error whose name is TimeoutError.
   */
  _makeTimeoutError() {
    const self = this;
    const seconds = self._executeTimeout.getValue();
    return makeTimeoutAbortError(`Tool ${self._name} timed out after ${seconds} seconds.`);
  }

  /**
   * Turn what execute returned into text.
   *
   * @private
   * @param {*} value Returned value.
   * @return {string} The string itself, empty for undefined or null and JSON otherwise.
   */
  _toText(value) {
    const self = this;
    if (typeof value === "string") {
      return value;
    } else if (value === undefined || value === null) {
      return "";
    } else {
      return JSON.stringify(value);
    }
  }
}

/**
 * Builder for an immutable Tool. Built tools are not affected by later builder changes.
 *
 * @example
 * const builder = new ToolBuilder();
 * builder.setName("calculate");
 * builder.setDescription("Evaluate an expression.");
 * builder.setExecute(async (args) => "10");
 * const tool = builder.build();
 */
class ToolBuilder {
  /**
   * Create a builder with only the default params and onError.
   */
  constructor() {
    const self = this;
    /**
     * Tool name or null if unset.
     *
     * @private
     * @type {Optional<string>}
     */
    self._name = makeEmpty();
    /**
     * Description or null if unset.
     *
     * @private
     * @type {Optional<string>}
     */
    self._description = makeEmpty();
    /**
     * Frozen JSON schema of the arguments.
     *
     * @private
     * @type {Object}
     */
    self._params = EMPTY_PARAMS;
    /**
     * Function which does the work or null.
     *
     * @private
     * @type {Optional<function(Object, AbortSignal): *>}
     */
    self._execute = makeEmpty();
    /**
     * Function turning a failure into text.
     *
     * @private
     * @type {function(Error): string}
     */
    self._onError = defaultOnError;
    /**
     * Seconds execute may take or null for no limit.
     *
     * @private
     * @type {Optional<number>}
     */
    self._executeTimeout = makeEmpty();
    /**
     * Timer hooks used for the execute timeout.
     *
     * @private
     * @type {TimerHooks}
     */
    self._timer = DEFAULT_TIMER;
    /**
     * Whether the tool is a pure read whose result depends only on its arguments.
     *
     * @private
     * @type {boolean}
     */
    self._readOnly = false;
  }

  /**
   * Get the name.
   *
   * @return {Optional<string>} Name or null if not set.
   */
  getName() {
    const self = this;
    return self._name;
  }

  /**
   * Get the description.
   *
   * @return {Optional<string>} Description or null if not set.
   */
  getDescription() {
    const self = this;
    return self._description;
  }

  /**
   * Get the parameter schema.
   *
   * @return {Object} Frozen schema, an empty object schema by default.
   */
  getParams() {
    const self = this;
    return self._params;
  }

  /**
   * Get the execute function.
   *
   * @return {Optional<function(Object, AbortSignal): *>} Function or null if not set.
   */
  getExecute() {
    const self = this;
    return self._execute;
  }

  /**
   * Get the error function.
   *
   * @return {function(Error): string} Function which reports the message as JSON by default.
   */
  getOnError() {
    const self = this;
    return self._onError;
  }

  /**
   * Get the execute timeout.
   *
   * @return {Optional<number>} Seconds execute may take or null if there is no limit.
   */
  getExecuteTimeout() {
    const self = this;
    return self._executeTimeout;
  }

  /**
   * Get the current timer.
   *
   * @return {TimerHooks} Timer hooks used for the execute timeout.
   */
  getTimer() {
    const self = this;
    return self._timer;
  }

  /**
   * Get whether the tool is marked as read-only.
   *
   * @return {boolean} True if the tool is marked as a pure read.
   */
  getReadOnly() {
    const self = this;
    return self._readOnly;
  }

  /**
   * Set the name the model uses to call the tool.
   *
   * @param {string} name 1 to 64 letters, digits, underscores or hyphens.
   */
  setName(name) {
    const self = this;
    requireToolName(name, "Name");
    self._name = makeOptionalOf(name);
  }

  /**
   * Set the description shown to the model.
   *
   * @param {string} description Non-empty description.
   */
  setDescription(description) {
    const self = this;
    requireNonEmptyString(description, "Description");
    self._description = makeOptionalOf(description);
  }

  /**
   * Set the JSON schema of the arguments. A copy is stored.
   *
   * @param {Object} params Plain object with type "object", for example from
   *     ToolObjectParamsBuilder.
   */
  setParams(params) {
    const self = this;
    requireToolParams(params, "Params");
    self._params = deepFreezeJsonCopy(params, "Params");
  }

  /**
   * Set the function which does the work.
   *
   * It is called with the parsed arguments and an AbortSignal which aborts when the turn is
   * cancelled or the execute timeout elapses. Using the signal is optional, a tool which ignores
   * it is still stopped waiting on, and a function taking only the arguments keeps working.
   *
   * @example
   * builder.setExecute(async (args, signal) => {
   *   const response = await fetch(args.url, {signal});
   *   return await response.text();
   * });
   *
   * @param {function(Object, AbortSignal): *} execute Takes the parsed arguments and a signal
   *     and returns a string (or a promise of one). Other values are written out as JSON.
   */
  setExecute(execute) {
    const self = this;
    requireFunction(execute, "Execute");
    self._execute = makeOptionalOf(execute);
  }

  /**
   * Set the function which turns a failure in execute into text for the model.
   *
   * @param {function(Error): string} onError Takes the error and returns a string.
   */
  setOnError(onError) {
    const self = this;
    requireFunction(onError, "OnError");
    self._onError = onError;
  }

  /**
   * Set how long execute may take. There is no timeout unless this is called. A timeout fails
   * only that call, which is reported to the model through onError, and does not end the turn.
   *
   * @param {number} timeoutSeconds Positive integer number of seconds.
   */
  setExecuteTimeout(timeoutSeconds) {
    const self = this;
    requirePositiveInteger(timeoutSeconds, "Execute timeout");
    self._executeTimeout = makeOptionalOf(timeoutSeconds);
  }

  /**
   * Remove the execute timeout so that execute may take any time.
   */
  clearExecuteTimeout() {
    const self = this;
    self._executeTimeout = makeEmpty();
  }

  /**
   * Mark the tool as read-only: a pure read whose result depends only on its arguments.
   *
   * Read-only tools are exempt from nothing by default; the marker exists so agent helper
   * strategies may allow re-calling them with different arguments while suppressing repeated
   * identical ones. Defaults to false.
   *
   * @param {boolean} flag True to mark the tool as read-only.
   */
  setReadOnly(flag) {
    const self = this;
    requireBoolean(flag, "Read only");
    self._readOnly = flag;
  }

  /**
   * Replace the timer used for the execute timeout. Intended for tests.
   *
   * @private
   * @param {TimerHooks} timer Timer hooks.
   */
  _setTimer(timer) {
    const self = this;
    self._timer = timer;
  }

  /**
   * Build the tool.
   *
   * @return {Tool} The new tool.
   */
  build() {
    const self = this;
    self._name.doIfAbsent(() => {
      throw new Error("Name must be set.");
    });
    self._description.doIfAbsent(() => {
      throw new Error("Description must be set.");
    });
    self._execute.doIfAbsent(() => {
      throw new Error("Execute must be set.");
    });
    return new Tool(self);
  }
}

/**
 * Scalar property types.
 *
 * @private
 */
const PROPERTY_TYPES = Object.freeze(["string", "number", "integer", "boolean"]);

/**
 * Every property type ToolPropertyBuilder accepts.
 *
 * @private
 */
const ALL_PROPERTY_TYPES = Object.freeze([...PROPERTY_TYPES, "array", "object"]);

/**
 * Documentation-only interface implemented by the tool value validation strategies.
 *
 * Mirrors the docs-only interface pattern used for reasoning settings and transport
 * strategies: a class implements the two methods and a frozen instance is held by
 * VALUE_VALIDATION_STRATEGIES.
 *
 * @typedef {Object} ToolValidateValueStrategy
 * @property {function(ToolValidateValueDiagnostics): boolean} getIsApplicable
 *     True when the strategy applies to the given diagnostics.
 * @property {function(ToolValidateValueDiagnostics): string} getErrorMessage
 *     The error message to raise when the strategy applies.
 */

/**
 * Immutable snapshot of what the value validation strategies inspect.
 *
 * @example
 * const diagnostics = new ToolValidateValueDiagnostics("string", valuesMaybe, defaultMaybe);
 * diagnostics.getIsScalarType();  // true
 */
class ToolValidateValueDiagnostics {
  /**
   * Create the diagnostics.
   *
   * @param {string} type The JSON schema type of the property.
   * @param {Optional<Array<string|number|boolean>>} enumValues The enum values, or empty.
   * @param {Optional<string|number|boolean>} defaultValue The default value, or empty.
   */
  constructor(type, enumValues, defaultValue) {
    const self = this;
    /**
     * The JSON schema type of the property.
     *
     * @private
     * @type {string}
     */
    self._type = type;
    /**
     * The enum values, or empty.
     *
     * @private
     * @type {Optional<Array<string|number|boolean>>}
     */
    self._enumValues = enumValues;
    /**
     * The default value, or empty.
     *
     * @private
     * @type {Optional<string|number|boolean>}
     */
    self._defaultValue = defaultValue;
    Object.freeze(self);
  }

  /**
   * Get the JSON schema type of the property.
   *
   * @return {string} The type.
   */
  getType() {
    const self = this;
    return self._type;
  }

  /**
   * Get whether the type is scalar.
   *
   * @return {boolean} True for string, number, integer and boolean.
   */
  getIsScalarType() {
    const self = this;
    return PROPERTY_TYPES.includes(self._type);
  }

  /**
   * Get whether enum values were set.
   *
   * @return {boolean} True when there are enum values.
   */
  getHasValues() {
    const self = this;
    return self._enumValues.getIsPresent();
  }

  /**
   * Get the enum values.
   *
   * @return {Array<string|number|boolean>} The enum values.
   * @throws {Error} If no enum values were set.
   */
  getValues() {
    const self = this;
    return self._enumValues.getValue();
  }

  /**
   * Get whether a default value was set.
   *
   * @return {boolean} True when there is a default value.
   */
  getHasDefault() {
    const self = this;
    return self._defaultValue.getIsPresent();
  }

  /**
   * Get the default value.
   *
   * @return {string|number|boolean} The default value.
   * @throws {Error} If no default value was set.
   */
  getDefault() {
    const self = this;
    return self._defaultValue.getValue();
  }
}

/**
 * Strategy rejecting enum values on a non-scalar type.
 *
 * Implements ToolValidateValueStrategy.
 *
 * @private
 */
class EnumValuesRequireScalarType {
  /**
   * Check whether the strategy applies.
   *
   * @param {ToolValidateValueDiagnostics} diagnostics The diagnostics.
   * @return {boolean} True when enum values are set on a non-scalar type.
   */
  getIsApplicable(diagnostics) {
    return diagnostics.getHasValues() && !diagnostics.getIsScalarType();
  }

  /**
   * Get the error message for the strategy.
   *
   * @return {string} The error message.
   */
  getErrorMessage() {
    return ENUM_VALUES_REQUIRE_SCALAR_TYPE_ERROR;
  }
}

/**
 * Strategy rejecting enum values which do not fit the type.
 *
 * Implements ToolValidateValueStrategy.
 *
 * @private
 */
class EnumValuesMatchType {
  /**
   * Check whether the strategy applies.
   *
   * @param {ToolValidateValueDiagnostics} diagnostics The diagnostics.
   * @return {boolean} True when an enum value does not fit the type.
   */
  getIsApplicable(diagnostics) {
    const type = diagnostics.getType();
    const hasValues = diagnostics.getHasValues();
    if (hasValues) {
      return !diagnostics.getValues().every((x) => isValueOfType(x, type));
    } else {
      return false;
    }
  }

  /**
   * Get the error message for the strategy.
   *
   * @param {ToolValidateValueDiagnostics} diagnostics The diagnostics.
   * @return {string} The error message.
   */
  getErrorMessage(diagnostics) {
    return [ENUM_VALUES_MATCH_TYPE_ERROR_START, diagnostics.getType() + "."].join(" ");
  }
}

/**
 * Strategy rejecting a default value on a non-scalar type.
 *
 * Implements ToolValidateValueStrategy.
 *
 * @private
 */
class DefaultValueRequiresScalarType {
  /**
   * Check whether the strategy applies.
   *
   * @param {ToolValidateValueDiagnostics} diagnostics The diagnostics.
   * @return {boolean} True when a default value is set on a non-scalar type.
   */
  getIsApplicable(diagnostics) {
    return diagnostics.getHasDefault() && !diagnostics.getIsScalarType();
  }

  /**
   * Get the error message for the strategy.
   *
   * @return {string} The error message.
   */
  getErrorMessage() {
    return DEFAULT_VALUE_REQUIRE_SCALAR_TYPE_ERROR;
  }
}

/**
 * Strategy rejecting a default value which does not fit the type.
 *
 * Implements ToolValidateValueStrategy.
 *
 * @private
 */
class DefaultValueMatchesType {
  /**
   * Check whether the strategy applies.
   *
   * @param {ToolValidateValueDiagnostics} diagnostics The diagnostics.
   * @return {boolean} True when the default value does not fit the type.
   */
  getIsApplicable(diagnostics) {
    const hasDefault = diagnostics.getHasDefault();
    if (hasDefault) {
      return !isValueOfType(diagnostics.getDefault(), diagnostics.getType());
    } else {
      return false;
    }
  }

  /**
   * Get the error message for the strategy.
   *
   * @param {ToolValidateValueDiagnostics} diagnostics The diagnostics.
   * @return {string} The error message.
   */
  getErrorMessage(diagnostics) {
    return [DEFAULT_VALUE_MATCHES_TYPE_ERROR_START, diagnostics.getType() + "."].join(" ");
  }
}

/**
 * Strategy rejecting a default value which is not one of the enum values.
 *
 * Implements ToolValidateValueStrategy.
 *
 * @private
 */
class DefaultValueInEnumValues {
  /**
   * Check whether the strategy applies.
   *
   * @param {ToolValidateValueDiagnostics} diagnostics The diagnostics.
   * @return {boolean} True when the default value is not one of the enum values.
   */
  getIsApplicable(diagnostics) {
    if (!diagnostics.getHasValues()) {
      return false;
    }
    if (!diagnostics.getHasDefault()) {
      return false;
    }
    return !diagnostics.getValues().includes(diagnostics.getDefault());
  }

  /**
   * Get the error message for the strategy.
   *
   * @return {string} The error message.
   */
  getErrorMessage() {
    return DEFAULT_VALUE_IN_ENUM_ERROR;
  }
}

/**
 * The value validation strategies, checked in order; the first which applies raises.
 *
 * @private
 */
const VALUE_VALIDATION_STRATEGIES = Object.freeze([
  new EnumValuesRequireScalarType(),
  new EnumValuesMatchType(),
  new DefaultValueRequiresScalarType(),
  new DefaultValueMatchesType(),
  new DefaultValueInEnumValues(),
]);

/**
 * Builder for one property of a tool's arguments. Supports enums, defaults, arrays and nested
 * objects in addition to plain scalars.
 *
 * @example
 * const unitBuilder = new ToolPropertyBuilder();
 * unitBuilder.setName("unit");
 * unitBuilder.setType("string");
 * unitBuilder.setDescription("Unit of the result.");
 * unitBuilder.setEnumValues(["meters", "feet"]);
 * unitBuilder.setDefaultValue("meters");
 * paramsBuilder.addToolProperty(unitBuilder.build());
 */
class ToolPropertyBuilder {
  /**
   * Create a builder with nothing set, optional by default.
   */
  constructor() {
    const self = this;
    /**
     * Property name or null if unset.
     *
     * @private
     * @type {Optional<string>}
     */
    self._name = makeEmpty();
    /**
     * JSON schema type or null if unset.
     *
     * @private
     * @type {Optional<string>}
     */
    self._type = makeEmpty();
    /**
     * Description or null if unset.
     *
     * @private
     * @type {Optional<string>}
     */
    self._description = makeEmpty();
    /**
     * True if the model must provide it.
     *
     * @private
     * @type {boolean}
     */
    self._required = false;
    /**
     * Allowed values or null if any.
     *
     * @private
     * @type {Optional<Array<string|number|boolean>>}
     */
    self._enumValues = makeEmpty();
    /**
     * Default value or null if none.
     *
     * @private
     * @type {Optional<string|number|boolean>}
     */
    self._defaultValue = makeEmpty();
    /**
     * Scalar type of array items or null if unset.
     *
     * @private
     * @type {Optional<string>}
     */
    self._itemsType = makeEmpty();
    /**
     * Frozen object schema of array items or null if unset.
     *
     * @private
     * @type {Optional<Object>}
     */
    self._itemsParams = makeEmpty();
    /**
     * Frozen object schema of an object property or null if unset.
     *
     * @private
     * @type {Optional<Object>}
     */
    self._objectParams = makeEmpty();
  }

  /**
   * Get the name.
   *
   * @return {Optional<string>} Name or null if not set.
   */
  getName() {
    const self = this;
    return self._name;
  }

  /**
   * Get the type.
   *
   * @return {Optional<string>} Type or null if not set.
   */
  getType() {
    const self = this;
    return self._type;
  }

  /**
   * Get the description.
   *
   * @return {Optional<string>} Description or null if not set.
   */
  getDescription() {
    const self = this;
    return self._description;
  }

  /**
   * Check if the property is required.
   *
   * @return {boolean} True if required, false by default.
   */
  getRequired() {
    const self = this;
    return self._required;
  }

  /**
   * Get the allowed values.
   *
   * @return {Optional<Array<string|number|boolean>>} Frozen values or null if not set.
   */
  getEnumValues() {
    const self = this;
    return self._enumValues;
  }

  /**
   * Get the default value.
   *
   * @return {Optional<string|number|boolean>} Default or null if not set.
   */
  getDefaultValue() {
    const self = this;
    return self._defaultValue;
  }

  /**
   * Get the scalar type of array items.
   *
   * @return {Optional<string>} Type or null if not set.
   */
  getItemsType() {
    const self = this;
    return self._itemsType;
  }

  /**
   * Get the object schema of array items.
   *
   * @return {Optional<Object>} Frozen schema or null if not set.
   */
  getItemsParams() {
    const self = this;
    return self._itemsParams;
  }

  /**
   * Get the object schema of an object property.
   *
   * @return {Optional<Object>} Frozen schema or null if not set.
   */
  getObjectParams() {
    const self = this;
    return self._objectParams;
  }

  /**
   * Set the name.
   *
   * @param {string} name Non-empty name.
   */
  setName(name) {
    const self = this;
    requireNonEmptyString(name, "Name");
    self._name = makeOptionalOf(name);
  }

  /**
   * Set the type.
   *
   * @param {string} type One of string, number, integer, boolean, array or object.
   */
  setType(type) {
    const self = this;
    requireOneOf(type, "Type", ALL_PROPERTY_TYPES);
    self._type = makeOptionalOf(type);
  }

  /**
   * Set the description.
   *
   * @param {string} description Non-empty description for the model.
   */
  setDescription(description) {
    const self = this;
    requireNonEmptyString(description, "Description");
    self._description = makeOptionalOf(description);
  }

  /**
   * Set if the model must provide the property.
   *
   * @param {boolean} required True if required.
   */
  setRequired(required) {
    const self = this;
    requireBoolean(required, "Required");
    self._required = required;
  }

  /**
   * Restrict the property to a list of values. Only for scalar types, checked on build.
   *
   * @param {Array<string|number|boolean>} values Non-empty array without duplicates.
   */
  setEnumValues(values) {
    const self = this;
    requireArray(values, "Enum values");
    if (values.length === 0) {
      throw new Error("Enum values must not be empty.");
    } else if (!values.every(isScalar)) {
      throw new Error("Enum values must be strings, numbers or booleans.");
    } else if (new Set(values).size !== values.length) {
      throw new Error("Enum values must not contain duplicates.");
    }
    self._enumValues = makeOptionalOf(Object.freeze(values.slice()));
  }

  /**
   * Allow any value again.
   */
  clearEnumValues() {
    const self = this;
    self._enumValues = makeEmpty();
  }

  /**
   * Set the value the tool uses if the model leaves the property out. Only for scalar types,
   * checked on build.
   *
   * @param {string|number|boolean} value Value matching the type and the enum if set.
   */
  setDefaultValue(value) {
    const self = this;
    if (!isScalar(value)) {
      throw new Error("Default value must be a string, number or boolean.");
    }
    self._defaultValue = makeOptionalOf(value);
  }

  /**
   * Remove the default value.
   */
  clearDefaultValue() {
    const self = this;
    self._defaultValue = makeEmpty();
  }

  /**
   * Set the scalar type of array items, replacing any items schema.
   *
   * @param {string} type One of string, number, integer or boolean.
   */
  setItemsType(type) {
    const self = this;
    requireOneOf(type, "Items type", PROPERTY_TYPES);
    self._itemsType = makeOptionalOf(type);
    self._itemsParams = makeEmpty();
  }

  /**
   * Set the schema of array items which are objects, replacing any items type.
   *
   * @param {Object} params Object schema, for example from ToolObjectParamsBuilder.build.
   */
  setItemsParams(params) {
    const self = this;
    requireToolParams(params, "Items params");
    self._itemsParams = makeOptionalOf(deepFreezeJsonCopy(params, "Items params"));
    self._itemsType = makeEmpty();
  }

  /**
   * Set the schema of an object property.
   *
   * @param {Object} params Object schema, for example from ToolObjectParamsBuilder.build.
   */
  setObjectParams(params) {
    const self = this;
    requireToolParams(params, "Object params");
    self._objectParams = makeOptionalOf(deepFreezeJsonCopy(params, "Object params"));
  }

  /**
   * Build the property.
   *
   * @return {ToolProperty} The new property.
   */
  build() {
    const self = this;
    self._name.doIfAbsent(() => {
      throw new Error("Name must be set.");
    });
    self._type.doIfAbsent(() => {
      throw new Error("Type must be set.");
    });
    self._description.doIfAbsent(() => {
      throw new Error("Description must be set.");
    });
    self._validateValues();
    self._validateShape();
    return new ToolProperty(self);
  }

  /**
   * Throw the validation error with the reason the property was rejected.
   *
   * @private
   * @param {string} reason Why the property is not valid.
   */
  _raiseError(reason) {
    const self = this;
    throw new Error([
      `Property ${self._name.getValue()}`,
      PROPERTY_INVALID_ERROR_START,
      reason,
    ].join(" "));
  }

  /**
   * Check that the enum values and the default value fit the type and each other.
   *
   * @private
   */
  _validateValues() {
    const self = this;
    const diagnostics = new ToolValidateValueDiagnostics(
      self._type.getValue(),
      self._enumValues,
      self._defaultValue,
    );
    const strategy = VALUE_VALIDATION_STRATEGIES.find((x) => x.getIsApplicable(diagnostics));
    if (strategy !== undefined) {
      self._raiseError(strategy.getErrorMessage(diagnostics));
    }
  }

  /**
   * Check that array items and object params are set exactly for arrays and objects.
   *
   * @private
   */
  _validateShape() {
    const self = this;
    const type = self._type.getValue();
    const hasItems = self._itemsType.getIsPresent() || self._itemsParams.getIsPresent();
    const hasObjectParams = self._objectParams.getIsPresent();

    if (type === "array" && !hasItems) {
      self._raiseError("An array needs an items type or items params.");
    } else if (type !== "array" && hasItems) {
      self._raiseError("Items are only allowed for arrays.");
    } else if (type === "object" && !hasObjectParams) {
      self._raiseError("An object needs object params.");
    } else if (type !== "object" && hasObjectParams) {
      self._raiseError("Object params are only allowed for objects.");
    }
  }
}

/**
 * Immutable property of a tool's arguments. Make one with ToolPropertyBuilder.
 *
 * @example
 * const property = builder.getProperties()[0];
 * property.getName();
 */
class ToolProperty {
  /**
   * Create a property from a builder. Use ToolPropertyBuilder.build instead of calling this
   * directly.
   *
   * @param {ToolPropertyBuilder} builder Builder which is valid.
   */
  constructor(builder) {
    const self = this;
    /**
     * Property name.
     *
     * @private
     * @type {string}
     */
    self._name = builder.getName().getValue();
    /**
     * JSON schema type.
     *
     * @private
     * @type {string}
     */
    self._type = builder.getType().getValue();
    /**
     * Description for the model.
     *
     * @private
     * @type {string}
     */
    self._description = builder.getDescription().getValue();
    /**
     * True if the model must provide it.
     *
     * @private
     * @type {boolean}
     */
    self._required = builder.getRequired();
    /**
     * Frozen allowed values or null.
     *
     * @private
     * @type {Optional<Array<string|number|boolean>>}
     */
    self._enumValues = builder.getEnumValues();
    /**
     * Default value or null.
     *
     * @private
     * @type {Optional<string|number|boolean>}
     */
    self._defaultValue = builder.getDefaultValue();
    /**
     * Scalar type of array items or null.
     *
     * @private
     * @type {Optional<string>}
     */
    self._itemsType = builder.getItemsType();
    /**
     * Frozen object schema of array items or null.
     *
     * @private
     * @type {Optional<Object>}
     */
    self._itemsParams = builder.getItemsParams();
    /**
     * Frozen object schema of an object property or null.
     *
     * @private
     * @type {Optional<Object>}
     */
    self._objectParams = builder.getObjectParams();
    Object.freeze(self);
  }

  /**
   * Get the name.
   *
   * @return {string} Property name.
   */
  getName() {
    const self = this;
    return self._name;
  }

  /**
   * Get the type.
   *
   * @return {string} JSON schema type.
   */
  getType() {
    const self = this;
    return self._type;
  }

  /**
   * Get the description.
   *
   * @return {string} Description for the model.
   */
  getDescription() {
    const self = this;
    return self._description;
  }

  /**
   * Check if the property is required.
   *
   * @return {boolean} True if required.
   */
  getRequired() {
    const self = this;
    return self._required;
  }

  /**
   * Get the allowed values.
   *
   * @return {Optional<Array<string|number|boolean>>} Frozen values or null if any value is allowed.
   */
  getEnumValues() {
    const self = this;
    return self._enumValues;
  }

  /**
   * Get the default value.
   *
   * @return {Optional<string|number|boolean>} Default or null if none.
   */
  getDefaultValue() {
    const self = this;
    return self._defaultValue;
  }

  /**
   * Get the scalar type of array items.
   *
   * @return {Optional<string>} Type or null if not an array of scalars.
   */
  getItemsType() {
    const self = this;
    return self._itemsType;
  }

  /**
   * Get the object schema of array items.
   *
   * @return {Optional<Object>} Frozen schema or null if not an array of objects.
   */
  getItemsParams() {
    const self = this;
    return self._itemsParams;
  }

  /**
   * Get the object schema of an object property.
   *
   * @return {Optional<Object>} Frozen schema or null if not an object.
   */
  getObjectParams() {
    const self = this;
    return self._objectParams;
  }
}

/**
 * Builder for the parameter schema of an object taking tool.
 *
 * @example
 * const paramsBuilder = new ToolObjectParamsBuilder();
 * paramsBuilder.addProperty(true, "expression", "string", "Expression to evaluate.");
 * const params = paramsBuilder.build();
 */
class ToolObjectParamsBuilder {
  /**
   * Create a builder with no properties.
   */
  constructor() {
    const self = this;
    /**
     * Properties in the order added.
     *
     * @private
     * @type {Array<ToolProperty>}
     */
    self._properties = [];
  }

  /**
   * Get the properties added so far.
   *
   * @return {Array<ToolProperty>} Frozen copy in the order added.
   */
  getProperties() {
    const self = this;
    return Object.freeze(self._properties.slice());
  }

  /**
   * Add a scalar property. Use ToolPropertyBuilder with addToolProperty for enums, defaults,
   * arrays and nested objects.
   *
   * @param {boolean} required True if the model must provide it.
   * @param {string} name Non-empty name not already added.
   * @param {string} type One of string, number, integer or boolean.
   * @param {string} description Non-empty description for the model.
   */
  addProperty(required, name, type, description) {
    const self = this;
    requireBoolean(required, "Required");
    requireNonEmptyString(name, "Name");
    requireOneOf(type, "Type", PROPERTY_TYPES);
    requireNonEmptyString(description, "Description");

    const propertyBuilder = new ToolPropertyBuilder();
    propertyBuilder.setName(name);
    propertyBuilder.setType(type);
    propertyBuilder.setDescription(description);
    propertyBuilder.setRequired(required);
    self.addToolProperty(propertyBuilder.build());
  }

  /**
   * Add a built property.
   *
   * @param {ToolProperty} toolProperty Property from ToolPropertyBuilder.build whose name was not
   *     already added.
   */
  addToolProperty(toolProperty) {
    const self = this;
    if (!(toolProperty instanceof ToolProperty)) {
      throw new Error("Tool property must be a ToolProperty.");
    } else if (self._properties.some((x) => x.getName() === toolProperty.getName())) {
      throw new Error(`Property ${toolProperty.getName()} was already added.`);
    }
    self._properties.push(toolProperty);
  }

  /**
   * Build the schema. Later changes to this builder do not affect it.
   *
   * @return {Object} Frozen object with type "object", properties and, if any property is
   *     required, a required list.
   */
  build() {
    const self = this;
    const properties = {};
    self._properties.forEach((x) => {
      properties[x.getName()] = self._buildPropertySchema(x);
    });
    const required = self._properties.filter((x) => x.getRequired()).map((x) => x.getName());

    const schema = {type: "object", properties: Object.freeze(properties)};
    if (required.length > 0) {
      schema.required = Object.freeze(required);
    }
    return Object.freeze(schema);
  }

  /**
   * Build the schema of one property.
   *
   * @private
   * @param {ToolProperty} property The property.
   * @return {Object} Frozen schema with the type and description and, where set, enum, default,
   *     items or the nested properties and required list.
   */
  _buildPropertySchema(property) {
    const self = this;
    const schema = {type: property.getType(), description: property.getDescription()};
    property.getEnumValues().doIfPresent((x) => schema.enum = x);
    property.getDefaultValue().doIfPresent((x) => schema.default = x);
    property.getItemsParams().doIfPresent((x) => schema.items = x);
    property.getItemsType().doIfPresent((x) => schema.items = Object.freeze({type: x}));
    property.getObjectParams().doIfPresent((x) => {
      Object.assign(schema, x, {description: property.getDescription()});
    });
    return Object.freeze(schema);
  }
}

/**
 * Reason recorded on a request which was denied because its turn was cancelled.
 *
 * @private
 */
const CANCELLED_REASON = "The turn was cancelled.";

/**
 * States a tool request can be in.
 *
 * @readonly
 * @enum {string}
  *
  * @private
 */
const ToolRequestStatus = Object.freeze({
  PENDING: "pending",
  APPROVED: "approved",
  DENIED: "denied",
});

/**
 * Immutable decision made about a tool request.
  *
  * @private
 */
class ToolDecision {
  /**
   * Create a decision.
   *
   * @param {boolean} isApproved True if the tool may run.
   * @param {string} reason Why it was denied or an empty string.
   */
  constructor(isApproved, reason) {
    const self = this;
    /**
     * True if the tool may run.
     *
     * @private
     * @type {boolean}
     */
    self._isApproved = isApproved;
    /**
     * Why it was denied or empty.
     *
     * @private
     * @type {string}
     */
    self._reason = reason;
    Object.freeze(self);
  }

  /**
   * Determine if the tool may run.
   *
   * @return {boolean} True if approved.
   */
  isApproved() {
    const self = this;
    return self._isApproved;
  }

  /**
   * Get why the request was denied.
   *
   * @return {string} The reason or an empty string.
   */
  getReason() {
    const self = this;
    return self._reason;
  }
}

/**
 * Mutable internal state of a tool request, shared with the code waiting for a decision.
 *
 * Not part of the public API. The first decision wins and later ones are ignored.
  *
  * @private
 */
class ToolRequestState {
  /**
   * Create state for a request.
   *
   * @param {boolean} preApproved True if the request starts out approved.
   */
  constructor(preApproved) {
    const self = this;
    /**
     * One of the ToolRequestStatus values.
     *
     * @private
     * @type {string}
     */
    self._status = ToolRequestStatus.PENDING;
    /**
     * Why the request was denied or empty.
     *
     * @private
     * @type {string}
     */
    self._reason = "";
    /**
     * Resolves the decision.
     *
     * @private
     * @type {function(ToolDecision): void}
     */
    self._resolve = null;
    /**
     * Resolves once a decision is made.
     *
     * @private
     * @type {Promise<ToolDecision>}
     */
    self._promise = new Promise((resolve) => {
      self._resolve = resolve;
    });

    if (preApproved) {
      self.approve();
    }
  }

  /**
   * Get the status.
   *
   * @return {string} One of the ToolRequestStatus values.
   */
  getStatus() {
    const self = this;
    return self._status;
  }

  /**
   * Get why the request was denied.
   *
   * @return {string} The reason or an empty string.
   */
  getReason() {
    const self = this;
    return self._reason;
  }

  /**
   * Get the promise of the decision.
   *
   * @return {Promise<ToolDecision>} Resolves when the request is approved or denied.
   */
  getDecision() {
    const self = this;
    return self._promise;
  }

  /**
   * Approve the request unless a decision was already made.
   */
  approve() {
    const self = this;
    if (self._status === ToolRequestStatus.PENDING) {
      self._status = ToolRequestStatus.APPROVED;
      self._resolve(new ToolDecision(true, ""));
    }
  }

  /**
   * Deny the request unless a decision was already made.
   *
   * @param {string} reason Why it was denied, possibly empty.
   */
  deny(reason) {
    const self = this;
    if (self._status === ToolRequestStatus.PENDING) {
      self._status = ToolRequestStatus.DENIED;
      self._reason = reason;
      self._resolve(new ToolDecision(false, reason));
    }
  }
}

/**
 * A tool call the model made, offered to the user to approve or deny.
 *
 * The first decision wins and any later call to approve or deny does nothing, including once the
 * turn has settled or been cancelled, so a double click is safe.
 *
 * @example
 * agentBuilder.setOnToolProposal((turn, request) => {
 *   if (request.getName() === "calculate") {
 *     request.approve();
 *   } else {
 *     request.deny("Only calculating is allowed.");
 *   }
 * });
 */
class ToolRequest {
  /**
   * Create a request. Made by the Agent.
   *
   * @param {string} id Identifier of the tool call.
   * @param {string} name Name of the tool.
   * @param {Object} args Parsed arguments, which are copied and frozen.
   * @param {ToolRequestState} state Internal state which holds the decision.
   */
  constructor(id, name, args, state) {
    const self = this;
    /**
     * Identifier of the tool call.
     *
     * @private
     * @type {string}
     */
    self._id = id;
    /**
     * Name of the tool.
     *
     * @private
     * @type {string}
     */
    self._name = name;
    /**
     * Deep frozen parsed arguments.
     *
     * @private
     * @type {Object}
     */
    self._arguments = deepFreezeJsonCopy(args, "Arguments");
    /**
     * Shared internal state.
     *
     * @private
     * @type {ToolRequestState}
     */
    self._state = state;
    Object.freeze(self);
  }

  /**
   * Get the identifier of the tool call.
   *
   * @return {string} The id.
   */
  getId() {
    const self = this;
    return self._id;
  }

  /**
   * Get the name of the tool.
   *
   * @return {string} The name.
   */
  getName() {
    const self = this;
    return self._name;
  }

  /**
   * Get the arguments the model gave.
   *
   * @return {Object} Deep frozen parsed arguments.
   */
  getArguments() {
    const self = this;
    return self._arguments;
  }

  /**
   * Get the status of the request.
   *
   * @return {string} "pending", "approved" or "denied".
   */
  getStatus() {
    const self = this;
    return self._state.getStatus();
  }

  /**
   * Get why the request was denied.
   *
   * @return {string} The reason or an empty string if there was none or it was not denied.
   */
  getReason() {
    const self = this;
    return self._state.getReason();
  }

  /**
   * Let the tool run. Does nothing if a decision was already made.
   */
  approve() {
    const self = this;
    self._state.approve();
  }

  /**
   * Stop the tool from running, which also ends the turn. Does nothing if a decision was already
   * made.
   *
   * @param {string=} reason Optional reason which is reported in the turn log.
   */
  deny(reason) {
    const self = this;
    if (reason !== undefined) {
      requireString(reason, "Reason");
    }
    self._state.deny(getStringOrDefault(reason, ""));
  }

  /**
   * Get the promise of the decision. Package-internal, used by Agent.
   *
   * @private
   * @return {Promise<ToolDecision>} Resolves when the request is approved or denied.
   */
  _getDecision() {
    const self = this;
    return self._state.getDecision();
  }
}

/**
 * Immutable pairing of a call the model made with the request offered for it.
 *
 * The request is empty for a call which is answered without running, such as an unknown tool or a
 * call beyond the turn limit. The call is the checked call the Agent keeps for the request.
 *
 * @example
 * const pair = new ToolRequestAndCall(makeOptionalOf(request), prepared);
 * pair.getRequest();  // Optional of the ToolRequest, or empty.
 * pair.getCall();  // The prepared call.
  *
  * @private
 */
class ToolRequestAndCall {
  /**
   * Create a pair. Made by the Agent.
   *
   * @param {Optional<ToolRequest>} request The request, or empty if the call cannot run.
   * @param {Object} call The prepared call, which has a getCall function.
   */
  constructor(request, call) {
    const self = this;
    /**
     * The request.
     *
     * @private
     * @type {Optional<ToolRequest>}
     */
    self._request = request;
    /**
     * The prepared call.
     *
     * @private
     * @type {Object}
     */
    self._call = call;
    Object.freeze(self);
  }

  /**
   * Get the request.
   *
   * @return {Optional<ToolRequest>} The request, or empty if the call cannot run.
   */
  getRequest() {
    const self = this;
    return self._request;
  }

  /**
   * Get the call.
   *
   * @return {Object} The prepared call.
   */
  getCall() {
    const self = this;
    return self._call;
  }
}

export {
  CANCELLED_REASON,
  NoOpAbortSignal,
  Tool,
  ToolAbortSignal,
  ToolBuilder,
  ToolCall,
  ToolDecision,
  ToolObjectParamsBuilder,
  ToolProperty,
  ToolPropertyBuilder,
  ToolRequest,
  ToolRequestAndCall,
  ToolRequestState,
  ToolRequestStatus,
  ToolResult,
  toAbortSignalView,
};
