/**
 * Pure helpers for the HTTP headers of the stateless MCP client: encoding values and reading the
 * x-mcp-header annotations of tool schemas.
 *
 * @license BSD, see LICENSE.md.
 */

import {Optional, makeEmpty, makeOptionalOf} from "./optional.js";

import {isObject, isPlainObject} from "./validation.js";

/**
 * Prefix of the headers which mirror tool arguments.
 *
 * @private
 */
const PARAM_HEADER_PREFIX = "Mcp-Param-";

/**
 * Most levels of a tool schema which are searched for x-mcp-header.
 *
 * @private
 */
const MAX_SCHEMA_DEPTH = 64;

/**
 * The name of the annotation which mirrors an argument into a header.
 *
 * @private
 */
const ANNOTATION = "x-mcp-header";

/**
 * Names which hold a map of schemas by name, so that its keys are not schema keywords.
 *
 * @private
 */
const SCHEMA_MAP_KEYS = Object.freeze(["properties", "$defs", "definitions", "patternProperties"]);

/**
 * Names which hold data, not schemas.
 *
 * @private
 */
const SCHEMA_DATA_KEYS = Object.freeze(["enum", "const", "default", "examples"]);

/**
 * Schema types an annotated parameter may have.
 *
 * @private
 */
const ANNOTATED_TYPES = Object.freeze(["string", "integer", "boolean"]);

/**
 * What a header name given by x-mcp-header must look like: a non-empty RFC 9110 token.
 *
 * @private
 */
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Determine if text can be sent as an HTTP header value as it is.
 *
 * Every character must be printable ASCII, a space or a tab, the text must not start or end with
 * a space or tab and must not look like an encoded value (start with =?base64? and end with ?=).
 *
 * @example
 * isHeaderSafe("us-west1");  // true
 * isHeaderSafe(" padded ");  // false
 *
 * @param {string} text The text to check.
 * @return {boolean} True if the text needs no encoding.
  *
  * @private
 */
function isHeaderSafe(text) {
  const isSentinel = text.startsWith("=?base64?") && text.endsWith("?=");
  const isPlain = /^[\x21-\x7E]([\x20\x09\x21-\x7E]*[\x21-\x7E])?$/.test(text);
  return (text === "" || isPlain) && !isSentinel;
}

/**
 * Get text as an HTTP header value, encoding it as =?base64?...?= when it is not safe as it is.
 *
 * @example
 * encodeHeaderValue("Hello, 世界");  // "=?base64?SGVsbG8sIOS4lueVjA==?="
 * encodeHeaderValue("us-west1");  // "us-west1"
 *
 * @param {string} text The text to send.
 * @return {string} The text or its encoding.
  *
  * @private
 */
function encodeHeaderValue(text) {
  if (isHeaderSafe(text)) {
    return text;
  } else {
    const bytes = new TextEncoder().encode(text);
    const binary = Array.from(bytes, (b) => String.fromCharCode(b)).join("");
    return "=?base64?" + btoa(binary) + "?=";
  }
}

/**
 * Immutable description of one tool argument which is also sent as an HTTP header.
 *
 * @example
 * const header = getToolHeaders(schema).getHeaders()[0];
 * header.getHeaderName();  // "Mcp-Param-Region"
  *
  * @private
 */
class McpToolHeader {
  /**
   * Create a description.
   *
   * @param {string} name The name from the x-mcp-header annotation.
   * @param {Array<string>} path The property names leading to the argument, copied.
   */
  constructor(name, path) {
    const self = this;
    /**
     * The name from the annotation.
     *
     * @private
     * @type {string}
     */
    self._name = name;
    /**
     * Frozen property names leading to the argument.
     *
     * @private
     * @type {Array<string>}
     */
    self._path = Object.freeze([...path]);
    Object.freeze(self);
  }

  /**
   * Get the name.
   *
   * @return {string} The name from the annotation.
   */
  getName() {
    const self = this;
    return self._name;
  }

  /**
   * Get the name of the HTTP header.
   *
   * @return {string} Mcp-Param- followed by the name.
   */
  getHeaderName() {
    const self = this;
    return PARAM_HEADER_PREFIX + self._name;
  }

  /**
   * Get the path of the argument.
   *
   * @return {Array<string>} Frozen property names from the root of the arguments.
   */
  getPath() {
    const self = this;
    return self._path;
  }
}

