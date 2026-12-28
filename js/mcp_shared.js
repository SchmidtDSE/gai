/**
 * Parts of the MCP client which do not depend on the protocol revision: JSON-RPC and SSE parsing,
 * the error and tool definition types, the HTTP exchange and the tool helpers.
 *
 * @license BSD, see LICENSE.md.
 */

import {ToolAbortSignal, ToolBuilder, toAbortSignalView} from "./tool.js";
import {Optional, makeEmpty, makeOptionalOf} from "./support.js";
import {
  deepFreezeJsonCopy,
  getArrayOrDefault,
  getIfNoneOrDefault,
  getStringOrDefault,
  isObject,
  makeAbortError,
  makeTimeoutAbortError,
  raceAbort,
  requireNonEmptyString,
  requireStringArray,
  requireToolName,
  tryParseJson,
} from "./validation.js";

/**
 * Text returned for a tool result which holds nothing to show.
 *
 * @private
 */
const EMPTY_RESULT_TEXT = "The tool returned no content.";

/**
 * Message for text which cannot be parsed as JSON.
 *
 * @private
 */
const NOT_VALID_JSON_ERROR_START = "was not valid JSON:";

/**
 * Make the JSON text of a JSON-RPC request.
 *
 * @example
 * makeJsonRpcRequest(1, "tools/list", {});
 * // "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"params\":{}}"
 *
 * @param {number} id Identifier the response will carry.
 * @param {string} method The method name like tools/call.
 * @param {Object=} params Parameters, left out if undefined.
 * @return {string} JSON text of the request.
  *
  * @private
 */
function makeJsonRpcRequest(id, method, params) {
  return JSON.stringify({jsonrpc: "2.0", id: id, method: method, params: params});
}

/**
 * Make the JSON text of a JSON-RPC notification, which has no id and is not answered.
 *
 * @example
 * makeJsonRpcNotification("notifications/initialized");
 *
 * @param {string} method The method name like notifications/initialized.
 * @param {Object=} params Parameters, left out if undefined.
 * @return {string} JSON text of the notification.
  *
  * @private
 */
function makeJsonRpcNotification(method, params) {
  return JSON.stringify({jsonrpc: "2.0", method: method, params: params});
}

/**
 * Reads a server-sent events body into the data of each event.
 *
 * Lines may end in CRLF, LF or CR, comment lines start with a colon, the data lines of an event
 * are joined with a newline and events without data (like an empty priming event) are dropped.
 *
 * @example
 * const reader = new ServerSentEventDataReader("data: {\"a\": 1}\n\n: comment\n\ndata:\n\n");
 * reader.getEventData();  // ["{\"a\": 1}"]
  *
  * @private
 */
class ServerSentEventDataReader {
  /**
   * Create a reader and read the body.
   *
   * @example
   * const reader = new ServerSentEventDataReader("data: a\n\n");
   *
   * @param {string} body The text of the event stream.
   */
  constructor(body) {
    const self = this;
    /**
     * The data of each event read which has some, in order.
     *
     * @private
     * @type {Array<string>}
     */
    self._events = [];
    /**
     * The data lines of the event being read.
     *
     * @private
     * @type {Array<string>}
     */
    self._dataLines = [];

    body.split(/\r\n|\r|\n/).forEach((line) => self._readLine(line));
    self._flush();
  }

  /**
   * Get the data of each event.
   *
   * @example
   * new ServerSentEventDataReader("data: a\n\n").getEventData();  // ["a"]
   *
   * @return {Array<string>} The data of each event which has some, in order.
   */
  getEventData() {
    const self = this;
    return self._events;
  }

  /**
   * Read one line of the stream.
   *
   * @example
   * self._readLine("data: a");
   *
   * @private
   * @param {string} line The line without its ending.
   */
  _readLine(line) {
    const self = this;
    if (line === "") {
      self._flush();
    } else if (line.startsWith("data:")) {
      self._dataLines.push(line.substring(5).replace(/^ /, ""));
    }
  }

