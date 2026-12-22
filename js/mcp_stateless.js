/**
 * The stateless client for MCP revision 2026-07-28: no handshake and no session, every request
 * carries its own protocol version, client information and capabilities.
 *
 * @license BSD, see LICENSE.md.
 */

import {GAI_VERSION} from "./request.js";
import {Optional, makeEmpty, makeOptionalOf} from "./support.js";
import {
  McpError,
  McpHttpExchange,
  ToolEnumerator,
  buildMcpTool,
  buildMcpTools,
  readCallResult,
} from "./mcp_shared.js";
import {encodeHeaderValue, getAtPath, getHeaderText, getToolHeaders} from "./mcp_headers.js";
import {toAbortSignalView} from "./tool.js";
import {
  getIfNoneOrDefault,
  getStringOrDefault,
  isObject,
  isPlainObject,
  makeAbortError,
  requireNonEmptyString,
  tryParseJson,
} from "./validation.js";

/**
 * The protocol revision this client speaks.
 *
 * @private
 */
const STATELESS_PROTOCOL_VERSION = "2026-07-28";

/**
 * Most times a server may answer one tools/call with input_required before giving up.
 *
 * @private
 */
const MAX_INPUT_RETRIES = 10;

/**
 * Header names (lowercase) which the client always sets itself.
 *
 * @private
 */
const RESERVED_HEADERS = Object.freeze([
  "accept",
  "content-type",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
  "mcp-session-id",
]);

/**
 * Prefixes (lowercase) of header names which the client always sets itself.
 *
 * @private
 */
const RESERVED_HEADER_PREFIXES = Object.freeze(["mcp-param-"]);

/**
 * JSON-RPC code of a server saying the headers do not match the body.
 *
 * @private
 */
const HEADER_MISMATCH_CODE = -32020;

/**
 * Determine if an error is the server saying the call headers did not match.
 *
 * Errors crossing the transport boundary are discriminated by name rather than by class so
 * the check holds for anything thrown (browser or mock transport errors included).
 *
 * @private
 * @param {*} error What the call failed with.
 * @return {boolean} True for the header mismatch JSON-RPC error.
 */
function isHeaderMismatchError(error) {
  if (!isObject(error) || error.name !== "McpError") {
    return false;
  }
  const code = typeof error.getCode === "function" ? error.getCode() : makeEmpty();
  return code.getIsPresent() && code.getValue() === HEADER_MISMATCH_CODE;
}

/**
 * JSON-RPC code of a server which does not speak the requested protocol version.
 *
 * @private
 */
const UNSUPPORTED_VERSION_CODE = -32022;

/**
 * JSON-RPC code of a server which needs a capability the client did not declare.
 *
 * @private
 */
const MISSING_CAPABILITY_CODE = -32021;

/**
 * Message for an argument which cannot be sent in a header, in two parts.
 *
 * @private
 */
const HEADER_NOT_SENDABLE_ERROR_HEAD = "cannot be sent in the";
const HEADER_NOT_SENDABLE_ERROR_TAIL = "header: it must be a string, boolean or safe integer.";

/**
 * Prefix of the warning for a tool ignored because of its annotations.
 *
 * @private
 */
const IGNORING_TOOL_MESSAGE_START = "Gai MCP: ignoring tool";

/**
 * Get the type of a result of a request: complete unless the server says otherwise.
 *
 * @example
 * readResultType({resultType: "input_required"});  // "input_required"
 * readResultType({content: []});  // "complete"
 *
 * @param {*} result The result member of a response.
 * @return {string} Either complete or input_required.
 * @throws {McpError} If the server sent another type.
  *
  * @private
 */
function readResultType(result) {
  const type = isObject(result) ? result.resultType : undefined;
  if (type === undefined || type === "complete" || type === "input_required") {
    return type === undefined ? "complete" : type;
  } else {
    throw new McpError(`Server sent an unknown result type "${String(type)}".`);
  }
}

