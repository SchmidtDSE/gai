/**
 * Pure helpers for the JSON-RPC messages of the Model Context Protocol over HTTP.
 *
 * @license BSD, see LICENSE.md.
 */

import {
  getArrayOrDefault,
  getStringOrDefault,
  isObject,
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

export {
  EMPTY_RESULT_TEXT,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  getResultText,
  getSseEventData,
  makeJsonRpcNotification,
  makeJsonRpcRequest,
  parseJsonRpcResponse,
};