  /**
   * Finish the event being read, keeping its data if it has any.
   *
   * @example
   * self._flush();
   *
   * @private
   */
  _flush() {
    const self = this;
    const data = self._dataLines.join("\n");
    if (data !== "") {
      self._events.push(data);
    }
    self._dataLines = [];
  }
}

/**
 * Gets the JSON-RPC response to a request from an HTTP response.
 *
 * A response with an application/json content type holds the message itself. One with
 * text/event-stream holds events from which the message with the request's id is picked,
 * ignoring empty events, comments and notifications. The message holds either result or error.
 *
 * @example
 * const message = new JsonRpcResponseParser(response, 1).getMessage();
 * message.result;
  *
  * @private
 */
class JsonRpcResponseParser {
  /**
   * Create a parser.
   *
   * @example
   * const parser = new JsonRpcResponseParser(response, 1);
   *
   * @param {{getHeader: function(string): ?string, getBody: function(): string}} response The
   *     HTTP response, like TransportResponse.
   * @param {number} id The id of the request which was sent.
   */
  constructor(response, id) {
    const self = this;
    /**
     * Response.
     *
     * @private
     * @type {{getHeader: function(string): ?string, getBody: function(): string}}
     */
    self._response = response;
    /**
     * The id of the request which was sent.
     *
     * @private
     * @type {number}
     */
    self._id = id;
  }

  /**
   * Get the JSON-RPC response message.
   *
   * @example
   * const message = parser.getMessage();
   *
   * @return {Object} The JSON-RPC response message.
   * @throws {Error} If the content type is unsupported, the body is not valid JSON or there is no
   *     response with that id.
   */
  getMessage() {
    const self = this;
    const contentType = getStringOrDefault(
      self._response.getHeader("content-type").getValueOrDefault(""),
      "",
    ).toLowerCase();
    const body = self._response.getBody();
    const message = self._parseMessage(contentType, body);
    return message.doIf(
      (parsed) => parsed,
      () => {
        throw new Error(`MCP response held no response to request ${self._id}.`);
      },
    );
  }

  /**
   * Parse the message out of the body, expecting the given content type.
   *
   * @private
   * @param {string} contentType Lower-cased content type of the response.
   * @param {string} body The body.
   * @return {Optional<Object>} The message, or empty if there is no response to the request.
   * @throws {Error} If the content type is unsupported, the body is not valid JSON or there is
   *     no response with that id.
   */
  _parseMessage(contentType, body) {
    const self = this;
    if (contentType.includes("application/json")) {
      return self._readJson(body);
    } else if (contentType.includes("text/event-stream")) {
      return self._readEventStream(body);
    } else {
      throw new Error(`MCP response had an unsupported content type: ${contentType}`);
    }
  }

  /**
   * Read the message from an application/json body.
   *
   * @example
   * const message = self._readJson("{\"jsonrpc\": \"2.0\", \"id\": 1, \"result\": {}}");
   *
   * @private
   * @param {string} body The body.
   * @return {Optional<Object>} The message or null if the body is not a response to the request.
   */
  _readJson(body) {
    const self = this;
    const parsed = self._parseText(body, "response");
    return self._getIsResponseTo(parsed) ? makeOptionalOf(parsed) : makeEmpty();
  }

  /**
   * Read the message from a text/event-stream body.
   *
   * @example
   * const message = self._readEventStream("data: {\"id\": 1, \"result\": {}}\n\n");
   *
   * @private
   * @param {string} body The body.
   * @return {Optional<Object>} The last event which is a response to the request, or empty.
   */
  _readEventStream(body) {
    const self = this;
    const matches = new ServerSentEventDataReader(body)
      .getEventData()
      .map((x) => self._parseText(x, "event"))
      .filter((x) => self._getIsResponseTo(x));
    return matches.length > 0 ? makeOptionalOf(matches[matches.length - 1]) : makeEmpty();
  }

