/**
 * A request from a model to run a tool.
 *
 * @license BSD, see LICENSE.md.
 */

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

export {ToolCall};