/**
 * Get the inputRequests of an input_required result.
 *
 * @example
 * getInputRequests({inputRequests: {a: {method: "elicitation/create"}}});  // the object
 * getInputRequests({requestState: "x"}).getIsPresent();  // false
 *
 * @param {Object} result The result member.
 * @return {Optional<Object>} The requests by key, or empty if there are none.
  *
  * @private
 */
function getInputRequests(result) {
  const requests = result.inputRequests;
  if (isPlainObject(requests) && Object.keys(requests).length > 0) {
    return makeOptionalOf(requests);
  } else {
    return makeEmpty();
  }
}

/**
 * Stateless client for one MCP server speaking revision 2026-07-28. Make one with
 * McpClientBuilder, which returns it as an McpClient.
 *
 * Nothing is sent to connect or disconnect. Every request states the protocol version, so the
 * only state is whether connect was called and what the tools of the server have annotated with
 * x-mcp-header. Cancelling or timing out only aborts the HTTP request, which is how this
 * revision stops work. It owns an McpHttpExchange (composition, no inheritance).
 *
 * @example
 * const builder = new McpClientBuilder();
 * builder.setEndpoint("https://example.com/mcp");
 * builder.setProtocolVersion("2026-07-28");
 * const client = builder.build();
 * await client.connect();
 * const text = await client.callTool("query", {sql_query: "SELECT 1"});
  *
  * @private
 */
class McpStatelessClient {
  /**
   * Create a client from a builder. Use McpClientBuilder.build instead of calling this directly.
   *
   * @param {McpClientBuilder} builder Builder with an endpoint set.
   */
  constructor(builder) {
    const self = this;
    /**
     * Sends the messages.
     *
     * @private
     * @type {McpHttpExchange}
     */
    self._exchange = new McpHttpExchange(builder, RESERVED_HEADERS, RESERVED_HEADER_PREFIXES);
    /**
     * True once connect was called and disconnect was not.
     *
     * @private
     * @type {boolean}
     */
    self._connected = false;
    /**
     * Annotated arguments by name of tool listed.
     *
     * @private
     * @type {Map<string, McpToolHeaders>}
     */
    self._toolHeaders = new Map();
    /**
     * Why each tool listed was ignored, by name.
     *
     * @private
     * @type {Map<string, string>}
     */
    self._rejected = new Map();
  }

  /**
   * Get the endpoint.
   *
   * @return {string} URL of the MCP endpoint.
   */
  getEndpoint() {
    const self = this;
    return self._exchange.getEndpoint();
  }

  /**
   * Get the headers sent with every request.
   *
   * @return {Object<string, string>} Frozen headers.
   */
  getHeaders() {
    const self = this;
    return self._exchange.getHeaders();
  }

  /**
   * Get the transport strategy.
   *
   * @return {ResponseTransportStrategy} Strategy used to send requests.
   */
  getTransportStrategy() {
    const self = this;
    return self._exchange.getTransportStrategy();
  }

  /**
   * Get the request timeout.
   *
   * @return {Optional<number>} Seconds a request may take or null for no limit.
   */
  getRequestTimeout() {
    const self = this;
    return self._exchange.getRequestTimeout();
  }

  /**
   * Get the timer hooks.
   *
   * @return {TimerHooks} Hooks used for request timeouts.
   */
  getTimer() {
    const self = this;
    return self._exchange.getTimer();
  }

  /**
   * Determine if connect was called.
   *
   * @return {boolean} True if connected.
   */
  getIsConnected() {
    const self = this;
    return self._connected;
  }

  /**
   * Get the protocol version, which is known without talking to the server.
   *
   * @return {string} Always 2026-07-28.
   */
  getProtocolVersion() {
    const self = this;
    return makeOptionalOf(STATELESS_PROTOCOL_VERSION);
  }

  /**
   * Get ready to make requests. Nothing is sent and calling it again does nothing.
   *
   * @example
   * await client.connect();
   *
   * @param {AbortSignal=} signal Optional signal, checked once.
   * @return {Promise<void>} Resolves when ready.
   * @throws {Error} If the signal is invalid or aborted (an AbortError).
   */
  async connect(signal) {
    const self = this;
    if (toAbortSignalView(signal).getAborted()) {
      throw makeAbortError();
    }
    self._connected = true;
  }

