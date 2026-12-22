/**
 * The stateful client for MCP revision 2025-11-25 (initialize handshake and Mcp-Session-Id).
 *
 * @license BSD, see LICENSE.md.
 */

import {GAI_VERSION} from "./request.js";
import {
  McpError,
  McpHttpExchange,
  ToolEnumerator,
  buildMcpTool,
  buildMcpTools,
  readCallResult,
} from "./mcp_shared.js";
import {
  getStringOrDefault,
  isObject,
  isPlainObject,
  requireNonEmptyString,
} from "./validation.js";
import {Optional, assertGiven, makeEmpty, makeOptionalOf} from "./support.js";

/**
 * The protocol revision this client asks for.
 *
 * @private
 */
const PROTOCOL_VERSION = "2025-11-25";

/**
 * Protocol revisions this client accepts from a server in its initialize answer. This is not the
 * list of revisions a client can be built for (see CLIENT_PROTOCOL_VERSIONS in mcp.js).
  *
  * @private
 */
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([PROTOCOL_VERSION, "2025-06-18", "2025-03-26"]);

/**
 * Header names (lowercase) which the client always sets itself.
 *
 * @private
 */
const RESERVED_HEADERS = Object.freeze([
  "accept",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
]);

/**
 * Mutable state of the connection of one client: session and protocol version.
  *
  * @private
 */
class McpSession {
  /**
   * Create the state of a client which has not connected.
   */
  constructor() {
    const self = this;
    /**
     * The Mcp-Session-Id of the server or null.
     *
     * @private
     * @type {Optional<string>}
     */
    self._sessionId = makeEmpty();
    /**
     * The negotiated protocol version or null.
     *
     * @private
     * @type {Optional<string>}
     */
    self._protocolVersion = makeEmpty();
    /**
     * True once the handshake is complete.
     *
     * @private
     * @type {boolean}
     */
    self._connected = false;
    /**
     * The handshake in progress or null.
     *
     * @private
     * @type {Optional<Promise<void>>}
     */
    self._connectPromise = makeEmpty();
  }

  /**
   * Get the session id.
   *
   * @return {Optional<string>} The id or null if the server did not give one.
   */
  getSessionId() {
    const self = this;
    return self._sessionId;
  }

  /**
   * Get the protocol version.
   *
   * @return {Optional<string>} The negotiated version or null if not connected.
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
  getIsConnected() {
    const self = this;
    return self._connected;
  }

  /**
   * Get the handshake in progress.
   *
   * @return {Optional<Promise<void>>} The attempt or null if there is none.
   */
  getConnectPromise() {
    const self = this;
    return self._connectPromise;
  }

  /**
   * Set the session id.
   *
   * @param {string} sessionId The value.
   * @throws {Error} If sessionId is null or undefined. Use setNoSessionId for none.
   */
  setSessionId(sessionId) {
    const self = this;
    assertGiven(sessionId, "SessionId");
    self._sessionId = makeOptionalOf(sessionId);
  }

  /**
   * Record that there is no session id.
   */
  setNoSessionId() {
    const self = this;
    self._sessionId = makeEmpty();
  }

  /**
   * Set the negotiated protocol version.
   *
   * @param {string} protocolVersion The value.
   * @throws {Error} If protocolVersion is null or undefined. Use setNoProtocolVersion for none.
   */
  setProtocolVersion(protocolVersion) {
    const self = this;
    assertGiven(protocolVersion, "ProtocolVersion");
    self._protocolVersion = makeOptionalOf(protocolVersion);
  }

  /**
   * Record that no protocol version is negotiated.
   */
  setNoProtocolVersion() {
    const self = this;
    self._protocolVersion = makeEmpty();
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
   * @param {Promise<void>} connectPromise The value.
   * @throws {Error} If connectPromise is null or undefined. Use setNoConnectPromise for none.
   */
  setConnectPromise(connectPromise) {
    const self = this;
    assertGiven(connectPromise, "ConnectPromise");
    self._connectPromise = makeOptionalOf(connectPromise);
  }

  /**
   * Record that no handshake is in progress.
   */
  setNoConnectPromise() {
    const self = this;
    self._connectPromise = makeEmpty();
  }

  /**
   * Forget the session, version and connection but not the handshake in progress.
   */
  reset() {
    const self = this;
    self.setNoSessionId();
    self.setNoProtocolVersion();
    self._connected = false;
  }
}

/**
 * Stateful client for one MCP server speaking revision 2025-11-25. Make one with
 * McpClientBuilder, which returns it as an McpClient.
 *
 * Settings are fixed once built. The connection state is the only thing which changes. It owns an
 * McpHttpExchange (composition, no inheritance) and tells it which headers to add and what to do
 * when a request is cancelled.
 *
 * @example
 * const builder = new McpClientBuilder();
 * builder.setEndpoint("https://example.com/mcp");
 * const client = builder.build();
 * await client.connect();
 * const text = await client.callTool("query", {sql_query: "SELECT 1"});
  *
  * @private
 */
class McpSessionClient {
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
    self._exchange = new McpHttpExchange(builder, RESERVED_HEADERS);
    /**
     * State of the connection.
     *
     * @private
     * @type {McpSession}
     */
    self._session = new McpSession();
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
   * Determine if the handshake with the server is complete.
   *
   * @return {boolean} True if connected.
   */
  getIsConnected() {
    const self = this;
    return self._session.getIsConnected();
  }

