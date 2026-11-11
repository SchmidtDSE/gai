/**
 * Transport strategies used to send requests to an OpenAI API compatible endpoint.
 *
 * @license BSD, see LICENSE.md.
 */

/**
 * Strategy for sending a request, allowing the network to be replaced in tests.
 *
 * The first three arguments are strings. The optional fourth carries HTTP headers such as
 * Authorization and Content-Type.
 *
 * @typedef {Object} TransportStrategy
 * @property {function(string, string, string, Object<string, string>=): Promise<string>} send
 *     Sends message to url with the given HTTP method and optional headers, resolving to the raw
 *     response body.
 */

/** Number of response characters included in HTTP error messages. */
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
   * @return {Promise<string>} Resolves to the response body text. Rejects with an Error having a
   *     status property if the response is not ok.
   */
  async send(url, message, method, headers) {
    const self = this;
    const init = {method: method, headers: headers || {}};
    if (method !== "GET") {
      init.body = message;
    }

    const response = await fetch(url, init);
    const text = await response.text();

    if (!response.ok) {
      self._raiseLlmApiError(response.status, text);
    }

    return text;
  }

  /**
   * Throw an error describing a failed HTTP response.
   *
   * @private
   * @param {number} status The HTTP status code of the response.
   * @param {string} text The response body, of which a preview is included in the message.
   * @throws {Error} Always, with a status property set to the HTTP status code.
   */
  _raiseLlmApiError(status, text) {
    const preview = text.substring(0, ERROR_PREVIEW_LENGTH);
    const error = new Error(`LLM API error (${status}): ${preview}`);
    error.status = status;
    throw error;
  }
}

export {FetchTransportStrategy};
