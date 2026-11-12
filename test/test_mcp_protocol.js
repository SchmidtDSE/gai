/**
 * Tests for the MCP protocol helpers.
 *
 * @license BSD, see LICENSE.md.
 */

import {TransportResponse} from "gai";
import {
  EMPTY_RESULT_TEXT,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  getResultText,
  getSseEventData,
  makeJsonRpcNotification,
  makeJsonRpcRequest,
  parseJsonRpcResponse,
} from "mcp_protocol";

/**
 * Make a response with a content type and body.
 *
 * @param {string|null} contentType The content type or null for none.
 * @param {string} body The body.
 * @return {TransportResponse} The response.
 */
function makeResponse(contentType, body) {
  const headers = contentType === null ? {} : {"Content-Type": contentType};
  return new TransportResponse(200, headers, body);
}

/**
 * Get the error a function throws.
 *
 * @param {function(): *} f The function.
 * @return {Error|null} The error or null if it did not throw.
 */
function getThrown(f) {
  try {
    f();
    return null;
  } catch (e) {
    return e;
  }
}

/** A JSON-RPC response to request 1 as text. */
const ANSWER = JSON.stringify({jsonrpc: "2.0", id: 1, result: {ok: true}});

/**
 * Register the MCP protocol tests with QUnit.
 */