/**
 * Immutable result of reading the x-mcp-header annotations of a tool schema.
 *
 * @example
 * const result = getToolHeaders(definition.getInputSchema());
 * result.getProblem().getIsPresent();  // false if the annotations are valid
  *
  * @private
 */
class McpToolHeaders {
  /**
   * Create a result.
   *
   * @param {Array<McpToolHeader>} headers The annotated arguments, copied.
   * @param {string|null} problem Why the annotations are invalid, or null if they are valid.
   */
  constructor(headers, problem) {
    const self = this;
    /**
     * Frozen annotated arguments.
     *
     * @private
     * @type {Array<McpToolHeader>}
     */
    self._headers = Object.freeze([...headers]);
    /**
     * Why the annotations are invalid or null.
     *
     * @private
     * @type {Optional<string>}
     */
    self._problem = problem === null || problem === undefined ?
      makeEmpty() : makeOptionalOf(problem);
    Object.freeze(self);
  }

  /**
   * Get the annotated arguments.
   *
   * @return {Array<McpToolHeader>} Frozen array, empty if the tool has none or is invalid.
   */
  getHeaders() {
    const self = this;
    return self._headers;
  }

  /**
   * Get the problem.
   *
   * @return {Optional<string>} Why the annotations are invalid or null if they are valid.
   */
  getProblem() {
    const self = this;
    return self._problem;
  }
}

/**
 * Collects the annotations while a schema is walked, keeping the first problem.
  *
  * @private
 */
class SchemaWalker {
  /**
   * Create an empty walker.
   *
   * @example
   * const walker = new SchemaWalker();
   */
  constructor() {
    const self = this;
    /**
     * The annotations found.
     *
     * @private
     * @type {Array<McpToolHeader>}
     */
    self._headers = [];
    /**
     * Lowercase names already used.
     *
     * @private
     * @type {Set<string>}
     */
    self._names = new Set();
    /**
     * The first problem or null.
     *
     * @private
     * @type {Optional<string>}
     */
    self._problem = makeEmpty();
  }

  /**
   * Record a problem unless one was already found.
   *
   * @example
   * walker._fail("schema too deeply nested.");
   *
   * @private
   * @param {string} text What is wrong.
   */
  _fail(text) {
    const self = this;
    if (!self._problem.getIsPresent()) {
      self._problem = makeOptionalOf(text);
    }
  }

  /**
   * Check the annotation of one schema and record it.
   *
   * @example
   * walker._check({type: "string", "x-mcp-header": "Region"}, ["region"], true);
   *
   * @private
   * @param {Object} node The schema which has the annotation.
   * @param {Array<string>} path The keys leading to the schema.
   * @param {boolean} isReachable True if the schema is the root or a property of a reachable one.
   */
  _check(node, path, isReachable) {
    const self = this;
    const value = node[ANNOTATION];
    const where = path.length === 0 ? "(root)" : path.join(".");
    const prefix = `${ANNOTATION} "${String(value)}" at ${where}: `;
    if (!isReachable || path.length === 0) {
      self._fail(prefix + "only properties reached through properties may have it.");
    } else if (typeof value !== "string" || !HEADER_TOKEN.test(value)) {
      self._fail(prefix + "the name must be a non-empty HTTP header token.");
    } else if (!ANNOTATED_TYPES.includes(node.type)) {
      self._fail(prefix + "the type must be string, integer or boolean.");
    } else if (self._names.has(value.toLowerCase())) {
      self._fail(prefix + "the name is used more than once.");
    } else {
      self._names.add(value.toLowerCase());
      self._headers.push(new McpToolHeader(value, path));
    }
  }

  /**
   * Walk a JSON schema value looking for annotations.
   *
   * @example
   * walker.walk(schema, [], true, 0);
   *
   * @param {*} node The value.
   * @param {Array<string>} path The keys leading to it.
   * @param {boolean} isReachable True if it is the root or a property of a reachable schema.
   * @param {number} depth How deep it is.
   */
  walk(node, path, isReachable, depth) {
    const self = this;
    if (self._problem.getIsPresent() || !isObject(node)) {
      return;
    } else if (depth > MAX_SCHEMA_DEPTH) {
      self._fail("schema too deeply nested.");
    } else if (Array.isArray(node)) {
      node.forEach((x, i) => self.walk(x, [...path, String(i)], false, depth + 1));
    } else {
      if (Object.prototype.hasOwnProperty.call(node, ANNOTATION)) {
        self._check(node, path, isReachable);
      }
      Object.entries(node).forEach(([key, value]) => self._walkEntry(key, value, path, {
        isReachable: isReachable,
        depth: depth,
      }));
    }
  }

