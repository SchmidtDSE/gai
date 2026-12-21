/**
 * Client for tools served over the Model Context Protocol (Streamable HTTP): the McpClient
 * interface, the builder which makes a client for a protocol revision and the shared types.
 *
 * @license BSD, see LICENSE.md.
 */

import {
  DEFAULT_REQUEST_TIMEOUT_SECONDS,
  EMPTY_RESULT_TEXT,
  JsonRpcResponseParser,
  McpError,
  McpToolDefinition,
  ServerSentEventDataReader,
  ToolEnumerator,
  getResultText,
  makeJsonRpcNotification,
  makeJsonRpcRequest,
} from "./mcp_shared.js";
import {McpSessionClient, PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS} from "./mcp_session.js";
import {
  McpToolHeader,
  McpToolHeaders,
  SchemaWalker,
  encodeHeaderValue,
  getToolHeaders,
  isHeaderSafe,
} from "./mcp_headers.js";
import {
  MAX_INPUT_RETRIES,
  McpStatelessClient,
  STATELESS_PROTOCOL_VERSION,
} from "./mcp_stateless.js";
import {FetchTransportStrategy} from "./transport.js";
import {
  DEFAULT_TIMER,
  requireHeaders,
  requireHttpUrl,
  requireOneOf,
  requirePositiveInteger,
  requireResponseStrategy,
  unwrapOptional,
} from "./validation.js";
import {Optional, makeEmpty, makeOptionalOf} from "./optional.js";

/**
 * The interface of a client for one MCP server, which McpClientBuilder.build returns. It is a
 * duck type: there is no base class and no runtime check, a client lacking a method fails when it
 * is used.
 *
 * @typedef {Object} McpClient
 * @property {function(AbortSignal=): Promise<void>} connect Get ready to make requests (the
 *     stateless client sends nothing).
 * @property {function(): Promise<void>} disconnect End the connection, safe to call twice.
 * @property {function(AbortSignal=): Promise<Array<McpToolDefinition>>} listTools List the tools.
 * @property {function(string, Object, AbortSignal=): Promise<string>} callTool Call a tool and
 *     get the text of its result.
 * @property {function(McpToolDefinition): Tool} buildTool Make a Tool which calls a server tool.
 * @property {function(Array<string>=): Promise<Array<Tool>>} buildTools Make Tools for the server
 *     tools, optionally only some by name.
 * @property {function(): boolean} getIsConnected True once connect has finished.
 * @property {function(): Optional<string>} getProtocolVersion The revision in use: the stateful
 *     client returns empty until its handshake has finished, the stateless one always its
 *     revision.
 * @property {function(): string} getEndpoint URL of the MCP endpoint.
 *
 * @example
 * const client = builder.build();  // an McpClient
 * await client.connect();
 * const tools = await client.buildTools();
 */

/**
 * Protocol revisions a client can be built for. This is not the list of revisions a server may
 * answer with in initialize (SUPPORTED_PROTOCOL_VERSIONS).
  *
  * @private
 */
const CLIENT_PROTOCOL_VERSIONS = Object.freeze([PROTOCOL_VERSION, STATELESS_PROTOCOL_VERSION]);

/**
 * How to make the client for each version in CLIENT_PROTOCOL_VERSIONS.
 *
 * @private
 */
const CLIENT_FACTORIES = Object.freeze({
  [PROTOCOL_VERSION]: (builder) => new McpSessionClient(builder),
  [STATELESS_PROTOCOL_VERSION]: (builder) => new McpStatelessClient(builder),
});

/**
 * Builder for an McpClient. Built clients are not affected by later builder changes.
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
    /**
     * URL of the MCP endpoint or null if unset.
     *
     * @private
     * @type {Optional<string>}
     */
    self._endpoint = makeEmpty();
    /**
     * Frozen headers sent with every request.
     *
     * @private
     * @type {Object<string, string>}
     */
    self._headers = Object.freeze({});
    /**
     * Strategy used to send requests.
     *
     * @private
     * @type {ResponseTransportStrategy}
     */
    self._transportStrategy = new FetchTransportStrategy();
    /**
     * Seconds a request may take or null for no limit.
     *
     * @private
     * @type {Optional<number>}
     */
    self._requestTimeout = makeOptionalOf(DEFAULT_REQUEST_TIMEOUT_SECONDS);
    /**
     * Timer hooks used for request timeouts.
     *
     * @private
     * @type {TimerHooks}
     */
    self._timer = DEFAULT_TIMER;
    /**
     * Protocol revision the client is built for.
     *
     * @private
     * @type {string}
     */
    self._protocolVersion = PROTOCOL_VERSION;
  }

  /**
   * Get the endpoint.
   *
   * @return {Optional<string>} URL of the MCP endpoint or null if not set.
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
   * Get the protocol version.
   *
   * @return {string} The revision the built client will speak.
   */
  getProtocolVersion() {
    const self = this;
    return self._protocolVersion;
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
    self._endpoint = makeOptionalOf(endpoint);
  }

  /**
   * Set the protocol revision to build a client for (default 2025-11-25).
   *
   * @example
   * builder.setProtocolVersion("2026-07-28");
   *
   * @param {string} version One of CLIENT_PROTOCOL_VERSIONS.
   * @throws {Error} If the version is not one a client can be built for.
   */
  setProtocolVersion(version) {
    const self = this;
    requireOneOf(version, "Protocol version", CLIENT_PROTOCOL_VERSIONS);
    self._protocolVersion = version;
  }

  /**
   * Set headers sent with every request (default none), replacing earlier ones.
   *
   * The client sets content type and accept itself, and for 2025-11-25 also session and protocol
   * version headers, and for 2026-07-28 also MCP-Protocol-Version, Mcp-Method, Mcp-Name and every
   * Mcp-Param-* header. They replace same-named entries given here.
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
    self._requestTimeout = makeOptionalOf(timeoutSeconds);
  }

  /**
   * Remove the request timeout so requests wait indefinitely.
   */
  clearRequestTimeout() {
    const self = this;
    self._requestTimeout = makeEmpty();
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
   * @return {McpClient} The new client for the protocol version, which is not connected yet.
   * @throws {Error} If the endpoint is not set.
   */
  build() {
    const self = this;
    if (!self._endpoint.isPresent()) {
      throw new Error("Endpoint must be set.");
    }
    return CLIENT_FACTORIES[self._protocolVersion](self);
  }
}

export {
  CLIENT_PROTOCOL_VERSIONS,
  EMPTY_RESULT_TEXT,
  JsonRpcResponseParser,
  MAX_INPUT_RETRIES,
  McpClientBuilder,
  McpError,
  McpToolDefinition,
  McpToolHeader,
  McpToolHeaders,
  PROTOCOL_VERSION,
  STATELESS_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  SchemaWalker,
  ServerSentEventDataReader,
  ToolEnumerator,
  encodeHeaderValue,
  getResultText,
  getToolHeaders,
  isHeaderSafe,
  makeJsonRpcNotification,
  makeJsonRpcRequest,
};
