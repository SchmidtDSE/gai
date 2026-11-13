/**
 * Client for tools served over the Model Context Protocol (Streamable HTTP).
 *
 * @license BSD, see LICENSE.md.
 */

import {GAI_VERSION} from "./request.js";
import {ToolAbortSignal, ToolBuilder, toAbortSignalView} from "./tool.js";
import {FetchTransportStrategy} from "./transport.js";
import {
  DEFAULT_TIMER,
  deepFreezeJsonCopy,
  getArrayOrDefault,
  getIfNoneOrDefault,
  getStringOrDefault,
  isObject,
  isPlainObject,
  makeAbortError,
  makeTimeoutAbortError,
  raceAbort,
  requireHeaders,
  requireHttpUrl,
  requireNonEmptyString,
  requirePositiveInteger,
  requireResponseStrategy,
  requireStringArray,
  requireToolName,
  tryParseJson,
} from "./validation.js";

/** The protocol revision this client asks for. */
const PROTOCOL_VERSION = "2025-11-25";

/** Protocol revisions this client accepts from a server. */
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([PROTOCOL_VERSION, "2025-06-18", "2025-03-26"]);

/** Text returned for a tool result which holds nothing to show. */
const EMPTY_RESULT_TEXT = "The tool returned no content.";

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
 */
function makeJsonRpcNotification(method, params) {
  return JSON.stringify({jsonrpc: "2.0", method: method, params: params});
}

/**
 * Split a server-sent events body into the data of each event.
 *
 * Lines may end in CRLF, LF or CR, comment lines start with a colon, the data lines of an event
 * are joined with a newline and events without data (like an empty priming event) are dropped.
 *
 * @example
 * getSseEventData("data: {\"a\": 1}\n\n: comment\n\ndata:\n\n");  // ["{\"a\": 1}"]
 *
 * @param {string} body The text of the event stream.
 * @return {Array<string>} The data of each event which has some, in order.
 */
function getSseEventData(body) {
  const events = [];
  let dataLines = [];

  /**
   * Finish the event being read, keeping its data if it has any.
   *
   * @example
   * flush();
   */
  const flush = () => {
    const data = dataLines.join("\n");
    if (data !== "") {
      events.push(data);
    }
    dataLines = [];
  };

  body.split(/\r\n|\r|\n/).forEach((line) => {
    if (line === "") {
      flush();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.substring(5).replace(/^ /, ""));
    }
  });
  flush();

  return events;
}

/**
 * Check if a parsed JSON value is the response to a request.
 *
 * @example
 * isResponseTo({jsonrpc: "2.0", id: 1, result: {}}, 1);  // true
 * isResponseTo({jsonrpc: "2.0", method: "notifications/progress"}, 1);  // false
 *
 * @param {*} message The parsed JSON.
 * @param {number} id The id of the request.
 * @return {boolean} True if the message has that id and holds a result or an error.
 */
function isResponseTo(message, id) {
  if (!isObject(message) || message.id !== id) {
    return false;
  } else if (message.result !== undefined || isObject(message.error)) {
    return true;
  } else {
    return false;
  }
}

/**
 * Parse text which should be JSON, failing with a message describing what it was.
 *
 * @example
 * parseJsonRpcText("{\"id\": 1}", "response");  // {id: 1}
 *
 * @param {string} text The text to parse.
 * @param {string} description What the text is, for the error message.
 * @return {*} The parsed value.
 */
function parseJsonRpcText(text, description) {
  const parsed = tryParseJson(text);
  if (!parsed.getIsValid()) {
    throw new Error(`MCP ${description} was not valid JSON: ${parsed.getErrorMessage()}`);
  } else {
    return parsed.getValue();
  }
}