  /**
   * Get the session id the server gave.
   *
   * @return {Optional<string>} The id or null if not connected or the server is stateless.
   */
  getSessionId() {
    const self = this;
    return self._session.getSessionId();
  }

  /**
   * Get the negotiated protocol version.
   *
   * @return {Optional<string>} The version or null if not connected.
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
    if (self._session.getIsConnected()) {
      return;
    }

    const inFlight = self._session.getConnectPromise();
    const attempt = inFlight.doIf(
      (promise) => promise,
      () => self._startConnect(signal),
    );
    await attempt;
  }

  /**
   * Start a new connection attempt and share it with later callers.
   *
   * @private
   * @param {AbortSignal=} signal Optional signal which cancels the attempt.
   * @return {Promise<void>} The attempt.
   */
  _startConnect(signal) {
    const self = this;
    const attempt = self._connectOnce(signal);
    self._session.setConnectPromise(attempt);
    return attempt;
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
    const enumerator = new ToolEnumerator(async (cursor) => {
      const params = cursor === null ? {} : {cursor: cursor};
      return (await self._request("tools/list", params, signal, true)).getResult();
    });
    return await enumerator.getTools();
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
    return readCallResult(reply.getResult());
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
    return buildMcpTool(self, definition);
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
    return await buildMcpTools(self, names);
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
    await self._session.getSessionId().doIf(
      () => self._sendDisconnectConfirmed(),
      () => undefined,
    );
    self._session.reset();
  }

  /**
   * Ask the server to end the session, ignoring any failure of the request.
   *
   * @private
   * @return {Promise<void>} Resolves when the attempt is done, however it went.
   */
  async _sendDisconnectConfirmed() {
    const self = this;
    try {
      await self._exchange.post(
        "DELETE",
        "",
        "disconnect",
        undefined,
        self._makeHeaders(),
        makeEmpty(),
      );
    } catch (e) {
      // Ending a session is best effort and a server may refuse it.
    }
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
      self._session.setNoConnectPromise();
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
      reply.getResponse().getHeader("mcp-session-id").doIfPresent((x) => {
        if (getStringOrDefault(x, "", false) !== "") {
          session.setSessionId(x);
        }
      });
      session.setProtocolVersion(version);
      await self._exchange.notify(
        "notifications/initialized",
        undefined,
        signal,
        self._makeHeaders(),
      );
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
    if (!self._session.getIsConnected()) {
      throw new Error("MCP client is not connected.");
    }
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
      return await self._send(method, params, signal, isCancellable);
    } catch (e) {
      if (self._getIsSessionGone(e, method, sessionId)) {
        const current = self._session.getSessionId();
        const sessionIdGiven = sessionId.getIsPresent();
        const currentGiven = current.getIsPresent();
        if (sessionIdGiven && currentGiven && current.getValue() === sessionId.getValue()) {
          self._session.reset();
        }
        await self.connect(signal);
        return await self._send(method, params, signal, isCancellable);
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
   * @param {Optional<string>} sessionId The session id the request carried.
   * @return {boolean} True for a 404 on a request other than initialize which carried a session.
   */
  _getIsSessionGone(error, method, sessionId) {
    const self = this;
    const hasSession = sessionId.getIsPresent() && method !== "initialize";
    if (hasSession && isObject(error) && error.status === 404) {
      return true;
    } else {
      return false;
    }
  }

  /**
   * Send one request through the exchange with the session headers.
   *
   * @private
   * @param {string} method The JSON-RPC method.
   * @param {Object|undefined} params The parameters.
   * @param {AbortSignal=} signal Optional signal which cancels the request.
   * @param {boolean} isCancellable True if a timeout or cancel tells the server to stop.
   * @return {Promise<McpReply>} The reply.
   * @throws {McpError} If the response holds a JSON-RPC error.
   */
  async _send(method, params, signal, isCancellable) {
    const self = this;
    const onCancel = self._buildOnCancel(isCancellable);
    return await self._exchange.request(method, params, signal, self._makeHeaders(), onCancel);
  }

  /**
   * Build the onCancel callback for a request, or empty when the request is not cancellable.
   *
   * @private
   * @param {boolean} isCancellable True if a timeout or cancel tells the server to stop.
   * @return {Optional<function(number, string): void>} The callback, or empty.
   */
  _buildOnCancel(isCancellable) {
    const self = this;
    if (isCancellable) {
      return makeOptionalOf((id, reason) => self._sendCancelled(id, reason));
    } else {
      return makeEmpty();
    }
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
    self._exchange
      .notify("notifications/cancelled", params, undefined, self._makeHeaders())
      .catch(() => undefined);
  }

  /**
   * Make the headers the protocol needs on every request after the handshake began.
   *
   * @private
   * @return {Object<string, string>} The session and protocol version headers which are known.
   */
  _makeHeaders() {
    const self = this;
    const headers = {};
    self._session.getSessionId().doIfPresent((id) => {
      headers["Mcp-Session-Id"] = id;
    });
    self._session.getProtocolVersion().doIfPresent((version) => {
      headers["MCP-Protocol-Version"] = version;
    });
    return headers;
  }
}

export {McpSessionClient, PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS};