  /**
   * Parse text which should be JSON, failing with a message describing what it was.
   *
   * @example
   * self._parseText("{\"id\": 1}", "response");  // {id: 1}
   *
   * @private
   * @param {string} text The text to parse.
   * @param {string} description What the text is, for the error message.
   * @return {*} The parsed value.
   * @throws {Error} If the text is not valid JSON.
   */
  _parseText(text, description) {
    const parsed = tryParseJson(text);
    if (!parsed.getIsValid()) {
      const detail = parsed.getErrorMessage().getValue();
      throw new Error([`MCP ${description}`, NOT_VALID_JSON_ERROR_START, detail].join(" "));
    } else {
      return parsed.getValue();
    }
  }

  /**
   * Check if a parsed JSON value is the response to the request.
   *
   * @example
   * self._getIsResponseTo({jsonrpc: "2.0", id: 1, result: {}});  // true when the id is 1
   *
   * @private
   * @param {*} message The parsed JSON.
   * @return {boolean} True if the message has the id and holds a result or an error.
   */
  _getIsResponseTo(message) {
    const self = this;
    if (!isObject(message) || message.id !== self._id) {
      return false;
    } else if (message.result !== undefined || isObject(message.error)) {
      return true;
    } else {
      return false;
    }
  }
}

/**
 * Get the text of a tool call result.
 *
 * The text items of the content are joined with a newline. Without any, the structured content
 * is written out as JSON and without that a fixed text says there was no content. Images, audio
 * and resources are not included. Structured content is an object only unless any JSON value
 * is allowed (revision 2026-07-28 types it as unknown), when everything but undefined and null is
 * written out.
 *
 * @example
 * getResultText({content: [{type: "text", text: "a"}, {type: "text", text: "b"}]});  // "a\nb"
 * getResultText({content: []});  // "The tool returned no content."
 *
 * @param {*} result The result of tools/call.
 * @param {boolean=} isAnyStructuredAllowed True to accept structured content of any JSON type.
 * @return {string} The text of the result.
  *
  * @private
 */
function getResultText(result, isAnyStructuredAllowed) {
  const safeResult = isObject(result) ? result : {};
  const texts = getArrayOrDefault(safeResult.content, [])
    .filter((x) => isObject(x) && x.type === "text" && typeof x.text === "string")
    .map((x) => x.text);

  const structured = safeResult.structuredContent;
  let isStructured = isObject(structured);
  if (isAnyStructuredAllowed === true) {
    isStructured = getIfNoneOrDefault(structured, null) !== null;
  }

  if (texts.length > 0) {
    return texts.join("\n");
  } else if (isStructured) {
    return JSON.stringify(safeResult.structuredContent);
  } else {
    return EMPTY_RESULT_TEXT;
  }
}

/**
 * Default seconds a request may take.
 *
 * @private
 */
const DEFAULT_REQUEST_TIMEOUT_SECONDS = 300;

/**
 * Most pages of tools which listTools follows before giving up.
 *
 * @private
 */
const MAX_TOOL_PAGES = 100;

/**
 * Input schema of a tool which has none or whose schema is not an object schema.
 *
 * @private
 */
const EMPTY_SCHEMA = deepFreezeJsonCopy({type: "object", properties: {}}, "Schema");

/**
 * Error reported by an MCP server, either as a JSON-RPC error or as a tool result with isError.
 *
 * @example
 * try {
 *   await client.callTool("query", {});
 * } catch (e) {
 *   e.getCode();  // Optional of the JSON-RPC code, or empty
 * }
 */
class McpError extends Error {
  /**
   * Create an error.
   *
   * @param {string} message What went wrong.
   * @param {number|null=} code The JSON-RPC error code or null if there is none.
   * @param {*=} data JSON data sent with the error or null if there is none.
   */
  constructor(message, code, data) {
    super(message);
    const self = this;
    self.name = "McpError";
    /**
     * The JSON-RPC error code or null.
     *
     * @private
     * @type {Optional<number>}
     */
    self._code = Number.isInteger(code) ? makeOptionalOf(code) : makeEmpty();
    /**
     * Deep frozen data from the server or null.
     *
     * @private
     * @type {*}
     */
    self._data = getIfNoneOrDefault(data, null) === null ? null : deepFreezeJsonCopy(data, "Data");
    Object.freeze(self);
  }