  /**
   * Walk one keyword of a schema.
   *
   * @example
   * walker._walkEntry("properties", {}, [], {isReachable: true, depth: 0});
   *
   * @private
   * @param {string} key The keyword.
   * @param {*} value The value of the keyword.
   * @param {Array<string>} path The keys leading to the schema.
   * @param {{isReachable: boolean, depth: number}} state Where the schema is.
   */
  _walkEntry(key, value, path, state) {
    const self = this;
    if (SCHEMA_DATA_KEYS.includes(key)) {
      return;
    } else if (SCHEMA_MAP_KEYS.includes(key) && isPlainObject(value)) {
      const isProperties = key === "properties" && state.isReachable;
      Object.entries(value).forEach(([name, child]) => {
        const childPath = isProperties ? [...path, name] : [...path, key, name];
        self.walk(child, childPath, isProperties, state.depth + 2);
      });
    } else {
      self.walk(value, [...path, key], false, state.depth + 1);
    }
  }

  /**
   * Get the annotations found.
   *
   * @example
   * walker.getHeaders();  // []
   *
   * @return {Array<McpToolHeader>} The annotations, in the order found.
   */
  getHeaders() {
    const self = this;
    return self._headers;
  }

  /**
   * Get the first problem found.
   *
   * @example
   * walker.getProblem().getIsPresent();  // false
   *
   * @return {Optional<string>} The problem or null if there was none.
   */
  getProblem() {
    const self = this;
    return self._problem;
  }
}

/**
 * Read the x-mcp-header annotations of the input schema of a tool.
 *
 * An annotation is valid on a property reached from the root only through properties, with a
 * type of string, integer or boolean and a name which is an HTTP header token not used by
 * another annotation of the tool (compared without case). A schema with any other annotation is
 * invalid as a whole, giving no headers and the first problem found.
 *
 * @example
 * const region = {type: "string", "x-mcp-header": "Region"};
 * const schema = {type: "object", properties: {region: region}};
 * getToolHeaders(schema).getHeaders()[0].getHeaderName();  // "Mcp-Param-Region"
 *
 * @param {*} inputSchema The input schema of a tool, which has no annotations if not an object.
 * @return {McpToolHeaders} The annotations or the problem.
  *
  * @private
 */
function getToolHeaders(inputSchema) {
  const walker = new SchemaWalker();
  walker.walk(inputSchema, [], true, 0);
  if (!walker.getProblem().getIsPresent()) {
    return new McpToolHeaders(walker.getHeaders(), null);
  } else {
    return new McpToolHeaders([], walker.getProblem().get());
  }
}

/**
 * Get the text a tool argument is sent as in a header.
 *
 * @example
 * getHeaderText(true);  // "true"
 *
 * @param {*} value The argument, which is not undefined or null.
 * @return {Optional<string>} The text or null if the value cannot be sent in a header.
  *
  * @private
 */
function getHeaderText(value) {
  if (typeof value === "string") {
    return makeOptionalOf(value);
  } else if (typeof value === "boolean") {
    return makeOptionalOf(value ? "true" : "false");
  } else if (Number.isSafeInteger(value)) {
    return makeOptionalOf(String(value));
  } else {
    return makeEmpty();
  }
}

/**
 * Get the value at the end of a path of property names, descending only through objects.
 *
 * @example
 * getAtPath({a: {b: 1}}, ["a", "b"]);  // 1
 *
 * @param {Object} args The arguments.
 * @param {Array<string>} path Property names.
 * @return {*} The value or undefined if any step is missing or not an object.
  *
  * @private
 */
function getAtPath(args, path) {
  let current = args;
  path.forEach((key) => {
    current = isPlainObject(current) ? current[key] : undefined;
  });
  return current;
}

export {
  McpToolHeader,
  McpToolHeaders,
  PARAM_HEADER_PREFIX,
  SchemaWalker,
  encodeHeaderValue,
  getAtPath,
  getHeaderText,
  getToolHeaders,
  isHeaderSafe,
};