function buildMcpProtocolTests() {
  QUnit.module("McpProtocol", function () {
    QUnit.test("constants name the targeted revision", function (assert) {
      assert.strictEqual(PROTOCOL_VERSION, "2025-11-25");
      assert.deepEqual(
        [...SUPPORTED_PROTOCOL_VERSIONS],
        ["2025-11-25", "2025-06-18", "2025-03-26"],
      );
      assert.ok(Object.isFrozen(SUPPORTED_PROTOCOL_VERSIONS));
    });

    QUnit.test("request and notification shapes", function (assert) {
      assert.deepEqual(JSON.parse(makeJsonRpcRequest(4, "tools/call", {name: "a"})), {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {name: "a"},
      });
      assert.strictEqual(
        makeJsonRpcRequest(1, "tools/list"),
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}",
      );
      assert.strictEqual(
        makeJsonRpcNotification("notifications/initialized"),
        "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}",
      );
      assert.deepEqual(
        JSON.parse(makeJsonRpcNotification("notifications/cancelled", {requestId: 2})),
        {jsonrpc: "2.0", method: "notifications/cancelled", params: {requestId: 2}},
      );
    });

    QUnit.test("parses a json response, ignoring content type case and parameters", function (
      assert,
    ) {
      const response = makeResponse("Application/JSON; charset=utf-8", ANSWER);
      const message = parseJsonRpcResponse(response, 1);
      assert.deepEqual(message.result, {ok: true});
    });

    QUnit.test("a json error response is returned for the caller to raise", function (assert) {
      const body = JSON.stringify({jsonrpc: "2.0", id: 1, error: {code: -1, message: "no"}});
      const message = parseJsonRpcResponse(makeResponse("application/json", body), 1);
      assert.deepEqual(message.error, {code: -1, message: "no"});
    });

    QUnit.test("json problems give clear errors", function (assert) {
      const parseJson = (body, id) => {
        return getThrown(() => parseJsonRpcResponse(makeResponse("application/json", body), id));
      };
      const malformed = parseJson("{", 1);
      assert.ok(malformed.message.startsWith("MCP response was not valid JSON: "));
      const wrongId = parseJson(ANSWER, 2);
      assert.strictEqual(wrongId.message, "MCP response held no response to request 2.");
      const empty = parseJson("[]", 1);
      assert.strictEqual(empty.message, "MCP response held no response to request 1.");
      const noType = getThrown(() => parseJsonRpcResponse(makeResponse(null, ANSWER), 1));
      assert.ok(noType.message.startsWith("MCP response had an unsupported content type"));
      const html = getThrown(() => parseJsonRpcResponse(makeResponse("text/html", "<p>"), 1));
      assert.ok(html.message.includes("text/html"));
    });

    QUnit.test("parses an event stream with priming event, comments and notifications", function (
      assert,
    ) {
      const progress = JSON.stringify({jsonrpc: "2.0", method: "notifications/progress"});
      const body = [
        "id: 1\ndata:\n",
        ": comment\n",
        "event: message\ndata: " + progress + "\n",
        "id: 2\nevent: message\ndata: " + ANSWER + "\n",
      ].join("\n");
      const message = parseJsonRpcResponse(makeResponse("text/event-stream", body), 1);
      assert.deepEqual(message.result, {ok: true});
    });

    QUnit.test("event streams may use CRLF and split data over lines", function (assert) {
      const half = ANSWER.indexOf("\"result\"");
      const body = "data: " + ANSWER.substring(0, half) + "\r\ndata:" +
        ANSWER.substring(half) + "\r\n\r\n";
      const message = parseJsonRpcResponse(makeResponse("text/event-stream", body), 1);
      assert.deepEqual(message.result, {ok: true});
    });

    QUnit.test("event stream problems give clear errors", function (assert) {
      const none = getThrown(() => parseJsonRpcResponse(makeResponse("text/event-stream", ""), 1));
      assert.strictEqual(none.message, "MCP response held no response to request 1.");
      const other = JSON.stringify({jsonrpc: "2.0", id: 9, result: {}});
      const wrongId = getThrown(() => parseJsonRpcResponse(
        makeResponse("text/event-stream", "data: " + other + "\n\n"),
        1,
      ));
      assert.strictEqual(wrongId.message, "MCP response held no response to request 1.");
      const malformed = getThrown(() => parseJsonRpcResponse(
        makeResponse("text/event-stream", "data: {oops\n\n"),
        1,
      ));
      assert.ok(malformed.message.startsWith("MCP event was not valid JSON: "));
    });

    QUnit.test("the last response in an event stream wins", function (assert) {
      const first = JSON.stringify({jsonrpc: "2.0", id: 1, result: {n: 1}});
      const second = JSON.stringify({jsonrpc: "2.0", id: 1, result: {n: 2}});
      const response = makeResponse("text/event-stream", `data: ${first}\n\ndata: ${second}\n\n`);
      assert.deepEqual(parseJsonRpcResponse(response, 1).result, {n: 2});
    });

    QUnit.test("getSseEventData drops empty events and ends without a blank line", function (
      assert,
    ) {
      assert.deepEqual(getSseEventData("data: a\n\ndata:\n\n: x\n\ndata: b"), ["a", "b"]);
      assert.deepEqual(getSseEventData("data: a\rdata: b\r\r"), ["a\nb"]);
      assert.deepEqual(getSseEventData(""), []);
    });

    QUnit.test("getResultText joins text and skips other content", function (assert) {
      assert.strictEqual(getResultText({content: [{type: "text", text: "a"}]}), "a");
      assert.strictEqual(
        getResultText({content: [
          {type: "text", text: "a"},
          {type: "image", data: "x"},
          {type: "resource_link", uri: "u"},
          {type: "text", text: "b"},
          {type: "text", text: 5},
          null,
        ]}),
        "a\nb",
      );
    });

    QUnit.test("getResultText falls back to structured content then a fixed text", function (
      assert,
    ) {
      assert.strictEqual(
        getResultText({content: [{type: "image"}], structuredContent: {a: 1}}),
        "{\"a\":1}",
      );
      assert.strictEqual(getResultText({content: "no"}), EMPTY_RESULT_TEXT);
      assert.strictEqual(getResultText({}), EMPTY_RESULT_TEXT);
      assert.strictEqual(getResultText(null), EMPTY_RESULT_TEXT);
      assert.strictEqual(getResultText(undefined), EMPTY_RESULT_TEXT);
      assert.strictEqual(EMPTY_RESULT_TEXT, "The tool returned no content.");
    });
  });
}

export {buildMcpProtocolTests};