/**
 * Get the JSON-RPC response to a request from an HTTP response.
 *
 * A response with an application/json content type holds the message itself. One with
 * text/event-stream holds events from which the message with the request's id is picked,
 * ignoring empty events, comments and notifications. The message holds either result or error.
 *
 * @example
 * const message = parseJsonRpcResponse(response, 1);
 * message.result;
 *
 * @param {{getHeader: function(string): ?string, getBody: function(): string}} response The
 *     HTTP response, like TransportResponse.
 * @param {number} id The id of the request which was sent.
 * @return {Object} The JSON-RPC response message.
 * @throws {Error} If the content type is unsupported, the body is not valid JSON or there is no
 *     response with that id.
 */
function parseJsonRpcResponse(response, id) {
  const contentType = getStringOrDefault(response.getHeader("content-type"), "").toLowerCase();
  const body = response.getBody();

  let message = null;
  if (contentType.includes("application/json")) {
    const parsed = parseJsonRpcText(body, "response");
    if (isResponseTo(parsed, id)) {
      message = parsed;
    }
  } else if (contentType.includes("text/event-stream")) {
    const matches = getSseEventData(body)
      .map((x) => parseJsonRpcText(x, "event"))
      .filter((x) => isResponseTo(x, id));
    message = matches.length > 0 ? matches[matches.length - 1] : null;
  } else {
    throw new Error(`MCP response had an unsupported content type: ${contentType}`);
  }

  if (message === null) {
    throw new Error(`MCP response held no response to request ${id}.`);
  } else {
    return message;
  }
}

/**
 * Get the text of a tool call result.
 *
 * The text items of the content are joined with a newline. Without any, the structured content
 * is written out as JSON and without that a fixed text says there was no content. Images, audio
 * and resources are not included.
 *
 * @example
 * getResultText({content: [{type: "text", text: "a"}, {type: "text", text: "b"}]});  // "a\nb"
 * getResultText({content: []});  // "The tool returned no content."
 *
 * @param {*} result The result of tools/call.
 * @return {string} The text of the result.
 */
function getResultText(result) {
  const safeResult = isObject(result) ? result : {};
  const texts = getArrayOrDefault(safeResult.content, [])
    .filter((x) => isObject(x) && x.type === "text" && typeof x.text === "string")
    .map((x) => x.text);

  if (texts.length > 0) {
    return texts.join("\n");
  } else if (isObject(safeResult.structuredContent)) {
    return JSON.stringify(safeResult.structuredContent);
  } else {
    return EMPTY_RESULT_TEXT;
  }
}

/** Default seconds a request may take. */
const DEFAULT_REQUEST_TIMEOUT_SECONDS = 300;

/** Most pages of tools which listTools follows before giving up. */
const MAX_TOOL_PAGES = 100;

/** Input schema of a tool which has none or whose schema is not an object schema. */
const EMPTY_SCHEMA = deepFreezeJsonCopy({type: "object", properties: {}}, "Schema");

/** Header names (lowercase) which the client always sets itself. */
const RESERVED_HEADERS = Object.freeze([
  "accept",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
]);

/**
 * Error reported by an MCP server, either as a JSON-RPC error or as a tool result with isError.
 *
 * @example
 * try {
 *   await client.callTool("query", {});
 * } catch (e) {
 *   e.getCode();  // JSON-RPC code or null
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
    /** @private {number|null} The JSON-RPC error code or null. */
    self._code = Number.isInteger(code) ? code : null;
    /** @private {*} Deep frozen data from the server or null. */
    self._data = getIfNoneOrDefault(data, null) === null ? null : deepFreezeJsonCopy(data, "Data");
    Object.freeze(self);
  }

  /**
   * Get the JSON-RPC error code.
   *
   * @return {number|null} The code or null if the error did not come with one.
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
   */
  constructor(name, description, inputSchema) {
    const self = this;
    requireNonEmptyString(name, "Name");
    const hasSchema = isObject(inputSchema) && inputSchema.type === "object";
    /** @private {string} The name of the tool. */
    self._name = name;
    /** @private {string} The description, empty if the server gave none. */
    self._description = getStringOrDefault(description, "");
    /** @private {Object} Deep frozen JSON schema of the arguments. */
    self._inputSchema = hasSchema ? deepFreezeJsonCopy(inputSchema, "Input schema") : EMPTY_SCHEMA;
    Object.freeze(self);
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
}