  /**
   * List the tools of the server, following every page, and learn which have x-mcp-header
   * annotations. Tools whose annotations are invalid are left out with a console warning.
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
    return await self._refreshTools(signal);
  }

  /**
   * Call a tool of the server.
   *
   * Arguments of a tool listed with x-mcp-header annotations are also sent as Mcp-Param-*
   * headers. A server asking for more input is asked again with the state it gave, up to
   * MAX_INPUT_RETRIES times. A server which says the headers do not match gets one repeat after
   * the tools are listed again.
   *
   * @example
   * const text = await client.callTool("query", {sql_query: "SELECT 1"});
   *
   * @param {string} name The name of the tool on the server.
   * @param {Object} args The arguments of the tool.
   * @param {AbortSignal=} signal Optional signal which cancels the call.
   * @return {Promise<string>} The text of the result: its text items joined by a newline, else
   *     its structured content as JSON, else a fixed text saying there was no content.
   * @throws {Error} If the client is not connected, an argument is invalid, the tool was ignored
   *     or an annotated argument cannot be sent as a header.
   * @throws {McpError} If the server reports an error or the tool result has isError set.
   */
  async callTool(name, args, signal) {
    const self = this;
    requireNonEmptyString(name, "Name");
    if (!isPlainObject(args)) {
      throw new Error("Arguments must be an object.");
    }
    self._requireConnected();

    const headers = self._makeCallHeaders(name, args);
    try {
      return await self._callWithInput(name, args, headers, signal);
    } catch (e) {
      return await self._recoverFromCallError(e, name, args, headers, signal);
    }
  }

  /**
   * Repeat a call once if the error says the headers do not match, otherwise rethrow it.
   *
   * @example
   * return await self._recoverFromCallError(error, "query", args, headers, signal);
   *
   * @private
   * @param {*} error What the call failed with.
   * @param {string} name The name of the tool.
   * @param {Object} args The arguments.
   * @param {Object<string, string>} headers The headers which were sent.
   * @param {AbortSignal=} signal Optional signal which cancels the call.
   * @return {Promise<string>} The text of the result of the repeated call.
   * @throws {*} The error if it is not a header mismatch or the repeat changes nothing.
   */
  async _recoverFromCallError(error, name, args, headers, signal) {
    const self = this;
    if (isHeaderMismatchError(error)) {
      return await self._repeatAfterMismatch(name, args, headers, error, signal);
    } else {
      throw error;
    }
  }

  /**
   * Make a tool which calls a tool of the server, passing its schema through.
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
    return buildMcpTool(self, definition);
  }

  /**
   * Make tools for the tools of the server, optionally only some of them.
   *
   * @example
   * const tools = await client.buildTools(["query"]);
   *
   * @param {Array<string>=} names Names of the tools wanted. Names the server does not have are
   *     ignored. All tools are used if not given.
   * @return {Promise<Array<Tool>>} The built tools.
   * @throws {Error} If a tool wanted has a name Gai cannot send, naming it.
   */
  async buildTools(names) {
    const self = this;
    return await buildMcpTools(self, names);
  }

  /**
   * Forget the connection and what was learned about the tools. Nothing is sent. Safe to call at
   * any time and twice.
   *
   * @example
   * await client.disconnect();
   *
   * @return {Promise<void>} Resolves when done.
   */
  async disconnect() {
    const self = this;
    self._connected = false;
    self._toolHeaders = new Map();
    self._rejected = new Map();
  }

  /**
   * Check that connect was called.
   *
   * @private
   * @throws {Error} If not connected.
   */
  _requireConnected() {
    const self = this;
    if (!self._connected) {
      throw new Error("MCP client is not connected.");
    }
  }

  /**
   * Make the metadata every request must carry.
   *
   * @private
   * @return {Object} A new object with the protocol version, client information and
   *     capabilities, which are none.
   */
  _makeMeta() {
    const self = this;
    return {
      "io.modelcontextprotocol/protocolVersion": STATELESS_PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientInfo": {name: "gai", version: GAI_VERSION},
      "io.modelcontextprotocol/clientCapabilities": {},
    };
  }

