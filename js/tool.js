/**
 * Tools which an agent offers to a model, the helpers to build their parameter schemas and the
 * calls a model makes to them.
 *
 * @license BSD, see LICENSE.md.
 */

import {
  getStringOrDefault,
  isObject,
  parseJsonOrDefault,
  requireBoolean,
  requireFunction,
  requireNonEmptyString,
  requireOneOf,
  requireToolName,
  requireToolParams,
} from "./validation.js";

/**
 * Parameter schema of a tool which takes no arguments.
 */
const EMPTY_PARAMS = Object.freeze({type: "object", properties: Object.freeze({})});

/**
 * Make a deep frozen JSON copy of a value.
 *
 * @param {*} value JSON serializable value.
 * @param {string} name Name of the parameter for the error message.
 * @return {*} Deep frozen copy.
 */
function deepFreezeJsonCopy(value, name) {
  const tryStringify = () => {
    try {
      return JSON.stringify(value);
    } catch (e) {
      return undefined;
    }
  };

  const tryCopy = () => {
    return parseJsonOrDefault(tryStringify(), undefined);
  };

  const freeze = (x) => {
    if (isObject(x)) {
      Object.values(x).forEach(freeze);
      Object.freeze(x);
    }
    return x;
  };

  const copy = tryCopy();
  if (copy === undefined) {
    throw new Error(`${name} must be JSON serializable.`);
  }
  return freeze(copy);
}

/**
 * Default onError which reports the error message as JSON.
 *
 * @param {Error} error The failure.
 * @return {string} JSON text sent to the model.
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
    /** @private {string} Text returned to the model. */
    self._text = text;
    /** @private {boolean} True if the tool raised an error. */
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
    /** @private {string} Name the model uses to call the tool. */
    self._name = builder.getName();
    /** @private {string} Description shown to the model. */
    self._description = builder.getDescription();
    /** @private {Object} Frozen JSON schema of the arguments. */
    self._params = builder.getParams();
    /** @private {function(Object): *} Function which does the work. */
    self._execute = builder.getExecute();
    /** @private {function(Error): string} Function turning a failure into text. */
    self._onError = builder.getOnError();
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
   * @return {function(Object): *} The function.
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
   * Run the tool. Never rejects: a failure is turned into text by onError.
   *
   * A string result is used as is, undefined or null become an empty string and anything else
   * is written out as JSON.
   *
   * @example
   * const result = await tool.run({expression: "5 + 5"});
   *
   * @param {Object} args Parsed arguments.
   * @return {Promise<ToolResult>} Text for the model and whether it is an error.
   */
  async run(args) {
    const self = this;

    const outcome = await self._tryExecute(args);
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
   * @return {Promise<{text: ?string, error: *}>} Text on success or the thrown value on failure.
   */
  async _tryExecute(args) {
    const self = this;
    try {
      const value = await self._execute(args);
      if (typeof value === "string") {
        return {text: value, error: null};
      } else if (value === undefined || value === null) {
        return {text: "", error: null};
      } else {
        return {text: JSON.stringify(value), error: null};
      }
    } catch (e) {
      return {text: null, error: e};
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
    /** @private {string|null} Tool name or null if unset. */
    self._name = null;
    /** @private {string|null} Description or null if unset. */
    self._description = null;
    /** @private {Object} Frozen JSON schema of the arguments. */
    self._params = EMPTY_PARAMS;
    /** @private {function(Object): *|null} Function which does the work or null if unset. */
    self._execute = null;
    /** @private {function(Error): string} Function turning a failure into text. */
    self._onError = defaultOnError;
  }

  /**
   * Get the name.
   *
   * @return {string|null} Name or null if not set.
   */
  getName() {
    const self = this;
    return self._name;
  }

  /**
   * Get the description.
   *
   * @return {string|null} Description or null if not set.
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
   * @return {function(Object): *|null} Function or null if not set.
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
   * Set the name the model uses to call the tool.
   *
   * @param {string} name 1 to 64 letters, digits, underscores or hyphens.
   */
  setName(name) {
    const self = this;
    requireToolName(name, "Name");
    self._name = name;
  }

  /**
   * Set the description shown to the model.
   *
   * @param {string} description Non-empty description.
   */
  setDescription(description) {
    const self = this;
    requireNonEmptyString(description, "Description");
    self._description = description;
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
   * @param {function(Object): *} execute Takes the parsed arguments and returns a string (or
   *     a promise of one). Other values are written out as JSON.
   */
  setExecute(execute) {
    const self = this;
    requireFunction(execute, "Execute");
    self._execute = execute;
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
   * Build the tool.
   *
   * @return {Tool} The new tool.
   */
  build() {
    const self = this;
    if (self._name === null) {
      throw new Error("Name must be set.");
    } else if (self._description === null) {
      throw new Error("Description must be set.");
    } else if (self._execute === null) {
      throw new Error("Execute must be set.");
    }
    return new Tool(self);
  }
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
    /** @private {string} Identifier the tool result must echo. */
    self._id = id;
    /** @private {string} Name of the requested tool. */
    self._name = name;
    /** @private {string} Raw JSON text of the arguments. */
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

/** Property types addProperty accepts. */
const PROPERTY_TYPES = Object.freeze(["string", "number", "integer", "boolean"]);

/**
 * Immutable property of a tool's arguments.
 *
 * @example
 * const property = builder.getProperties()[0];
 * property.getName();
 */
class ToolProperty {
  /**
   * Create a property.
   *
   * @param {string} name Property name.
   * @param {string} type JSON schema type.
   * @param {string} description Description for the model.
   * @param {boolean} required True if the model must provide it.
   */
  constructor(name, type, description, required) {
    const self = this;
    /** @private {string} Property name. */
    self._name = name;
    /** @private {string} JSON schema type. */
    self._type = type;
    /** @private {string} Description for the model. */
    self._description = description;
    /** @private {boolean} True if the model must provide it. */
    self._required = required;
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
    /** @private {Array<ToolProperty>} Properties in the order added. */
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
   * Add a property. Arrays and nested objects are not supported here so pass a plain object
   * to ToolBuilder.setParams for those.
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

    if (self._properties.some((x) => x.getName() === name)) {
      throw new Error(`Property ${name} was already added.`);
    }
    self._properties.push(new ToolProperty(name, type, description, required));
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
      properties[x.getName()] = Object.freeze({type: x.getType(), description: x.getDescription()});
    });
    const required = self._properties.filter((x) => x.getRequired()).map((x) => x.getName());

    const schema = {type: "object", properties: Object.freeze(properties)};
    if (required.length > 0) {
      schema.required = Object.freeze(required);
    }
    return Object.freeze(schema);
  }
}

export {
  Tool,
  ToolBuilder,
  ToolCall,
  ToolObjectParamsBuilder,
  ToolProperty,
  ToolResult,
  deepFreezeJsonCopy,
};