  /**
   * Get the JSON-RPC error code.
   *
   * @return {Optional<number>} The code or null if the error did not come with one.
   */
  getCode() {
    const self = this;
    return self._code;
  }

  /**
   * Get the data the server sent with the error.
   *
   * @return {*} Frozen JSON data or null.
   */
  getData() {
    const self = this;
    return self._data;
  }
}

/**
 * Immutable description of a tool offered by an MCP server.
 *
 * @example
 * const definitions = await client.listTools();
 * definitions[0].getName();
 */
class McpToolDefinition {
  /**
   * Create a definition.
   *
   * @param {string} name The name of the tool on the server.
   * @param {string} description What the tool does, which may be blank.
   * @param {Object} inputSchema JSON schema of the arguments, copied and deep frozen. A value
   *     which is not an object schema is replaced by an empty object schema.
   * @param {Object|undefined} annotations Annotations of the tool, copied and deep frozen. A
   *     value which is not an object is ignored. Callers which do not read annotations may omit
   *     the parameter.
   */
  constructor(name, description, inputSchema, annotations) {
    const self = this;
    requireNonEmptyString(name, "Name");
    const hasSchema = isObject(inputSchema) && inputSchema.type === "object";
    /**
     * The name of the tool.
     *
     * @private
     * @type {string}
     */
    self._name = name;
    /**
     * The description, empty if the server gave none.
     *
     * @private
     * @type {string}
     */
    self._description = getStringOrDefault(description, "");
    /**
     * Deep frozen JSON schema of the arguments.
     *
     * @private
     * @type {Object}
     */
    self._inputSchema = hasSchema ? deepFreezeJsonCopy(inputSchema, "Input schema") : EMPTY_SCHEMA;
    /**
     * Deep frozen annotations of the tool, empty if the server gave none or they were not
     * an object.
     *
     * @private
     * @type {Optional<Object>}
     */
    self._annotations = self._prepareAnnotations(annotations);
    Object.freeze(self);
  }

  /**
   * Prepare the annotations of the tool.
   *
   * @private
   * @param {*} annotations The annotations the server gave, if any.
   * @return {Optional<Object>} The deep frozen annotations, or empty when not an object.
   */
  _prepareAnnotations(annotations) {
    if (isObject(annotations)) {
      return makeOptionalOf(deepFreezeJsonCopy(annotations, "Annotations"));
    } else {
      return makeEmpty();
    }
  }

  /**
   * Get the name.
   *
   * @return {string} The name of the tool.
   */
  getName() {
    const self = this;
    return self._name;
  }

  /**
   * Get the description.
   *
   * @return {string} What the tool does or an empty string.
   */
  getDescription() {
    const self = this;
    return self._description;
  }

  /**
   * Get the schema of the arguments.
   *
   * @return {Object} Deep frozen JSON schema.
   */
  getInputSchema() {
    const self = this;
    return self._inputSchema;
  }

  /**
   * Get the annotations of the tool.
   *
   * @return {Optional<Object>} Deep frozen annotations, or null if the server gave none.
   */
  getAnnotations() {
    const self = this;
    return self._annotations;
  }

  /**
   * Determine if the server annotates the tool as read-only.
   *
   * @return {boolean} True if annotations mark the tool read-only (readOnlyHint is true).
   */
  getIsReadOnlyHint() {
    const self = this;
    return self._annotations.doIf(
      (x) => x.readOnlyHint === true,
      () => false,
    );
  }
}

/**
 * Immutable pairing of the result of a request with the HTTP response which carried it.
  *
  * @private
 */
class McpReply {
  /**
   * Create a reply.
   *
   * @param {*} result The result member of the JSON-RPC response.
   * @param {TransportResponse} response The HTTP response which held it.
   */
  constructor(result, response) {
    const self = this;
    /**
     * The result member of the JSON-RPC response.
     *
     * @private
     * @type {*}
     */
    self._result = result;
    /**
     * The HTTP response which held it.
     *
     * @private
     * @type {TransportResponse}
     */
    self._response = response;
    Object.freeze(self);
  }

  /**
   * Get the result.
   *
   * @return {*} The result member of the JSON-RPC response.
   */
  getResult() {
    const self = this;
    return self._result;
  }

