/**
 * Transport strategies used to send requests to an OpenAI API compatible endpoint.
 *
 * @license BSD, see LICENSE.md.
 */

import {Optional, makeEmpty, makeOptionalOf} from "./optional.js";

/**
 * Strategy for sending a request, allowing the network to be replaced in tests.
 *
 * The first three arguments are strings. The optional fourth carries HTTP headers such as
 * Authorization and Content-Type. The optional fifth is an AbortSignal used for cancel and
 * timeout; strategies which ignore it are still aborted by the Model.
 *
 * @typedef {Object} TransportStrategy
 * @property {function(string, string, string, Object<string, string>=, AbortSignal=):
 *     Promise<string>} send
 *     Sends message to url with the given HTTP method and optional headers, resolving to the raw
 *     response body.
 */

/**
 * Transport strategy which also returns the response status and headers, as needed by MCP.
 *
 * Takes the same arguments as send.
 *
 * @typedef {Object} ResponseTransportStrategy
 * @property {function(string, string, string, Object<string, string>=, AbortSignal=):
 *     Promise<TransportResponse>} sendWithResponse
 *     Sends message to url, resolving to the response.
 */

/**
 * Immutable HTTP response: status, headers and body.
 *
 * Header names are compared case-insensitively.
 *
 * @example
 * const response = new TransportResponse(200, {"Mcp-Session-Id": "abc"}, "{}");
 * response.getHeader("mcp-session-id");  // "abc"
 * response.getHeader("missing").getIsPresent();  // false
 */
class TransportResponse {
  /**
   * Create a response.
   *
   * @param {number} status The HTTP status code.
   * @param {Object<string, string>} headers Response headers, copied with lowercased names.
   * @param {string} body The response body text.
   */
  constructor(status, headers, body) {
    const self = this;
    /**
     * The HTTP status code.
     *
     * @private
     * @type {number}
     */
    self._status = status;
    /**
     * Frozen headers with lowercased names.
     *
     * @private
     * @type {Object<string, string>}
     */
    self._headers = Object.freeze(Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
    ));
    /**
     * The response body text.
     *
     * @private
     * @type {string}
     */
    self._body = body;
    Object.freeze(self);
  }

  /**
   * Get the HTTP status code.
   *
   * @return {number} The status.
   */
  getStatus() {
    const self = this;
    return self._status;
  }

  /**
   * Get one header.
   *
   * @param {string} name Header name, in any case.
   * @return {Optional<string>} The value, or empty if the header is absent.
   */
  getHeader(name) {
    const self = this;
    const key = name.toLowerCase();
    if (Object.hasOwn(self._headers, key)) {
      return makeOptionalOf(self._headers[key]);
    } else {
      return makeEmpty();
    }
  }

  /**
   * Get the body.
   *
   * @return {string} The body text.
   */
  getBody() {
    const self = this;
    return self._body;
  }
}

/**
 * Number of response characters included in HTTP error messages.
 *
 * @private
 */
const ERROR_PREVIEW_LENGTH = 200;

/**
 * Default transport strategy which uses the global fetch function.
 */
class FetchTransportStrategy {
  /**
   * Send a request using fetch.
   *
   * @param {string} url The full URL to request.
   * @param {string} message The request body (ignored for GET).
   * @param {string} method The HTTP method like POST.
   * @param {Object<string, string>=} headers Optional HTTP headers.
   * @param {AbortSignal=} signal Optional signal which aborts the request when triggered.
   * @return {Promise<string>} Resolves to the response body text. Rejects with an Error having a
   *     status property if the response is not ok.
   */
  async send(url, message, method, headers, signal) {
    const self = this;
    const response = await self.sendWithResponse(url, message, method, headers, signal);
    return response.getBody();
  }

  /**
   * Send a request using fetch, keeping the response status and headers.
   *
   * @example
   * const response = await strategy.sendWithResponse(url, "{}", "POST", {});
   * response.getHeader("Content-Type");
   *
   * @param {string} url The full URL to request.
   * @param {string} message The request body (ignored for GET).
   * @param {string} method The HTTP method like POST.
   * @param {Object<string, string>=} headers Optional HTTP headers.
   * @param {AbortSignal=} signal Optional signal which aborts the request when triggered.
   * @return {Promise<TransportResponse>} Resolves to the response. Rejects with an Error having a
   *     status property if the response is not ok.
   */
  async sendWithResponse(url, message, method, headers, signal) {
    const self = this;
    const init = {method: method, headers: headers || {}};
    if (method !== "GET") {
      init.body = message;
    }
    if (signal) {
      init.signal = signal;
    }

    const response = await fetch(url, init);
    const text = await response.text();

    if (!response.ok) {
      self._raiseLlmApiError(response.status, text);
    }

    return new TransportResponse(
      response.status,
      Object.fromEntries(response.headers.entries()),
      text,
    );
  }

  /**
   * Throw an error describing a failed HTTP response.
   *
   * @private
   * @param {number} status The HTTP status code of the response.
   * @param {string} text The response body, of which a preview is included in the message and
   *     which is kept whole on the error.
   * @throws {Error} Always, with a status property set to the HTTP status code and a body
   *     property holding the whole response text.
   */
  _raiseLlmApiError(status, text) {
    const preview = text.substring(0, ERROR_PREVIEW_LENGTH);
    const error = new Error(`LLM API error (${status}): ${preview}`);
    error.status = status;
    error.body = text;
    throw error;
  }
}

export {FetchTransportStrategy, TransportResponse};
