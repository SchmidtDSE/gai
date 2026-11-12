/**
 * Helper to build the parameter schema of a tool.
 *
 * @license BSD, see LICENSE.md.
 */

import {requireBoolean, requireNonEmptyString, requireOneOf} from "./validation.js";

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

export {ToolObjectParamsBuilder, ToolProperty};