  /**
   * Get the HTTP response.
   *
   * @return {TransportResponse} The response which held the result.
   */
  getResponse() {
    const self = this;
    return self._response;
  }
}

/**
 * Get the text of a tool call result, failing if the result says the tool failed.
 *
 * @example
 * readCallResult({content: [{type: "text", text: "a"}]});  // "a"
 *
 * @param {*} result The result of tools/call.
 * @param {boolean=} isAnyStructuredAllowed True to accept structured content of any JSON type.
 * @return {string} The text of the result.
 * @throws {McpError} If the result has isError set, with the text as the message.
  *
  * @private
 */
function readCallResult(result, isAnyStructuredAllowed) {
  const text = getResultText(result, isAnyStructuredAllowed);
  if (isObject(result) && result.isError === true) {
    throw new McpError(text);
  } else {
    return text;
  }
}

/**
 * Lists every tool of a server by following the pages. Use one instance for one listing.
 *
 * @example
 * const definitions = await new ToolEnumerator(async (cursor) => fetchResult(cursor)).getTools();
  *
  * @private
 */
class ToolEnumerator {
  /**
   * Create an enumerator.
   *
   * @example
   * const enumerator = new ToolEnumerator(async (cursor) => fetchResult(cursor));
   *
   * @param {function((string|null)): Promise<*>} fetchPage Gets the result of one tools/list
   *     request given the cursor of the previous page or null for the first.
   */
  constructor(fetchPage) {
    const self = this;
    /**
     * Gets the result of one page.
     *
     * @private
     * @type {function((string|null)): Promise<*>}
     */
    self._fetchPage = fetchPage;
    /**
     * Cursor of the next page or null for the first or after the last.
     *
     * @private
     * @type {Optional<string>}
     */
    self._cursor = null;
    /**
     * Pages requested so far.
     *
     * @private
     * @type {number}
     */
    self._pages = 0;
    /**
     * The tools read so far.
     *
     * @private
     * @type {Array<McpToolDefinition>}
     */
    self._definitions = [];
  }

  /**
   * Get the tools of every page.
   *
   * @example
   * const definitions = await enumerator.getTools();
   *
   * @return {Promise<Array<McpToolDefinition>>} Frozen array of the tools.
   * @throws {McpError} If there are too many pages or a tool has no name.
   */
  async getTools() {
    const self = this;
    self._cursor = null;
    self._pages = 0;
    self._definitions = [];
    do {
      self._pages += 1;
      if (self._pages > MAX_TOOL_PAGES) {
        throw new McpError(`Server listed more than ${MAX_TOOL_PAGES} pages of tools.`);
      }
      self._readPage(await self._fetchPage(self._cursor));
    } while (self._cursor !== null);

    return Object.freeze(self._definitions);
  }

  /**
   * Read the tools and the next cursor of one page.
   *
   * @example
   * self._readPage({tools: [{name: "query"}], nextCursor: "b"});
   *
   * @private
   * @param {*} result The result of one tools/list request.
   * @throws {McpError} If a tool has no name.
   */
  _readPage(result) {
    const self = this;
    const safeResult = isObject(result) ? result : {};
    getArrayOrDefault(safeResult.tools, []).forEach((x) => {
      const entry = isObject(x) ? x : {};
      if (typeof entry.name !== "string" || entry.name.trim() === "") {
        throw new McpError("Server listed a tool without a name.");
      } else {
        self._definitions.push(
          new McpToolDefinition(
            entry.name,
            entry.description,
            entry.inputSchema,
            entry.annotations,
          ),
        );
      }
    });
    self._cursor = getStringOrDefault(safeResult.nextCursor, null, false);
  }
}

/**
 * Make a tool which calls a tool of the server, passing its schema through.
 *
 * @example
 * const tool = buildMcpTool(client, definition);
 *
 * @param {McpClient} client The client, of which only callTool is used.
 * @param {McpToolDefinition} definition The tool of the server.
 * @return {Tool} A built tool ready for AgentBuilder.addTool.
 * @throws {Error} If the definition is not an McpToolDefinition or its name is not 1 to 64
 *     letters, digits, underscores or hyphens.
  *
  * @private
 */