  /**
   * Make the headers every request needs.
   *
   * @private
   * @param {string} method The JSON-RPC method.
   * @return {Object<string, string>} The protocol version and method headers.
   */
  _makeBaseHeaders(method) {
    const self = this;
    return {"MCP-Protocol-Version": STATELESS_PROTOCOL_VERSION, "Mcp-Method": method};
  }

  /**
   * Make the headers of a tools/call: the name and the annotated arguments.
   *
   * @private
   * @param {string} name The name of the tool.
   * @param {Object} args The arguments.
   * @return {Object<string, string>} The headers.
   * @throws {Error} If the tool was ignored or an annotated argument cannot be sent.
   */
  _makeCallHeaders(name, args) {
    const self = this;
    if (self._rejected.has(name)) {
      throw new Error(`Tool "${name}" was ignored: ${self._rejected.get(name)}`);
    }

    const headers = self._makeBaseHeaders("tools/call");
    headers["Mcp-Name"] = encodeHeaderValue(name);
    const known = self._toolHeaders.get(name);
    const annotated = known === undefined ? [] : known.getHeaders();
    annotated.forEach((x) => {
      const value = getIfNoneOrDefault(getAtPath(args, x.getPath()), null);
      const text = value === null ? makeEmpty() : getHeaderText(value);
      text.doIf(
        (headerText) => {
          headers[x.getHeaderName()] = encodeHeaderValue(headerText);
        },
        () => {
          if (value === null) {
            return;
          }
          throw new Error([
            `Argument ${x.getPath().join(".")} of tool "${name}"`,
            HEADER_NOT_SENDABLE_ERROR_HEAD,
            `${x.getHeaderName()} ${HEADER_NOT_SENDABLE_ERROR_TAIL}`,
          ].join(" "));
        },
      );
    });
    return headers;
  }

  /**
   * List every page of tools, keep the valid ones and replace what is known about annotations.
   *
   * @private
   * @param {AbortSignal=} signal Optional signal which cancels the requests.
   * @return {Promise<Array<McpToolDefinition>>} Frozen array of the tools which are usable.
   */
  async _refreshTools(signal) {
    const self = this;
    const headers = self._makeBaseHeaders("tools/list");
    const enumerator = new ToolEnumerator(async (cursor) => {
      const meta = self._makeMeta();
      const params = cursor === null ? {_meta: meta} : {cursor: cursor, _meta: meta};
      const result = (await self._request("tools/list", params, signal, headers)).getResult();
      if (readResultType(result) !== "complete") {
        throw new McpError("Server answered tools/list with input_required.");
      }
      return result;
    });
    const listed = await enumerator.getTools();

    const toolHeaders = new Map();
    const rejected = new Map();
    const usable = listed.filter((x) => {
      const found = getToolHeaders(x.getInputSchema());
      return found.getProblem().doIf(
        (problem) => {
          rejected.set(x.getName(), problem);
          console.warn([IGNORING_TOOL_MESSAGE_START, `"${x.getName()}":`, problem].join(" "));
          return false;
        },
        () => {
          toolHeaders.set(x.getName(), found);
          return true;
        },
      );
    });
    if (self._connected) {
      self._toolHeaders = toolHeaders;
      self._rejected = rejected;
    }
    return Object.freeze(usable);
  }

  /**
   * Repeat a call once after the server said the headers do not match, if listing the tools
   * again changes the headers.
   *
   * @private
   * @param {string} name The name of the tool.
   * @param {Object} args The arguments.
   * @param {Object<string, string>} sent The headers which were sent.
   * @param {McpError} error What the server said.
   * @param {AbortSignal=} signal Optional signal which cancels the call.
   * @return {Promise<string>} The text of the result.
   * @throws {McpError} The original error if there is nothing to change or the refresh failed.
   */
  async _repeatAfterMismatch(name, args, sent, error, signal) {
    const self = this;
    const headers = await self._getRefreshedHeaders(name, args, sent, signal);
    if (self._getIsSameHeaders(headers, sent)) {
      throw error;
    } else {
      return await self._callWithInput(name, args, headers, signal);
    }
  }

