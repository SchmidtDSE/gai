/**
 * Parts of the MCP client which do not depend on the protocol revision: JSON-RPC and SSE parsing,
 * the error and tool definition types, the HTTP exchange and the tool helpers.
 *
 * @license BSD, see LICENSE.md.
 */

import {ToolAbortSignal, ToolBuilder, toAbortSignalView} from "./tool.js";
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

/** Default seconds a request may take. */
const DEFAULT_REQUEST_TIMEOUT_SECONDS = 300;

/** Most pages of tools which listTools follows before giving up. */
const MAX_TOOL_PAGES = 100;

/** Input schema of a tool which has none or whose schema is not an object schema. */
const EMPTY_SCHEMA = deepFreezeJsonCopy({type: "object", properties: {}}, "Schema");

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
 * Get the text of a tool call result, failing if the result says the tool failed.
 *
 * @example
 * readCallResult({content: [{type: "text", text: "a"}]});  // "a"
 *
 * @param {*} result The result of tools/call.
 * @param {boolean=} isAnyStructuredAllowed True to accept structured content of any JSON type.
 * @return {string} The text of the result.
 * @throws {McpError} If the result has isError set, with the text as the message.
 */
function readCallResult(result, isAnyStructuredAllowed) {
  const text = getResultText(result, isAnyStructuredAllowed);
  if (isObject(result) && result.isError === true) {
    throw new McpError(text, null, null);
  } else {
    return text;
  }
}

/**
 * List every tool of a server by following the pages.
 *
 * @example
 * const definitions = await listAllTools(async (cursor) => fetchResult(cursor));
 *
 * @param {function(string|null): Promise<*>} fetchPage Gets the result of one tools/list request
 *     given the cursor of the previous page or null for the first.
 * @return {Promise<Array<McpToolDefinition>>} Frozen array of the tools.
 * @throws {McpError} If there are too many pages or a tool has no name.
 */
async function listAllTools(fetchPage) {
  const definitions = [];
  let cursor = null;
  let pages = 0;
  do {
    pages += 1;
    if (pages > MAX_TOOL_PAGES) {
      throw new McpError(`Server listed more than ${MAX_TOOL_PAGES} pages of tools.`, null, null);
    }
    const result = await fetchPage(cursor);
    const safeResult = isObject(result) ? result : {};
    getArrayOrDefault(safeResult.tools, []).forEach((x) => {
      const entry = isObject(x) ? x : {};
      if (typeof entry.name !== "string" || entry.name.trim() === "") {
        throw new McpError("Server listed a tool without a name.", null, null);
      } else {
        definitions.push(new McpToolDefinition(entry.name, entry.description, entry.inputSchema));
      }
    });
    cursor = getStringOrDefault(safeResult.nextCursor, null, false);
  } while (cursor !== null);

  return Object.freeze(definitions);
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
 * const reply = await exchange.request("tools/list", {}, signal, {}, null);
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
    /** @private {Array<string>} Lowercase header names dropped from the builder headers. */
    self._reservedHeaders = Object.freeze([...reservedHeaders]);
    /** @private {Array<string>} Lowercase header name prefixes dropped from the builder headers. */
    self._reservedHeaderPrefixes = Object.freeze([...(reservedHeaderPrefixes || [])]);
    /** @private {number} Last request id used, never reset. */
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
   * Send a request and read its response.
   *
   * @example
   * const reply = await exchange.request("tools/list", {}, signal, {}, null);
   *
   * @param {string} method The JSON-RPC method.
   * @param {Object|undefined} params The parameters.
   * @param {AbortSignal|undefined} signal Optional signal which cancels the request.
   * @param {Object<string, string>} extraHeaders Headers of the client which replace builder
   *     headers of the same name.
   * @param {?function(number, string): void} onCancel Called with the request id and the reason
   *     if a timeout or cancel stops the request, or null to do nothing.
   * @return {Promise<McpReply>} The reply.
   * @throws {McpError} If the response holds a JSON-RPC error.
   */
  async request(method, params, signal, extraHeaders, onCancel) {
    const self = this;
    self._lastId += 1;
    const id = self._lastId;
    const body = makeJsonRpcRequest(id, method, params);
    const onAbort = onCancel === null ? null : (reason) => onCancel(id, reason);
    const response = await self.post("POST", body, method, signal, extraHeaders, onAbort);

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
    await self.post("POST", body, method, signal, extraHeaders, null);
  }

  /**
   * Make one HTTP request with its own abort controller and the request timeout.
   *
   * A transport which ignores its signal is still stopped waiting on. A cancel rejects with an
   * AbortError and a timeout with a TimeoutError.
   *
   * @example
   * await exchange.post("DELETE", "", "disconnect", undefined, {}, null);
   *
   * @param {string} httpMethod The HTTP method like POST.
   * @param {string} body The request body.
   * @param {string} label What the request is, for the timeout message.
   * @param {AbortSignal|undefined} signal Optional signal which cancels the request.
   * @param {Object<string, string>} extraHeaders Headers of the client.
   * @param {?function(string): void} onAbort Called with the reason if a timeout or cancel stops
   *     the request, or null to do nothing.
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
      if (ownSignal.getAborted() && onAbort !== null) {
        onAbort(error.message);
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
      .filter(([key]) => !self._isReservedHeader(key.toLowerCase()))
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
  _isReservedHeader(lowerName) {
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

export {
  DEFAULT_REQUEST_TIMEOUT_SECONDS,
  EMPTY_RESULT_TEXT,
  McpError,
  McpHttpExchange,
  McpReply,
  McpToolDefinition,
  buildMcpTool,
  buildMcpTools,
  getResultText,
  getSseEventData,
  listAllTools,
  makeJsonRpcNotification,
  makeJsonRpcRequest,
  parseJsonRpcResponse,
  readCallResult,
};