/**
 * Immutable pairing of the result of a request with the HTTP response which carried it.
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
    /** @private {*} The result member of the JSON-RPC response. */
    self._result = result;
    /** @private {TransportResponse} The HTTP response which held it. */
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
 * Mutable state of the connection of one client: session, protocol version and request ids.
 */
class McpSession {
  /**
   * Create the state of a client which has not connected.
   */
  constructor() {
    const self = this;
    /** @private {string|null} The Mcp-Session-Id of the server or null. */
    self._sessionId = null;
    /** @private {string|null} The negotiated protocol version or null. */
    self._protocolVersion = null;
    /** @private {boolean} True once the handshake is complete. */
    self._connected = false;
    /** @private {number} Last request id used. */
    self._lastId = 0;
    /** @private {Promise<void>|null} The handshake in progress or null. */
    self._connectPromise = null;
  }

  /**
   * Get the session id.
   *
   * @return {string|null} The id or null if the server did not give one.
   */
  getSessionId() {
    const self = this;
    return self._sessionId;
  }

  /**
   * Get the protocol version.
   *
   * @return {string|null} The negotiated version or null if not connected.
   */
  getProtocolVersion() {
    const self = this;
    return self._protocolVersion;
  }

  /**
   * Determine if the handshake is complete.
   *
   * @return {boolean} True if connected.
   */
  isConnected() {
    const self = this;
    return self._connected;
  }

  /**
   * Get the handshake in progress.
   *
   * @return {Promise<void>|null} The attempt or null if there is none.
   */
  getConnectPromise() {
    const self = this;
    return self._connectPromise;
  }

  /**
   * Set the session id.
   *
   * @param {string|null} sessionId The id or null for none.
   */
  setSessionId(sessionId) {
    const self = this;
    self._sessionId = sessionId;
  }

  /**
   * Set the protocol version.
   *
   * @param {string|null} protocolVersion The negotiated version or null for none.
   */
  setProtocolVersion(protocolVersion) {
    const self = this;
    self._protocolVersion = protocolVersion;
  }

  /**
   * Set if the handshake is complete.
   *
   * @param {boolean} connected True if connected.
   */
  setConnected(connected) {
    const self = this;
    self._connected = connected;
  }

  /**
   * Set the handshake in progress.
   *
   * @param {Promise<void>|null} connectPromise The attempt or null for none.
   */
  setConnectPromise(connectPromise) {
    const self = this;
    self._connectPromise = connectPromise;
  }

  /**
   * Take the next request id.
   *
   * @return {number} An id not used before by this session object.
   */
  nextId() {
    const self = this;
    self._lastId += 1;
    return self._lastId;
  }

  /**
   * Forget the session, version and connection but not the handshake in progress.
   */
  reset() {
    const self = this;
    self._sessionId = null;
    self._protocolVersion = null;
    self._connected = false;
  }
}

/**
 * Client for one MCP server. Make one with McpClientBuilder.
 *
 * Settings are fixed once built. The connection state is the only thing which changes.
 *
 * @example
 * const builder = new McpClientBuilder();
 * builder.setEndpoint("https://example.com/mcp");
 * const client = builder.build();
 * await client.connect();
 * const text = await client.callTool("query", {sql_query: "SELECT 1"});
 */