function buildMcpTool(client, definition) {
  if (!(definition instanceof McpToolDefinition)) {
    throw new Error("Definition must be an McpToolDefinition.");
  }
  const name = definition.getName();
  requireToolName(name, `MCP tool name "${name}"`);

  const builder = new ToolBuilder();
  builder.setName(name);
  builder.setDescription(getStringOrDefault(definition.getDescription(), name, false));
  builder.setParams(definition.getInputSchema());
  builder.setExecute((args, signal) => client.callTool(name, args, signal));
  if (definition.getIsReadOnlyHint()) {
    builder.setReadOnly(true);
  }
  return builder.build();
}

/**
 * Make tools for the tools of the server, optionally only some of them.
 *
 * @example
 * const tools = await buildMcpTools(client, ["query"]);
 *
 * @param {McpClient} client The client, of which listTools, callTool and buildTool are used.
 * @param {Array<string>=} names Names of the tools wanted. Names the server does not have are
 *     ignored. All tools are used if not given.
 * @return {Promise<Array<Tool>>} The built tools.
 * @throws {Error} If a tool wanted has a name Gai cannot send, naming it.
 *
 * @private
 */
async function buildMcpTools(client, names) {
  const hasNames = getIfNoneOrDefault(names, null) !== null;
  if (hasNames) {
    requireStringArray(names, "Names");
  }

  const definitions = await client.listTools();
  const wanted = definitions.filter((x) => !hasNames || names.includes(x.getName()));
  return wanted.map((x) => client.buildTool(x));
}

/**
 * Sends JSON-RPC messages to one MCP endpoint over HTTP: the settings of a builder, request ids,
 * headers, the request timeout and abort handling. Clients compose one and give it what is
 * specific to their protocol revision (extra headers and what to do when a request is cancelled).
 *
 * @example
 * const exchange = new McpHttpExchange(builder, ["accept", "content-type"]);
 * const reply = await exchange.request("tools/list", {}, signal, {}, makeEmpty());
  *
  * @private
 */
class McpHttpExchange {
  /**
   * Create an exchange from a builder.
   *
   * @param {McpClientBuilder} builder Builder with an endpoint set, read through its getters.
   * @param {Array<string>} reservedHeaders Lowercase names of builder headers which are dropped
   *     because the client sets them itself.
   * @param {Array<string>=} reservedHeaderPrefixes Lowercase prefixes of builder header names
   *     which are dropped too, none by default.
   */
  constructor(builder, reservedHeaders, reservedHeaderPrefixes) {
    const self = this;
    /**
     * URL of the MCP endpoint.
     *
     * @private
     * @type {string}
     */
    self._endpoint = builder.getEndpoint().getValue();
    /**
     * Frozen headers sent with every request.
     *
     * @private
     * @type {Object<string, string>}
     */
    self._headers = builder.getHeaders();
    /**
     * Strategy used to send requests.
     *
     * @private
     * @type {ResponseTransportStrategy}
     */
    self._transportStrategy = builder.getTransportStrategy();
    /**
     * Seconds a request may take or null for no limit.
     *
     * @private
     * @type {Optional<number>}
     */
    self._requestTimeout = builder.getRequestTimeout();
    /**
     * Timer hooks used for request timeouts.
     *
     * @private
     * @type {TimerHooks}
     */
    self._timer = builder.getTimer();
    /**
     * Lowercase header names dropped from the builder headers.
     *
     * @private
     * @type {Array<string>}
     */
    self._reservedHeaders = Object.freeze([...reservedHeaders]);
    /**
     * Lowercase header name prefixes dropped from the builder headers.
     *
     * @private
     * @type {Array<string>}
     */
    self._reservedHeaderPrefixes = Object.freeze([...(reservedHeaderPrefixes || [])]);
    /**
     * Last request id used, never reset.
     *
     * @private
     * @type {number}
     */
    self._lastId = 0;
  }

  /**
   * Get the endpoint.
   *
   * @return {string} URL of the MCP endpoint.
   */
  getEndpoint() {
    const self = this;
    return self._endpoint;
  }