  /**
   * List the tools again and rebuild the headers of a call.
   *
   * @example
   * const headers = await self._getRefreshedHeaders("query", args, sent, signal);
   *
   * @private
   * @param {string} name The name of the tool.
   * @param {Object} args The arguments.
   * @param {Object<string, string>} sent The headers which were sent.
   * @param {AbortSignal=} signal Optional signal which cancels the call.
   * @return {Promise<Object<string, string>>} The rebuilt headers, or those sent if refreshing or
   *     rebuilding failed with anything but a cancel or a timeout.
   * @throws {Error} An AbortError or TimeoutError.
   */
  async _getRefreshedHeaders(name, args, sent, signal) {
    const self = this;
    try {
      await self._refreshTools(signal);
      return self._makeCallHeaders(name, args);
    } catch (e) {
      if (e.name === "AbortError" || e.name === "TimeoutError") {
        throw e;
      } else {
        return sent;
      }
    }
  }

  /**
   * Check if two sets of headers are the same.
   *
   * @example
   * self._getIsSameHeaders({a: "1"}, {a: "1"});  // true
   *
   * @private
   * @param {Object<string, string>} first The first headers.
   * @param {Object<string, string>} second The second headers.
   * @return {boolean} True if both have the same names and values in the same order.
   */
  _getIsSameHeaders(first, second) {
    return JSON.stringify(first) === JSON.stringify(second);
  }

  /**
   * Call a tool, asking again while the server answers that it needs input.
   *
   * @private
   * @param {string} name The name of the tool.
   * @param {Object} args The arguments.
   * @param {Object<string, string>} headers The headers of the call.
   * @param {AbortSignal=} signal Optional signal which cancels the call.
   * @return {Promise<string>} The text of the result.
   * @throws {McpError} If the server reports an error, needs input which cannot be given or asks
   *     too many times.
   */
  async _callWithInput(name, args, headers, signal) {
    const self = this;
    let requestState = makeEmpty();
    let inputResponses = makeEmpty();
    for (let retries = 0; retries <= MAX_INPUT_RETRIES; retries += 1) {
      const params = self._makeCallParams(name, args, requestState, inputResponses);
      const result = (await self._request("tools/call", params, signal, headers)).getResult();
      if (readResultType(result) === "complete") {
        return readCallResult(result, true);
      }
      const input = self._readInputRequired(result);
      requestState = input.requestState;
      if (input.requests.getIsPresent()) {
        const responses = await self._resolveInputRequests(input.requests.getValue(), signal);
        inputResponses = makeOptionalOf(responses);
      } else {
        inputResponses = makeEmpty();
      }
    }
    throw new McpError(
      `Server asked for input more than ${MAX_INPUT_RETRIES} times for tool "${name}"; giving up.`,
      null,
      null,
    );
  }

  /**
   * Make the tools/call params, carrying the request state and input responses when set.
   *
   * @private
   * @param {string} name The name of the tool.
   * @param {Object} args The arguments.
   * @param {Optional<string>} requestState The request state of the server, or empty.
   * @param {Optional<Object>} inputResponses The responses of the client, or empty.
   * @return {Object} The params.
   */
  _makeCallParams(name, args, requestState, inputResponses) {
    const self = this;
    const params = {name: name, arguments: args, _meta: self._makeMeta()};
    inputResponses.doIfPresent((x) => {
      params.inputResponses = x;
    });
    requestState.doIfPresent((x) => {
      params.requestState = x;
    });
    return params;
  }

  /**
   * Read the follow-up of an input_required result, validating that one was sent.
   *
   * @private
   * @param {Object} result The result of the server.
   * @return {{requestState: Optional<string>, requests: Optional<Object>}} The request state and
   *     the input requests of the result (the requests empty when only the request state was sent).
   * @throws {McpError} If the result holds neither input requests nor a request state.
   */
  _readInputRequired(result) {
    const requests = getInputRequests(result);
    const hasRequestState = typeof result.requestState === "string";
    const requestState = hasRequestState ? makeOptionalOf(result.requestState) : makeEmpty();
    if (!requests.getIsPresent() && !requestState.getIsPresent()) {
      throw new McpError(
        "Server sent input_required without inputRequests or requestState.",
        null,
        null,
      );
    }
    return {requestState: requestState, requests: requests};
  }