class McpClient {
  /**
   * Create a client from a builder. Use McpClientBuilder.build instead of calling this directly.
   *
   * @param {McpClientBuilder} builder Builder with an endpoint set.
   */
  constructor(builder) {
    const self = this;
    /** @private {string} URL of the MCP endpoint. */
    self._endpoint = builder.getEndpoint();
    /** @private {Object<string, string>} Frozen headers sent with every request. */
    self._headers = builder.getHeaders();
    /** @private {ResponseTransportStrategy} Strategy used to send requests. */
    self._transportStrategy = builder.getTransportStrategy();
    /** @private {number|null} Seconds a request may take or null for no limit. */
    self._requestTimeout = builder.getRequestTimeout();
    /** @private {TimerHooks} Timer hooks used for request timeouts. */
    self._timer = builder.getTimer();
    /** @private {McpSession} State of the connection. */
    self._session = new McpSession();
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
   * @return {number|null} Seconds a request may take or null for no limit.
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
   * Determine if the handshake with the server is complete.
   *
   * @return {boolean} True if connected.
   */
  isConnected() {
    const self = this;
    return self._session.isConnected();
  }

  /**
   * Get the session id the server gave.
   *
   * @return {string|null} The id or null if not connected or the server is stateless.
   */
  getSessionId() {
    const self = this;
    return self._session.getSessionId();
  }

  /**
   * Get the negotiated protocol version.
   *
   * @return {string|null} The version or null if not connected.
   */
  getProtocolVersion() {
    const self = this;
    return self._session.getProtocolVersion();
  }

  /**
   * Connect to the server by running the initialize handshake.
   *
   * Does nothing if already connected and parallel calls share one attempt, which is governed by
   * the signal of the first caller. A failed attempt leaves the client disconnected so it can be
   * tried again.
   *
   * @example
   * await client.connect();
   *
   * @param {AbortSignal=} signal Optional signal which cancels the attempt.
   * @return {Promise<void>} Resolves when connected.
   * @throws {McpError} If the server speaks no protocol version supported here.
   */
  async connect(signal) {
    const self = this;
    if (self._session.isConnected()) {
      return;
    }

    let attempt = self._session.getConnectPromise();
    if (attempt === null) {
      attempt = self._connectOnce(signal);
      self._session.setConnectPromise(attempt);
    }
    await attempt;
  }

  /**
   * List the tools of the server, following every page.
   *
   * @example
   * const definitions = await client.listTools();
   * definitions.map((x) => x.getName());
   *
   * @param {AbortSignal=} signal Optional signal which cancels the request.
   * @return {Promise<Array<McpToolDefinition>>} Frozen array of the tools.
   * @throws {Error} If the client is not connected.
   * @throws {McpError} If the server reports an error or has too many pages.
   */
  async listTools(signal) {
    const self = this;
    self._requireConnected();

    const definitions = [];
    let cursor = null;
    let pages = 0;
    do {
      pages += 1;
      if (pages > MAX_TOOL_PAGES) {
        throw new McpError(`Server listed more than ${MAX_TOOL_PAGES} pages of tools.`, null, null);
      }
      const result = (await self._listPage(cursor, signal)).getResult();
      const safeResult = isObject(result) ? result : {};
      getArrayOrDefault(safeResult.tools, []).forEach((x) => {
        definitions.push(self._makeDefinition(x));
      });
      cursor = getStringOrDefault(safeResult.nextCursor, null, false);
    } while (cursor !== null);

    return Object.freeze(definitions);
  }

  /**
   * Call a tool of the server.
   *
   * @example
   * const text = await client.callTool("query", {sql_query: "SELECT 1"});
   *
   * @param {string} name The name of the tool on the server.
   * @param {Object} args The arguments of the tool.
   * @param {AbortSignal=} signal Optional signal which cancels the call.
   * @return {Promise<string>} The text of the result: its text items joined by a newline, else
   *     its structured content as JSON, else a fixed text saying there was no content.
   * @throws {Error} If the client is not connected or an argument is invalid.
   * @throws {McpError} If the server reports an error or the tool result has isError set.
   */
  async callTool(name, args, signal) {
    const self = this;
    requireNonEmptyString(name, "Name");
    if (!isPlainObject(args)) {
      throw new Error("Arguments must be an object.");
    }
    self._requireConnected();

    const params = {name: name, arguments: args};
    const reply = await self._request("tools/call", params, signal, true);
    const result = reply.getResult();
    const text = getResultText(result);
    if (isObject(result) && result.isError === true) {
      throw new McpError(text, null, null);
    } else {
      return text;
    }
  }

  /**
   * Make a tool which calls a tool of the server, passing its schema through.
   *
   * Errors reach the model as the default tool error text. The name must be one Gai can send to
   * a model.
   *
   * @example
   * const tools = (await client.listTools()).map((x) => client.buildTool(x));
   *
   * @param {McpToolDefinition} definition The tool of the server.
   * @return {Tool} A built tool ready for AgentBuilder.addTool.
   * @throws {Error} If the definition is not an McpToolDefinition or its name is not 1 to 64
   *     letters, digits, underscores or hyphens.
   */
  buildTool(definition) {
    const self = this;
    if (!(definition instanceof McpToolDefinition)) {
      throw new Error("Definition must be an McpToolDefinition.");
    }
    const name = definition.getName();
    requireToolName(name, `MCP tool name "${name}"`);

    const builder = new ToolBuilder();
    builder.setName(name);
    builder.setDescription(getStringOrDefault(definition.getDescription(), name, false));
    builder.setParams(definition.getInputSchema());
    builder.setExecute(self._makeExecute(name));
    return builder.build();
  }

  /**
   * Make tools for the tools of the server, optionally only some of them.
   *
   * @example
   * const tools = await client.buildTools(["query"]);
   * tools.forEach((x) => agentBuilder.addTool(x));
   *
   * @param {Array<string>=} names Names of the tools wanted. Names the server does not have are
   *     ignored. All tools are used if not given.
   * @return {Promise<Array<Tool>>} The built tools.
   * @throws {Error} If a tool wanted has a name Gai cannot send, naming it.
   */
  async buildTools(names) {
    const self = this;
    const hasNames = getIfNoneOrDefault(names, null) !== null;
    if (hasNames) {
      requireStringArray(names, "Names");
    }

    const definitions = await self.listTools();
    const wanted = definitions.filter((x) => !hasNames || names.includes(x.getName()));
    return wanted.map((x) => self.buildTool(x));
  }

  /**
   * End the session and forget it.
   *
   * Asks the server to end the session when it gave one, ignoring any failure of that request,
   * and always leaves the client disconnected. Safe to call when not connected or twice.
   *
   * @example
   * await client.disconnect();
   *
   * @return {Promise<void>} Resolves when done.
   */
  async disconnect() {
    const self = this;
    if (self._session.getSessionId() !== null) {
      try {
        await self._post("DELETE", "", "disconnect", undefined, null);
      } catch (e) {
        // Ending a session is best effort and a server may refuse it.
      }
    }
    self._session.reset();
  }

  /**
   * Run the handshake and clear the attempt when it ends.
   *
   * @private
   * @param {AbortSignal=} signal Optional signal which cancels the attempt.
   * @return {Promise<void>} Resolves when connected.
   */
  async _connectOnce(signal) {
    const self = this;
    try {
      await self._handshake(signal);
    } finally {
      self._session.setConnectPromise(null);
    }
  }

  /**
   * Send initialize and notifications/initialized, leaving the client disconnected on failure.
   *
   * @private
   * @param {AbortSignal=} signal Optional signal which cancels the handshake.
   * @return {Promise<void>} Resolves when connected.
   */
  async _handshake(signal) {
    const self = this;
    const session = self._session;
    session.reset();

    const params = {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: {name: "gai", version: GAI_VERSION},
    };
    try {
      const reply = await self._request("initialize", params, signal, false);
      const version = self._getSupportedVersion(reply.getResult());
      const sessionId = reply.getResponse().getHeader("mcp-session-id");
      session.setSessionId(getStringOrDefault(sessionId, null, false));
      session.setProtocolVersion(version);
      await self._notify("notifications/initialized", undefined, signal);
      session.setConnected(true);
    } catch (e) {
      session.reset();
      throw e;
    }
  }

  /**
   * Get the protocol version a server chose, checking that it is one this client speaks.
   *
   * @private
   * @param {*} result The result of initialize.
   * @return {string} The version.
   * @throws {McpError} If the version is not supported.
   */
  _getSupportedVersion(result) {
    const self = this;
    const version = isObject(result) ? result.protocolVersion : undefined;
    if (!SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
      const supported = SUPPORTED_PROTOCOL_VERSIONS.join(", ");
      throw new McpError(
        `Server protocol version ${String(version)} is not supported. Supported: ${supported}.`,
        null,
        null,
      );
    } else {
      return version;
    }
  }

  /**
   * Check that the handshake is complete.
   *
   * @private
   * @throws {Error} If not connected.
   */
  _requireConnected() {
    const self = this;
    if (!self._session.isConnected()) {
      throw new Error("MCP client is not connected.");
    }
  }

  /**
   * Request one page of tools.
   *
   * @private
   * @param {string|null} cursor Cursor from the previous page or null for the first.
   * @param {AbortSignal=} signal Optional signal which cancels the request.
   * @return {Promise<McpReply>} The reply.
   */
  _listPage(cursor, signal) {
    const self = this;
    const params = cursor === null ? {} : {cursor: cursor};
    return self._request("tools/list", params, signal, true);
  }

  /**
   * Make a definition from one entry of a tools/list result.
   *
   * @private
   * @param {*} entry The entry.
   * @return {McpToolDefinition} The definition.
   * @throws {McpError} If the entry has no name.
   */
  _makeDefinition(entry) {
    const self = this;
    const safeEntry = isObject(entry) ? entry : {};
    if (typeof safeEntry.name !== "string" || safeEntry.name.trim() === "") {
      throw new McpError("Server listed a tool without a name.", null, null);
    } else {
      return new McpToolDefinition(safeEntry.name, safeEntry.description, safeEntry.inputSchema);
    }
  }

  /**
   * Make the function which runs a server tool for a Tool.
   *
   * @private
   * @param {string} name The name of the tool on the server.
   * @return {function(Object, AbortSignal): Promise<string>} Function calling the tool.
   */
  _makeExecute(name) {
    const self = this;
    return (args, signal) => self.callTool(name, args, signal);
  }

  /**
   * Send a request and get its reply, starting a new session once if the server lost this one.
   *
   * @private
   * @param {string} method The JSON-RPC method.
   * @param {Object|undefined} params The parameters.
   * @param {AbortSignal=} signal Optional signal which cancels the request.
   * @param {boolean} isCancellable True if a timeout or cancel tells the server to stop.
   * @return {Promise<McpReply>} The reply.
   */
  async _request(method, params, signal, isCancellable) {
    const self = this;
    const sessionId = self._session.getSessionId();
    try {
      return await self._exchange(method, params, signal, isCancellable);
    } catch (e) {
      if (self._isSessionGone(e, method, sessionId)) {
        if (self._session.getSessionId() === sessionId) {
          self._session.reset();
        }
        await self.connect(signal);
        return await self._exchange(method, params, signal, isCancellable);
      } else {
        throw e;
      }
    }
  }

  /**
   * Determine if an error says that the server ended the session which was used.
   *
   * @private
   * @param {*} error What the request failed with.
   * @param {string} method The JSON-RPC method of the request.
   * @param {string|null} sessionId The session id the request carried.
   * @return {boolean} True for a 404 on a request other than initialize which carried a session.
   */
  _isSessionGone(error, method, sessionId) {
    const self = this;
    const hasSession = sessionId !== null && method !== "initialize";
    if (hasSession && isObject(error) && error.status === 404) {
      return true;
    } else {
      return false;
    }
  }

  /**
   * Send one request and read its response.
   *
   * @private
   * @param {string} method The JSON-RPC method.
   * @param {Object|undefined} params The parameters.
   * @param {AbortSignal=} signal Optional signal which cancels the request.
   * @param {boolean} isCancellable True if a timeout or cancel tells the server to stop.
   * @return {Promise<McpReply>} The reply.
   * @throws {McpError} If the response holds a JSON-RPC error.
   */
  async _exchange(method, params, signal, isCancellable) {
    const self = this;
    const id = self._session.nextId();
    const body = makeJsonRpcRequest(id, method, params);
    const cancelId = isCancellable ? id : null;
    const response = await self._post("POST", body, method, signal, cancelId);

    const message = parseJsonRpcResponse(response, id);
    if (isObject(message.error)) {
      const error = message.error;
      const text = getStringOrDefault(error.message, "MCP server reported an error.");
      throw new McpError(text, error.code, error.data);
    } else {
      return new McpReply(message.result, response);
    }
  }

  /**
   * Send a notification, which the server does not answer with a message.
   *
   * @private
   * @param {string} method The JSON-RPC method.
   * @param {Object|undefined} params The parameters.
   * @param {AbortSignal=} signal Optional signal which cancels the request.
   * @return {Promise<void>} Resolves when the server accepted it.
   */
  async _notify(method, params, signal) {
    const self = this;
    await self._post("POST", makeJsonRpcNotification(method, params), method, signal, null);
  }

  /**
   * Tell the server to stop work on a request without waiting for an answer.
   *
   * @private
   * @param {number} requestId The id of the request.
   * @param {string} reason Why it was stopped.
   */
  _sendCancelled(requestId, reason) {
    const self = this;
    const params = {requestId: requestId, reason: reason};
    self._notify("notifications/cancelled", params, undefined).catch(() => undefined);
  }

  /**
   * Make the headers of a request: those of the builder then those the protocol needs.
   *
   * @private
   * @return {Object<string, string>} The headers.
   */
  _makeHeaders() {
    const self = this;
    const headers = {};
    Object.entries(self._headers)
      .filter(([key]) => !RESERVED_HEADERS.includes(key.toLowerCase()))
      .forEach(([key, value]) => {
        headers[key] = value;
      });

    headers["Content-Type"] = "application/json";
    headers["Accept"] = "application/json, text/event-stream";
    if (self._session.getSessionId() !== null) {
      headers["Mcp-Session-Id"] = self._session.getSessionId();
    }
    if (self._session.getProtocolVersion() !== null) {
      headers["MCP-Protocol-Version"] = self._session.getProtocolVersion();
    }
    return headers;
  }

  /**
   * Make one HTTP request with its own abort controller and the request timeout.
   *
   * A transport which ignores its signal is still stopped waiting on. A cancel rejects with an
   * AbortError and a timeout with a TimeoutError.
   *
   * @private
   * @param {string} httpMethod The HTTP method like POST.
   * @param {string} body The request body.
   * @param {string} label What the request is, for the timeout message.
   * @param {AbortSignal=} signal Optional signal which cancels the request.
   * @param {number|null} cancelId The id of a request to tell the server to stop if this one is
   *     cancelled or times out, or null to tell it nothing.
   * @return {Promise<TransportResponse>} The response.
   */
  async _post(httpMethod, body, label, signal, cancelId) {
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
        self._makeHeaders(),
        controller.signal,
      );
      return await raceAbort(Promise.resolve(sent), controller.signal);
    } catch (e) {
      const error = ownSignal.getAborted() ? ownSignal.getReason() : e;
      if (ownSignal.getAborted() && cancelId !== null) {
        self._sendCancelled(cancelId, error.message);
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
   * Start the request timeout if there is one.
   *
   * @private
   * @param {AbortController} controller Controller aborted with a TimeoutError on timeout.
   * @param {string} label What the request is, for the timeout message.
   * @return {*} Timer id for the timer hooks or null if there is no timeout.
   */
  _startTimer(controller, label) {
    const self = this;
    if (self._requestTimeout === null) {
      return null;
    } else {
      return self._timer.set(
        () => controller.abort(self._makeTimeoutError(label)),
        self._requestTimeout * 1000,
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
    const seconds = self._requestTimeout;
    return makeTimeoutAbortError(`MCP request ${label} timed out after ${seconds} seconds.`);
  }
}

/**
 * Builder for an immutable McpClient. Built clients are not affected by later builder changes.
 *
 * @example
 * const builder = new McpClientBuilder();
 * builder.setEndpoint("https://example.com/mcp");
 * builder.setHeaders({Authorization: "Bearer YOUR_TOKEN"});
 * const client = builder.build();
 */
class McpClientBuilder {
  /**
   * Create a builder with no endpoint, no headers and a 300 second request timeout.
   */
  constructor() {
    const self = this;
    /** @private {string|null} URL of the MCP endpoint or null if unset. */
    self._endpoint = null;
    /** @private {Object<string, string>} Frozen headers sent with every request. */
    self._headers = Object.freeze({});
    /** @private {ResponseTransportStrategy} Strategy used to send requests. */
    self._transportStrategy = new FetchTransportStrategy();
    /** @private {number|null} Seconds a request may take or null for no limit. */
    self._requestTimeout = DEFAULT_REQUEST_TIMEOUT_SECONDS;
    /** @private {TimerHooks} Timer hooks used for request timeouts. */
    self._timer = DEFAULT_TIMER;
  }

  /**
   * Get the endpoint.
   *
   * @return {string|null} URL of the MCP endpoint or null if not set.
   */
  getEndpoint() {
    const self = this;
    return self._endpoint;
  }

  /**
   * Get the headers.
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
   * @return {number|null} Seconds a request may take or null for no limit.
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
   * Set the endpoint of the MCP server (there is no default).
   *
   * @example
   * builder.setEndpoint("https://example.com/mcp");
   *
   * @param {string} endpoint An http or https URL.
   */
  setEndpoint(endpoint) {
    const self = this;
    requireHttpUrl(endpoint, "Endpoint");
    self._endpoint = endpoint;
  }

  /**
   * Set headers sent with every request (default none), replacing earlier ones.
   *
   * The client sets content type, accept, session and protocol version headers itself and they
   * replace same-named entries given here.
   *
   * @example
   * builder.setHeaders({Authorization: "Bearer YOUR_TOKEN"});
   *
   * @param {Object<string, string>} headers Plain object of string values, which is copied.
   */
  setHeaders(headers) {
    const self = this;
    requireHeaders(headers, "Headers");
    self._headers = Object.freeze({...headers});
  }

  /**
   * Set the strategy used to send requests (default fetch).
   *
   * @param {ResponseTransportStrategy} strategy An object with a sendWithResponse function.
   */
  setTransportStrategy(strategy) {
    const self = this;
    requireResponseStrategy(strategy);
    self._transportStrategy = strategy;
  }

  /**
   * Set how long a request may take (default 300 seconds).
   *
   * @param {number} timeoutSeconds Positive integer of seconds.
   */
  setRequestTimeout(timeoutSeconds) {
    const self = this;
    requirePositiveInteger(timeoutSeconds, "Request timeout");
    self._requestTimeout = timeoutSeconds;
  }

  /**
   * Remove the request timeout so requests wait indefinitely.
   */
  clearRequestTimeout() {
    const self = this;
    self._requestTimeout = null;
  }

  /**
   * Replace the timer used for request timeouts. Intended for tests.
   *
   * @private
   * @param {TimerHooks} timer Timer hooks.
   */
  _setTimer(timer) {
    const self = this;
    self._timer = timer;
  }

  /**
   * Build the client.
   *
   * @return {McpClient} The new client, which is not connected yet.
   * @throws {Error} If the endpoint is not set.
   */
  build() {
    const self = this;
    if (self._endpoint === null) {
      throw new Error("Endpoint must be set.");
    }
    return new McpClient(self);
  }
}

export {
  EMPTY_RESULT_TEXT,
  McpClient,
  McpClientBuilder,
  McpError,
  McpToolDefinition,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  getResultText,
  getSseEventData,
  makeJsonRpcNotification,
  makeJsonRpcRequest,
  parseJsonRpcResponse,
};