  /**
   * Get the headers sent with every request.
   *
   * @return {Object<string, string>} Frozen headers.
   */
  getHeaders() {
    const self = this;
    return self._headers;
  }

  /**
   * Get the transport strategy.
   *
   * @return {ResponseTransportStrategy} Strategy used to send requests.
   */
  getTransportStrategy() {
    const self = this;
    return self._transportStrategy;
  }

  /**
   * Get the request timeout.
   *
   * @return {Optional<number>} Seconds a request may take or null for no limit.
   */
  getRequestTimeout() {
    const self = this;
    return self._requestTimeout;
  }

  /**
   * Get the timer hooks.
   *
   * @return {TimerHooks} Hooks used for request timeouts.
   */
  getTimer() {
    const self = this;
    return self._timer;
  }

  /**
   * Send a request and read its response.
   *
   * @example
   * const reply = await exchange.request("tools/list", {}, signal, {}, makeEmpty());
   *
   * @param {string} method The JSON-RPC method.
   * @param {Object|undefined} params The parameters.
   * @param {AbortSignal|undefined} signal Optional signal which cancels the request.
   * @param {Object<string, string>} extraHeaders Headers of the client which replace builder
   *     headers of the same name.
   * @param {Optional<function(number, string): void>} onCancel Called with the request id and
   *     the reason if a timeout or cancel stops the request, empty to do nothing.
   * @return {Promise<McpReply>} The reply.
   * @throws {McpError} If the response holds a JSON-RPC error.
   */
  async request(method, params, signal, extraHeaders, onCancel) {
    const self = this;
    self._lastId += 1;
    const id = self._lastId;
    const body = makeJsonRpcRequest(id, method, params);
    const onAbort = self._buildOnAbort(onCancel, id);
    const response = await self.post("POST", body, method, signal, extraHeaders, onAbort);

    const message = new JsonRpcResponseParser(response, id).getMessage();
    if (isObject(message.error)) {
      const error = message.error;
      const text = getStringOrDefault(error.message, "MCP server reported an error.");
      throw new McpError(text, error.code, error.data);
    } else {
      return new McpReply(message.result, response);
    }
  }

  /**
   * Build the onAbort callback for a request id, or empty when there is no cancel handler.
   *
   * @private
   * @param {Optional<function(number, string): void>} onCancel Called with the request id and
   *     the reason if a timeout or cancel stops the request, empty to do nothing.
   * @param {number} id The request id to report to the handler.
   * @return {Optional<function(string): void>} The callback, or empty.
   */
  _buildOnAbort(onCancel, id) {
    return onCancel.doIf(
      (handler) => makeOptionalOf((reason) => handler(id, reason)),
      () => makeEmpty(),
    );
  }

  /**
   * Send a notification, which the server does not answer with a message.
   *
   * @example
   * await exchange.notify("notifications/initialized", undefined, signal, {});
   *
   * @param {string} method The JSON-RPC method.
   * @param {Object|undefined} params The parameters.
   * @param {AbortSignal|undefined} signal Optional signal which cancels the request.
   * @param {Object<string, string>} extraHeaders Headers of the client.
   * @return {Promise<void>} Resolves when the server accepted it.
   */
  async notify(method, params, signal, extraHeaders) {
    const self = this;
    const body = makeJsonRpcNotification(method, params);
    await self.post("POST", body, method, signal, extraHeaders, makeEmpty());
  }