  /**
   * Answer the requests for input of a server. No handler can be configured yet, so this always
   * fails, naming what was asked.
   *
   * @private
   * @param {Object} inputRequests The requests by key, at least one.
   * @param {AbortSignal=} signal Optional signal which cancels the call.
   * @return {Promise<Object>} The inputResponses by key (never, today).
   * @throws {McpError} Always.
   */
  async _resolveInputRequests(inputRequests, signal) {
    const self = this;
    const asked = Object.entries(inputRequests).map(([key, value]) => {
      const method = getStringOrDefault(isObject(value) ? value.method : null, "unknown", false);
      return {key: key, method: method};
    });
    const text = asked.map((x) => `${x.method} "${x.key}"`).join(", ");
    throw new McpError(
      `Server requested input (${text}); no input handler is configured.`,
      null,
      {inputRequests: asked},
    );
  }

  /**
   * Send one request, turning HTTP failures which hold a JSON-RPC error into McpErrors.
   *
   * @private
   * @param {string} method The JSON-RPC method.
   * @param {Object} params The parameters.
   * @param {AbortSignal=} signal Optional signal which cancels the request.
   * @param {Object<string, string>} headers The headers of the client.
   * @return {Promise<McpReply>} The reply.
   * @throws {McpError} If the response holds a JSON-RPC error or is a 400, 404 or 405.
   */
  async _request(method, params, signal, headers) {
    const self = this;
    try {
      return await self._exchange.request(method, params, signal, headers, makeEmpty());
    } catch (e) {
      throw self._translateHttpError(e);
    }
  }

  /**
   * Make an McpError of an HTTP failure which says what went wrong with the protocol.
   *
   * @private
   * @param {*} error What the request failed with.
   * @return {*} An McpError for a 400 or 404 with a JSON-RPC error body and for a 400, 404 or 405
   *     without one, else the error as it is.
   */
  _translateHttpError(error) {
    const self = this;
    const status = isObject(error) ? error.status : undefined;
    if (status !== 400 && status !== 404 && status !== 405) {
      return error;
    }

    const parsed = typeof error.body === "string" ? tryParseJson(error.body) : null;
    const body = parsed !== null && parsed.getIsValid() ? parsed.getValue() : null;
    const rpcError = isObject(body) ? body.error : null;
    if (status !== 405 && isObject(rpcError) && Number.isInteger(rpcError.code)) {
      return self._makeRpcError(rpcError);
    } else {
      return new McpError(
        `MCP server answered HTTP ${status} without a JSON-RPC error. It may not support ` +
          `protocol version ${STATELESS_PROTOCOL_VERSION}; for a server which speaks 2025-11-25 ` +
          "use builder.setProtocolVersion(\"2025-11-25\").",
        null,
        null,
      );
    }
  }

  /**
   * Make an McpError of the JSON-RPC error of an HTTP failure, adding a hint for the codes the
   * protocol defines.
   *
   * @private
   * @param {Object} rpcError The error member, with an integer code.
   * @return {McpError} The error.
   */
  _makeRpcError(rpcError) {
    const self = this;
    let text = getStringOrDefault(rpcError.message, "MCP server reported an error.");
    const supported = isObject(rpcError.data) ? rpcError.data.supported : undefined;
    const isList = Array.isArray(supported) && supported.every((x) => typeof x === "string");
    if (rpcError.code === UNSUPPORTED_VERSION_CODE && isList) {
      text += ` Supported versions: ${supported.join(", ")}.`;
    } else if (rpcError.code === MISSING_CAPABILITY_CODE) {
      text += " This client declares no capabilities.";
    }
    return new McpError(text, rpcError.code, rpcError.data);
  }
}

export {MAX_INPUT_RETRIES, McpStatelessClient, STATELESS_PROTOCOL_VERSION};