  /**
   * Make one HTTP request with its own abort controller and the request timeout.
   *
   * A transport which ignores its signal is still stopped waiting on. A cancel rejects with an
   * AbortError and a timeout with a TimeoutError.
   *
   * @example
   * await exchange.post("DELETE", "", "disconnect", undefined, {}, makeEmpty());
   *
   * @param {string} httpMethod The HTTP method like POST.
   * @param {string} body The request body.
   * @param {string} label What the request is, for the timeout message.
   * @param {AbortSignal|undefined} signal Optional signal which cancels the request.
   * @param {Object<string, string>} extraHeaders Headers of the client.
   * @param {Optional<function(string): void>} onAbort Called with the reason if a timeout or
   *     cancel stops the request, empty to do nothing.
   * @return {Promise<TransportResponse>} The response.
   */
  async post(httpMethod, body, label, signal, extraHeaders, onAbort) {
    const self = this;
    const parentSignal = toAbortSignalView(signal);
    if (parentSignal.getAborted()) {
      throw makeAbortError();
    }

    const controller = new AbortController();
    const ownSignal = new ToolAbortSignal(controller.signal);
    const timerId = self._startTimer(controller, label);

    /**
     * Abort the request because the caller's signal aborted.
     *
     * @example
     * parentSignal.addAbortListener(onParentAbort);
     */
    const onParentAbort = () => controller.abort(makeAbortError());
    parentSignal.addAbortListener(onParentAbort);

    try {
      const sent = self._transportStrategy.sendWithResponse(
        self._endpoint,
        body,
        httpMethod,
        self._makeHeaders(extraHeaders),
        controller.signal,
      );
      return await raceAbort(Promise.resolve(sent), controller.signal);
    } catch (e) {
      const error = ownSignal.getAborted() ? ownSignal.getReason() : e;
      if (ownSignal.getAborted()) {
        onAbort.doIfPresent((x) => x(error.message));
      }
      throw error;
    } finally {
      if (timerId !== null) {
        self._timer.clear(timerId);
      }
      parentSignal.removeAbortListener(onParentAbort);
    }
  }

  /**
   * Make the headers of a request: those of the builder, then content type and accept, then
   * those of the client.
   *
   * @private
   * @param {Object<string, string>} extraHeaders Headers of the client.
   * @return {Object<string, string>} The headers.
   */
  _makeHeaders(extraHeaders) {
    const self = this;
    const headers = {};
    Object.entries(self._headers)
      .filter(([key]) => !self._getIsReservedHeader(key.toLowerCase()))
      .forEach(([key, value]) => {
        headers[key] = value;
      });

    headers["Content-Type"] = "application/json";
    headers["Accept"] = "application/json, text/event-stream";
    Object.entries(extraHeaders).forEach(([key, value]) => {
      headers[key] = value;
    });
    return headers;
  }

  /**
   * Determine if a builder header is one the client sets itself.
   *
   * @private
   * @param {string} lowerName The lowercase header name.
   * @return {boolean} True if the name is reserved or starts with a reserved prefix.
   */
  _getIsReservedHeader(lowerName) {
    const self = this;
    const hasPrefix = self._reservedHeaderPrefixes.some((x) => lowerName.startsWith(x));
    return hasPrefix || self._reservedHeaders.includes(lowerName);
  }

  /**
   * Start the request timeout if there is one.
   *
   * @private
   * @param {AbortController} controller Controller aborted with a TimeoutError on timeout.
   * @param {string} label What the request is, for the timeout message.
   * @return {*} Timer id for the timer hooks or null if there is no timeout.
   */
  _startTimer(controller, label) {
    const self = this;
    if (!self._requestTimeout.getIsPresent()) {
      return null;
    } else {
      return self._timer.set(
        () => controller.abort(self._makeTimeoutError(label)),
        self._requestTimeout.getValue() * 1000,
      );
    }
  }

  /**
   * Make the error used when a request takes too long.
   *
   * @private
   * @param {string} label What the request is.
   * @return {!Error} Error whose name is TimeoutError.
   */
  _makeTimeoutError(label) {
    const self = this;
    const seconds = self._requestTimeout.getValue();
    return makeTimeoutAbortError(`MCP request ${label} timed out after ${seconds} seconds.`);
  }
}

export {
  DEFAULT_REQUEST_TIMEOUT_SECONDS,
  EMPTY_RESULT_TEXT,
  JsonRpcResponseParser,
  McpError,
  McpHttpExchange,
  McpReply,
  McpToolDefinition,
  ServerSentEventDataReader,
  ToolEnumerator,
  buildMcpTool,
  buildMcpTools,
  getResultText,
  makeJsonRpcNotification,
  makeJsonRpcRequest,
  readCallResult,
};
