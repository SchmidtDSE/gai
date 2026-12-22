/**
 * Tests for the MCP client and the tools built from it.
 *
 * @license BSD, see LICENSE.md.
 */

import {
  AgentBuilder,
  McpClientBuilder,
  McpError,
  McpToolDefinition,
  ToolBuilder,
  ToolObjectParamsBuilder,
  TransportResponse,
} from "gai";
import {
  CLIENT_PROTOCOL_VERSIONS,
  EMPTY_RESULT_TEXT,
  JsonRpcResponseParser,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  ServerSentEventDataReader,
  ToolEnumerator,
  getResultText,
  makeJsonRpcNotification,
  makeJsonRpcRequest,
} from "mcp";
import {
  getRejection,
  makeAsk,
  makeFakeTimer,
  makeHttpError,
  makeInitializeReply,
  makeJsonResponse,
  makeMcpMock,
  makeMockModel,
  makeRpcErrorResponse,
  makeSseResponse,
  makeToolResult,
  tick,
} from "test_helpers";

/** Endpoint used by the tests. */
const ENDPOINT = "https://example.com/mcp";

/** Description of the sql argument in the spec example. */
const SQL_DESCRIPTION = "SQL to run.";

/** Description of the limit argument in the spec example. */
const LIMIT_DESCRIPTION = "Most rows to return.";

/** Description of the query tool in the spec example. */
const QUERY_DESCRIPTION = "Run a SQL query.";

/** Limit used by the spec example when none is given. */
const DEFAULT_LIMIT = 100;

/**
 * Check that SQL is allowed, as assumed by the spec example.
 *
 * @param {string} sql The SQL.
 */
function checkIsSql(sql) {
  if (!/^select/i.test(sql)) {
    throw new Error("Only SELECT is allowed");
  }
}

/**
 * Build the client and queryTool of the spec example with a mocked transport.
 *
 * Everything but the import and the setTransportStrategy line is the example from the spec.
 *
 * @param {Object} mock The mock transport.
 * @return {Promise<{client: McpClient, queryTool: Tool}>} The client and the built tool.
 */
async function buildSpecExample(mock) {
  const clientBuilder = new McpClientBuilder();
  clientBuilder.setEndpoint("https://duckdb-mcp.nrp-nautilus.io/mcp");
  clientBuilder.setHeaders({Authorization: "Bearer YOUR_TOKEN"});
  clientBuilder.setTransportStrategy(mock);

  const client = clientBuilder.build();

  await client.connect();

  const paramsBuilder = new ToolObjectParamsBuilder();
  paramsBuilder.addProperty(true, "sql", "string", SQL_DESCRIPTION);
  paramsBuilder.addProperty(false, "limit", "number", LIMIT_DESCRIPTION);
  const params = paramsBuilder.build();

  const queryBuilder = new ToolBuilder();
  queryBuilder.setName("run_query");
  queryBuilder.setDescription(QUERY_DESCRIPTION);
  queryBuilder.setParams(params);

  queryBuilder.setExecute(async (args) => {
    const sql = (args.sql || "").trim().replace(/;+\s*$/, "");
    checkIsSql(sql); // Assumed implemented elsehwere

    const hasLimit = Number.isInteger(args.limit) && args.limit > 0;
    const limit = hasLimit ? args.limit : DEFAULT_LIMIT;
    const wrapped = `SELECT * FROM (${sql}) _q LIMIT ${limit}`;

    const text = await client.callTool("query", {sql_query: wrapped});
    return JSON.stringify({success: true, limit, result: text});
  });

  queryBuilder.setOnError((err) =>
    JSON.stringify({
      success: false,
      error: `SQL execution failed: ${err.message}`,
    }),
  );

  const queryTool = queryBuilder.build();
  return {client, queryTool};
}

/**
 * Make a mock with the handshake handlers and any extra handlers.
 *
 * @param {Object<string, function(Object): *>=} extra Handlers added to the handshake.
 * @param {string=} sessionId Session id given on initialize.
 * @return {Object} The mock transport.
 */
function makeServerMock(extra, sessionId) {
  const id = sessionId === undefined ? "session-1" : sessionId;
  return makeMcpMock({initialize: makeInitializeReply(id), ...(extra || {})});
}

/**
 * Build a client over a mock transport.
 *
 * @param {Object} mock The mock transport.
 * @param {function(McpClientBuilder): void=} configure Optional builder configuration.
 * @return {McpClient} The client, not connected.
 */
function makeClient(mock, configure) {
  const builder = new McpClientBuilder();
  builder.setEndpoint(ENDPOINT);
  builder.setTransportStrategy(mock);
  if (configure) {
    configure(builder);
  }
  return builder.build();
}

/**
 * Build a connected client over a mock transport.
 *
 * @param {Object} mock The mock transport.
 * @param {function(McpClientBuilder): void=} configure Optional builder configuration.
 * @return {Promise<McpClient>} The connected client.
 */
async function makeConnectedClient(mock, configure) {
  const client = makeClient(mock, configure);
  await client.connect();
  return client;
}

/**
 * Make the tools/list handler for a server with the given tools.
 *
 * @param {Array<Object>} tools Tool entries as the server lists them.
 * @return {function(Object): Object} Handler for makeMcpMock.
 */
function makeListHandler(tools) {
  return () => ({tools: tools});
}

/**
 * Get the keys of the calls a mock has recorded.
 *
 * @param {Object} mock The mock transport.
 * @return {Array<string>} JSON-RPC methods and DELETE in order.
 */
function getKeys(mock) {
  return mock.calls.map((x) => x.key);
}

/**
 * Register the builder tests with QUnit.
 */
function buildBuilderTests() {
  QUnit.module("McpClientBuilder", function () {
    QUnit.test("endpoint is required and must be an http url", function (assert) {
      const builder = new McpClientBuilder();
      assert.throws(() => builder.build(), /Endpoint must be set\./);
      assert.strictEqual(builder.getEndpoint().getIsPresent(), false);
      ["", "  ", "example", "ftp://example.com", 5, null].forEach((x) => {
        assert.throws(() => builder.setEndpoint(x), /Endpoint must be an http or https URL\./);
      });
      builder.setEndpoint("http://localhost:8000/mcp");
      assert.strictEqual(builder.build().getEndpoint(), "http://localhost:8000/mcp");
    });

    QUnit.test("headers are validated, copied, frozen and replaced", function (assert) {
      const builder = new McpClientBuilder();
      assert.deepEqual(builder.getHeaders(), {});
      assert.throws(() => builder.setHeaders(null), /Headers must be an object/);
      assert.throws(() => builder.setHeaders([]), /Headers must be an object/);
      assert.throws(() => builder.setHeaders({a: 1}), /Value of a was not a string/);

      const headers = {Authorization: "Bearer a"};
      builder.setHeaders(headers);
      headers.Authorization = "changed";
      assert.deepEqual(builder.getHeaders(), {Authorization: "Bearer a"});
      assert.ok(Object.isFrozen(builder.getHeaders()));

      builder.setHeaders({Other: "b"});
      assert.deepEqual(builder.getHeaders(), {Other: "b"});
    });

    QUnit.test("request timeout defaults to 300 and can be set and cleared", function (assert) {
      const builder = new McpClientBuilder();
      assert.strictEqual(builder.getRequestTimeout().getValue(), 300);
      [0, -1, 1.5, "5", null].forEach((x) => {
        assert.throws(
          () => builder.setRequestTimeout(x),
          /Request timeout must be a positive integer\./,
        );
      });
      builder.setRequestTimeout(7);
      assert.strictEqual(builder.getRequestTimeout().getValue(), 7);
      builder.clearRequestTimeout();
      assert.strictEqual(builder.getRequestTimeout().getIsPresent(), false);
    });

    QUnit.test("transport strategy needs sendWithResponse", function (assert) {
      const builder = new McpClientBuilder();
      assert.throws(
        () => builder.setTransportStrategy({send: () => {}}),
        /Transport strategy must be an object with a sendWithResponse function\./,
      );
      assert.throws(() => builder.setTransportStrategy(null));
      const mock = makeMcpMock({});
      builder.setTransportStrategy(mock);
      assert.strictEqual(builder.getTransportStrategy(), mock);
    });

    QUnit.test("built client has getters and ignores later builder changes", function (assert) {
      const mock = makeMcpMock({});
      const builder = new McpClientBuilder();
      builder.setEndpoint(ENDPOINT);
      builder.setHeaders({A: "1"});
      builder.setTransportStrategy(mock);
      builder.setRequestTimeout(9);
      const client = builder.build();

      builder.setEndpoint("https://other.example.com");
      builder.setHeaders({B: "2"});
      builder.setRequestTimeout(1);

      ["connect", "disconnect", "listTools", "callTool", "buildTool", "buildTools",
        "getIsConnected", "getProtocolVersion", "getEndpoint"].forEach((name) => {
        assert.strictEqual(typeof client[name], "function", name);
      });
      assert.strictEqual(client.getEndpoint(), ENDPOINT);
      assert.deepEqual(client.getHeaders(), {A: "1"});
      assert.strictEqual(client.getTransportStrategy(), mock);
      assert.strictEqual(client.getRequestTimeout().getValue(), 9);
      assert.strictEqual(client.getIsConnected(), false);
      assert.strictEqual(client.getSessionId().getIsPresent(), false);
      assert.strictEqual(client.getProtocolVersion().getIsPresent(), false);
    });
  });
}

/**
 * Register the protocol version and dispatch tests with QUnit.
 */
function buildProtocolVersionTests() {
  QUnit.module("McpClientBuilder protocol version", function () {
    QUnit.test("default is 2025-11-25 and the list is frozen", function (assert) {
      const builder = new McpClientBuilder();
      assert.strictEqual(builder.getProtocolVersion(), "2025-11-25");
      assert.strictEqual(builder.getProtocolVersion(), PROTOCOL_VERSION);
      assert.true(Object.isFrozen(CLIENT_PROTOCOL_VERSIONS));
      assert.true(CLIENT_PROTOCOL_VERSIONS.includes(PROTOCOL_VERSION));
    });

    QUnit.test("explicit 2025-11-25 builds a working client", async function (assert) {
      const mock = makeServerMock({"tools/call": () => makeToolResult("ok")});
      const client = makeClient(mock, (b) => b.setProtocolVersion("2025-11-25"));
      assert.strictEqual(client.getProtocolVersion().getIsPresent(), false);
      await client.connect();
      assert.strictEqual(client.getProtocolVersion().getValue(), "2025-11-25");
      assert.strictEqual(await client.callTool("query", {}), "ok");
      assert.deepEqual(getKeys(mock), ["initialize", "notifications/initialized", "tools/call"]);
    });

    QUnit.test("2026-07-28 builds the stateless client", async function (assert) {
      const builder = new McpClientBuilder();
      builder.setProtocolVersion("2026-07-28");
      assert.strictEqual(builder.getProtocolVersion(), "2026-07-28");
      const mock = makeServerMock({"tools/call": () => makeToolResult("ok")});
      const client = makeClient(mock, (b) => b.setProtocolVersion("2026-07-28"));
      assert.strictEqual(client.getSessionId, undefined);
      assert.strictEqual(client.getProtocolVersion().getValue(), "2026-07-28");
      await client.connect();
      assert.strictEqual(await client.callTool("query", {}), "ok");
      assert.deepEqual(getKeys(mock), ["tools/call"]);
    });

    QUnit.test("invalid versions throw", function (assert) {
      const builder = new McpClientBuilder();
      ["2024-11-05", "", "nonsense", null, 20251125, undefined].forEach((x) => {
        assert.throws(() => builder.setProtocolVersion(x), /Protocol version/);
      });
      assert.strictEqual(builder.getProtocolVersion(), "2025-11-25");
    });

    QUnit.test("built clients are not affected by later builder changes", function (assert) {
      const builder = new McpClientBuilder();
      builder.setEndpoint(ENDPOINT);
      builder.setTransportStrategy(makeMcpMock({}));
      const first = builder.build();
      builder.setProtocolVersion("2025-11-25");
      const second = builder.build();
      assert.notStrictEqual(first, second);
      assert.strictEqual(typeof second.getSessionId, "function");
      assert.strictEqual(first.getEndpoint(), second.getEndpoint());
    });

    QUnit.test("build still needs an endpoint", function (assert) {
      const builder = new McpClientBuilder();
      builder.setProtocolVersion("2025-11-25");
      assert.throws(() => builder.build(), /Endpoint must be set/);
    });

    QUnit.test("builder session and version headers are dropped", async function (assert) {
      const mock = makeServerMock({"tools/list": () => ({tools: []})});
      const client = await makeConnectedClient(mock, (b) => {
        b.setHeaders({
          "Mcp-Session-Id": "forged",
          "MCP-Protocol-Version": "1999-01-01",
          "X-A": "1",
        });
      });
      await client.listTools();
      assert.strictEqual(mock.calls[0].headers["Mcp-Session-Id"], undefined);
      assert.strictEqual(mock.calls[0].headers["MCP-Protocol-Version"], undefined);
      mock.calls.forEach((x) => {
        assert.strictEqual(x.headers["X-A"], "1");
        assert.notStrictEqual(x.headers["Mcp-Session-Id"], "forged");
        assert.notStrictEqual(x.headers["MCP-Protocol-Version"], "1999-01-01");
      });
      assert.strictEqual(mock.calls[2].headers["Mcp-Session-Id"], "session-1");
      assert.strictEqual(mock.calls[2].headers["MCP-Protocol-Version"], "2025-11-25");
    });
  });
}

/**
 * Register the spec example tests with QUnit.
 */
function buildSpecExampleTests() {
  QUnit.module("McpSpecExample", function () {
    QUnit.test("spec example runs with a mocked transport", async function (assert) {
      const mock = makeServerMock({
        "tools/call": () => makeToolResult("1 row"),
      });
      const {client, queryTool} = await buildSpecExample(mock);

      assert.deepEqual(getKeys(mock), ["initialize", "notifications/initialized"]);
      assert.strictEqual(client.getIsConnected(), true);

      const result = await queryTool.run({sql: "SELECT 1;", limit: 5});
      assert.false(result.getIsError());
      assert.deepEqual(JSON.parse(result.getText()), {success: true, limit: 5, result: "1 row"});
      assert.strictEqual(result.getText(), "{\"success\":true,\"limit\":5,\"result\":\"1 row\"}");

      const calls = mock.calls.filter((x) => x.key === "tools/call");
      assert.strictEqual(calls.length, 1);
      assert.deepEqual(calls[0].request.params, {
        name: "query",
        arguments: {sql_query: "SELECT * FROM (SELECT 1) _q LIMIT 5"},
      });
      mock.calls.forEach((x) => {
        assert.strictEqual(x.headers.Authorization, "Bearer YOUR_TOKEN");
      });
      assert.strictEqual(mock.calls[0].url, "https://duckdb-mcp.nrp-nautilus.io/mcp");
      assert.expect(8 + mock.calls.length);
    });

    QUnit.test("spec example uses the default limit", async function (assert) {
      const mock = makeServerMock({"tools/call": () => makeToolResult("rows")});
      const {queryTool} = await buildSpecExample(mock);
      const result = await queryTool.run({sql: "SELECT 1"});
      assert.strictEqual(JSON.parse(result.getText()).limit, DEFAULT_LIMIT);
      const call = mock.calls.filter((x) => x.key === "tools/call")[0];
      assert.strictEqual(
        call.request.params.arguments.sql_query,
        "SELECT * FROM (SELECT 1) _q LIMIT 100",
      );
    });

    QUnit.test("spec example reports server failures through onError", async function (assert) {
      const mock = makeServerMock({"tools/call": () => makeToolResult("table missing", true)});
      const {queryTool} = await buildSpecExample(mock);

      const failed = await queryTool.run({sql: "SELECT 1"});
      assert.true(failed.getIsError());
      assert.deepEqual(JSON.parse(failed.getText()), {
        success: false,
        error: "SQL execution failed: table missing",
      });

      const rpc = makeServerMock({
        "tools/call": (call) => makeRpcErrorResponse(call.request.id, -32602, "bad params"),
      });
      const second = await buildSpecExample(rpc);
      const rpcFailed = await second.queryTool.run({sql: "SELECT 1"});
      assert.deepEqual(JSON.parse(rpcFailed.getText()), {
        success: false,
        error: "SQL execution failed: bad params",
      });

      const notSql = await queryTool.run({sql: "DROP TABLE x"});
      assert.deepEqual(JSON.parse(notSql.getText()), {
        success: false,
        error: "SQL execution failed: Only SELECT is allowed",
      });
    });

    QUnit.test("spec example tool runs inside an agent", async function (assert) {
      const mock = makeServerMock({"tools/call": () => makeToolResult("42")});
      const {queryTool} = await buildSpecExample(mock);

      const model = makeMockModel([
        makeAsk([["run_query", {sql: "SELECT 42", limit: 3}]]),
        {content: "The answer is 42."},
      ]);
      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(queryTool);
      const turn = agentBuilder.build().send("What is the answer?");
      const log = await turn.getCompleteLog();

      assert.deepEqual(log.map((x) => x.getType()), ["toolCall", "chat"]);
      const entry = JSON.parse(log[0].getPayload());
      assert.strictEqual(entry.name, "run_query");
      assert.strictEqual(entry.error, false);
      assert.deepEqual(JSON.parse(entry.result), {success: true, limit: 3, result: "42"});
      assert.strictEqual(log[1].getPayload(), "The answer is 42.");

      const call = mock.calls.filter((x) => x.key === "tools/call")[0];
      assert.strictEqual(
        call.request.params.arguments.sql_query,
        "SELECT * FROM (SELECT 42) _q LIMIT 3",
      );
    });
  });
}

/**
 * Register the connect tests with QUnit.
 */
function buildConnectTests() {
  QUnit.module("McpClient connect", function () {
    QUnit.test("handshake captures the session and sends it afterwards", async function (assert) {
      const mock = makeServerMock({"tools/list": makeListHandler([])});
      const client = makeClient(mock);
      await client.connect();

      assert.true(client.getIsConnected());
      assert.strictEqual(client.getSessionId().getValue(), "session-1");
      assert.strictEqual(client.getProtocolVersion().getValue(), "2025-11-25");
      assert.deepEqual(getKeys(mock), ["initialize", "notifications/initialized"]);

      const init = mock.calls[0];
      assert.strictEqual(init.method, "POST");
      assert.strictEqual(init.url, ENDPOINT);
      assert.deepEqual(init.request.params, {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: {name: "gai", version: "1.0.0"},
      });
      assert.strictEqual(init.headers["Content-Type"], "application/json");
      assert.strictEqual(init.headers.Accept, "application/json, text/event-stream");
      assert.strictEqual(init.headers["Mcp-Session-Id"], undefined);
      assert.strictEqual(init.headers["MCP-Protocol-Version"], undefined);

      const initialized = mock.calls[1];
      assert.strictEqual(initialized.request.id, undefined);
      assert.strictEqual(initialized.headers["Mcp-Session-Id"], "session-1");
      assert.strictEqual(initialized.headers["MCP-Protocol-Version"], "2025-11-25");

      await client.listTools();
      const list = mock.calls[2];
      assert.strictEqual(list.headers["Mcp-Session-Id"], "session-1");
      assert.strictEqual(list.headers["MCP-Protocol-Version"], "2025-11-25");
    });

    QUnit.test("builder headers go on every request and protocol headers win", async function (
      assert,
    ) {
      const mock = makeServerMock({});
      await makeConnectedClient(mock, (b) => b.setHeaders({
        "Authorization": "Bearer t",
        "accept": "text/plain",
        "content-type": "text/plain",
        "mcp-session-id": "forged",
      }));
      mock.calls.forEach((x) => {
        assert.strictEqual(x.headers.Authorization, "Bearer t");
        assert.strictEqual(x.headers.Accept, "application/json, text/event-stream");
        assert.strictEqual(x.headers["Content-Type"], "application/json");
        assert.strictEqual(x.headers.accept, undefined);
        assert.strictEqual(x.headers["content-type"], undefined);
        assert.strictEqual(x.headers["mcp-session-id"], undefined);
      });
      assert.strictEqual(mock.calls[1].headers["Mcp-Session-Id"], "session-1");
    });

    QUnit.test("an empty session id header counts as no session", async function (assert) {
      const mock = makeMcpMock({"initialize": makeInitializeReply("")});
      const client = await makeConnectedClient(mock);
      assert.strictEqual(client.getSessionId().getIsPresent(), false);
      assert.strictEqual(mock.calls[1].headers["Mcp-Session-Id"], undefined);
    });

    QUnit.test("a stateless server without a session id works", async function (assert) {
      const mock = makeMcpMock({
        "initialize": makeInitializeReply(undefined),
        "tools/call": () => makeToolResult("ok"),
      });
      const client = await makeConnectedClient(mock);
      assert.true(client.getIsConnected());
      assert.strictEqual(client.getSessionId().getIsPresent(), false);
      assert.strictEqual(await client.callTool("t", {}), "ok");
      const call = mock.calls[mock.calls.length - 1];
      assert.strictEqual(call.headers["Mcp-Session-Id"], undefined);
      assert.strictEqual(call.headers["MCP-Protocol-Version"], "2025-11-25");
    });

    QUnit.test("parallel connect calls share one handshake", async function (assert) {
      const mock = makeServerMock({});
      const client = makeClient(mock);
      await Promise.all([client.connect(), client.connect(), client.connect()]);
      assert.deepEqual(getKeys(mock), ["initialize", "notifications/initialized"]);
      assert.true(client.getIsConnected());
    });

    QUnit.test("connect when connected does nothing", async function (assert) {
      const mock = makeServerMock({});
      const client = await makeConnectedClient(mock);
      await client.connect();
      assert.strictEqual(mock.calls.length, 2);
    });

    QUnit.test("an older supported protocol version is accepted", async function (assert) {
      const mock = makeMcpMock({"initialize": makeInitializeReply("s", "2025-03-26")});
      const client = await makeConnectedClient(mock);
      assert.strictEqual(client.getProtocolVersion().getValue(), "2025-03-26");
      assert.strictEqual(mock.calls[1].headers["MCP-Protocol-Version"], "2025-03-26");
    });

    QUnit.test("an unsupported protocol version fails and stays disconnected", async function (
      assert,
    ) {
      const mock = makeMcpMock({"initialize": makeInitializeReply("s", "2024-11-05")});
      const client = makeClient(mock);
      const error = await getRejection(client.connect());
      assert.ok(error instanceof McpError);
      assert.ok(error.message.includes("2024-11-05"));
      assert.ok(error.message.includes("2025-11-25"));
      assert.false(client.getIsConnected());
      assert.strictEqual(client.getSessionId().getIsPresent(), false);
      assert.strictEqual(client.getProtocolVersion().getIsPresent(), false);
      assert.deepEqual(getKeys(mock), ["initialize"]);
    });

    QUnit.test("a failed connect can be retried", async function (assert) {
      let failures = 1;
      const mock = makeMcpMock({
        initialize: (call) => {
          if (failures > 0) {
            failures -= 1;
            throw makeHttpError(503);
          }
          return makeInitializeReply("s")(call);
        },
      });
      const client = makeClient(mock);
      const error = await getRejection(client.connect());
      assert.strictEqual(error.status, 503);
      assert.false(client.getIsConnected());
      await client.connect();
      assert.true(client.getIsConnected());
    });

    QUnit.test("a failed initialized notification leaves the client disconnected", async function (
      assert,
    ) {
      const mock = makeServerMock({
        "notifications/initialized": () => {
          throw makeHttpError(500);
        },
      });
      const client = makeClient(mock);
      const error = await getRejection(client.connect());
      assert.strictEqual(error.status, 500);
      assert.false(client.getIsConnected());
      assert.strictEqual(client.getSessionId().getIsPresent(), false);
    });

    QUnit.test("an initialize result without a version is rejected", async function (assert) {
      const mock = makeMcpMock({initialize: () => "plain"});
      const client = makeClient(mock);
      assert.strictEqual(
        (await getRejection(client.connect())).message,
        "Server protocol version undefined is not supported. " +
          "Supported: 2025-11-25, 2025-06-18, 2025-03-26.",
      );
    });
  });
}

/**
 * Register the callTool tests with QUnit.
 */
function buildCallToolTests() {
  QUnit.module("McpClient callTool", function () {
    QUnit.test("sends name and arguments and reads a json body", async function (assert) {
      const mock = makeServerMock({"tools/call": () => makeToolResult("hello")});
      const client = await makeConnectedClient(mock);
      assert.strictEqual(await client.callTool("greet", {who: "you"}), "hello");
      const call = mock.calls[mock.calls.length - 1];
      assert.deepEqual(call.request.params, {name: "greet", arguments: {who: "you"}});
      assert.strictEqual(call.request.jsonrpc, "2.0");
    });

    QUnit.test("reads an event stream body", async function (assert) {
      const mock = makeServerMock({
        "tools/call": (call) => makeSseResponse(call.request.id, makeToolResult("streamed")),
      });
      const client = await makeConnectedClient(mock);
      assert.strictEqual(await client.callTool("t", {}), "streamed");
    });

    QUnit.test("joins text items, skipping other content", async function (assert) {
      const mock = makeServerMock({
        "tools/call": () => ({content: [
          {type: "text", text: "a"},
          {type: "image", data: "xx", mimeType: "image/png"},
          {type: "text", text: "b"},
        ]}),
      });
      const client = await makeConnectedClient(mock);
      assert.strictEqual(await client.callTool("t", {}), "a\nb");
    });

    QUnit.test("falls back to structured content and then to a fixed text", async function (
      assert,
    ) {
      let result = {content: [], structuredContent: {rows: 2}};
      const mock = makeServerMock({"tools/call": () => result});
      const client = await makeConnectedClient(mock);
      assert.strictEqual(await client.callTool("t", {}), "{\"rows\":2}");
      result = {content: []};
      assert.strictEqual(await client.callTool("t", {}), "The tool returned no content.");
      result = {};
      assert.strictEqual(await client.callTool("t", {}), "The tool returned no content.");
    });

    QUnit.test("isError rejects with an McpError holding the text", async function (assert) {
      const mock = makeServerMock({"tools/call": () => makeToolResult("no such table", true)});
      const client = await makeConnectedClient(mock);
      const error = await getRejection(client.callTool("t", {}));
      assert.ok(error instanceof McpError);
      assert.strictEqual(error.name, "McpError");
      assert.strictEqual(error.message, "no such table");
      assert.strictEqual(error.getCode().getIsPresent(), false);
      assert.strictEqual(error.getData(), null);
    });

    QUnit.test("a json-rpc error rejects with code and data", async function (assert) {
      const mock = makeServerMock({
        "tools/call": (call) => makeRpcErrorResponse(call.request.id, -32602, "bad", {x: 1}),
      });
      const client = await makeConnectedClient(mock);
      const error = await getRejection(client.callTool("t", {}));
      assert.ok(error instanceof McpError);
      assert.strictEqual(error.message, "bad");
      assert.strictEqual(error.getCode().getValue(), -32602);
      assert.deepEqual(error.getData(), {x: 1});
      assert.ok(Object.isFrozen(error.getData()));
      assert.ok(Object.isFrozen(error));
    });

    QUnit.test("validates its arguments and needs a connection", async function (assert) {
      const mock = makeServerMock({});
      const client = makeClient(mock);
      const notConnected = await getRejection(client.callTool("t", {}));
      assert.strictEqual(notConnected.message, "MCP client is not connected.");

      await client.connect();
      assert.ok((await getRejection(client.callTool("", {}))).message.includes("Name"));
      assert.strictEqual(
        (await getRejection(client.callTool("t", [1]))).message,
        "Arguments must be an object.",
      );
      assert.strictEqual(
        (await getRejection(client.callTool("t", null))).message,
        "Arguments must be an object.",
      );
    });

    QUnit.test("an unreadable response is an error", async function (assert) {
      const mock = makeServerMock({
        "tools/call": () => makeJsonResponse(99, makeToolResult("wrong id")),
      });
      const client = await makeConnectedClient(mock);
      const error = await getRejection(client.callTool("t", {}));
      assert.ok(error.message.includes("held no response to request"));
    });
  });
}

/**
 * Register the listTools tests with QUnit.
 */
function buildListToolsTests() {
  QUnit.module("McpClient listTools", function () {
    QUnit.test("returns frozen definitions with getters", async function (assert) {
      const schema = {type: "object", properties: {a: {type: "string"}}, required: ["a"]};
      const mock = makeServerMock({
        "tools/list": makeListHandler([
          {name: "one", description: "First.", inputSchema: schema, title: "One"},
          {name: "two"},
        ]),
      });
      const client = await makeConnectedClient(mock);
      const definitions = await client.listTools();

      assert.ok(Object.isFrozen(definitions));
      assert.strictEqual(definitions.length, 2);
      assert.ok(definitions[0] instanceof McpToolDefinition);
      assert.strictEqual(definitions[0].getName(), "one");
      assert.strictEqual(definitions[0].getDescription(), "First.");
      assert.deepEqual(definitions[0].getInputSchema(), schema);
      assert.notStrictEqual(definitions[0].getInputSchema(), schema);
      assert.ok(Object.isFrozen(definitions[0]));
      assert.ok(Object.isFrozen(definitions[0].getInputSchema()));
      assert.ok(Object.isFrozen(definitions[0].getInputSchema().properties.a));
      assert.strictEqual(definitions[1].getDescription(), "");
      assert.deepEqual(definitions[1].getInputSchema(), {type: "object", properties: {}});
    });

    QUnit.test("follows next cursors", async function (assert) {
      const mock = makeServerMock({
        "tools/list": (call) => {
          if (call.request.params.cursor === undefined) {
            return {tools: [{name: "a"}], nextCursor: "page-2"};
          } else {
            return {tools: [{name: "b"}]};
          }
        },
      });
      const client = await makeConnectedClient(mock);
      const definitions = await client.listTools();
      assert.deepEqual(definitions.map((x) => x.getName()), ["a", "b"]);
      assert.deepEqual(
        mock.calls.filter((x) => x.key === "tools/list").map((x) => x.request.params),
        [{}, {cursor: "page-2"}],
      );
    });

    QUnit.test("gives up after too many pages", async function (assert) {
      const mock = makeServerMock({"tools/list": () => ({tools: [], nextCursor: "again"})});
      const client = await makeConnectedClient(mock);
      const error = await getRejection(client.listTools());
      assert.ok(error instanceof McpError);
      assert.ok(error.message.includes("100 pages"));
      assert.strictEqual(mock.calls.filter((x) => x.key === "tools/list").length, 100);
    });

    QUnit.test("ToolEnumerator follows cursors and freezes the result", async function (assert) {
      const cursors = [];
      const pages = {
        "null": {tools: [{name: "a"}], nextCursor: "p2"},
        "p2": {tools: [{name: "b", description: "B"}], nextCursor: ""},
      };
      const enumerator = new ToolEnumerator(async (cursor) => {
        cursors.push(cursor);
        return pages[String(cursor)];
      });
      const tools = await enumerator.getTools();
      assert.deepEqual(cursors, [null, "p2"]);
      assert.deepEqual(tools.map((x) => x.getName()), ["a", "b"]);
      assert.true(Object.isFrozen(tools));
    });

    QUnit.test("ToolEnumerator refuses nameless tools and endless pages", async function (assert) {
      const nameless = new ToolEnumerator(async () => ({tools: [{name: " "}]}));
      const first = await getRejection(nameless.getTools());
      assert.strictEqual(first.message, "Server listed a tool without a name.");
      const endless = new ToolEnumerator(async () => ({tools: [], nextCursor: "x"}));
      const second = await getRejection(endless.getTools());
      assert.strictEqual(second.message, "Server listed more than 100 pages of tools.");
    });

    QUnit.test("rejects a tool without a name and needs a connection", async function (assert) {
      const mock = makeServerMock({"tools/list": makeListHandler([{description: "x"}])});
      const client = makeClient(mock);
      assert.strictEqual(
        (await getRejection(client.listTools())).message,
        "MCP client is not connected.",
      );
      await client.connect();
      assert.strictEqual(
        (await getRejection(client.listTools())).message,
        "Server listed a tool without a name.",
      );
    });
  });
}

/**
 * Register the session expiry tests with QUnit.
 */
function buildSessionTests() {
  QUnit.module("McpClient session", function () {
    QUnit.test("a 404 starts a new session and repeats the call once", async function (assert) {
      let sessions = 0;
      let fails = 1;
      const mock = makeMcpMock({
        "initialize": (call) => {
          sessions += 1;
          return makeInitializeReply("session-" + sessions)(call);
        },
        "tools/call": (call) => {
          if (fails > 0) {
            fails -= 1;
            throw makeHttpError(404);
          }
          return makeToolResult("after " + call.headers["Mcp-Session-Id"]);
        },
      });
      const client = await makeConnectedClient(mock);
      assert.strictEqual(await client.callTool("t", {}), "after session-2");
      assert.strictEqual(client.getSessionId().getValue(), "session-2");
      assert.deepEqual(getKeys(mock), [
        "initialize",
        "notifications/initialized",
        "tools/call",
        "initialize",
        "notifications/initialized",
        "tools/call",
      ]);
      assert.strictEqual(mock.calls[2].headers["Mcp-Session-Id"], "session-1");
      assert.strictEqual(mock.calls[3].headers["Mcp-Session-Id"], undefined);
    });

    QUnit.test("a second 404 is rethrown", async function (assert) {
      const mock = makeServerMock({
        "tools/call": () => {
          throw makeHttpError(404);
        },
      });
      const client = await makeConnectedClient(mock);
      const error = await getRejection(client.callTool("t", {}));
      assert.strictEqual(error.status, 404);
      assert.strictEqual(getKeys(mock).filter((x) => x === "tools/call").length, 2);
    });

    QUnit.test("a 404 without a session is rethrown", async function (assert) {
      const mock = makeMcpMock({
        "initialize": makeInitializeReply(undefined),
        "tools/call": () => {
          throw makeHttpError(404);
        },
      });
      const client = await makeConnectedClient(mock);
      const error = await getRejection(client.callTool("t", {}));
      assert.strictEqual(error.status, 404);
      assert.strictEqual(getKeys(mock).filter((x) => x === "tools/call").length, 1);
    });

    QUnit.test("other http errors are rethrown with status and not retried", async function (
      assert,
    ) {
      for (const status of [400, 401, 500]) {
        const mock = makeServerMock({
          "tools/call": () => {
            throw makeHttpError(status);
          },
        });
        const client = await makeConnectedClient(mock);
        const error = await getRejection(client.callTool("t", {}));
        assert.strictEqual(error.status, status);
        assert.strictEqual(getKeys(mock).filter((x) => x === "tools/call").length, 1);
        assert.true(client.getIsConnected());
      }
    });

    QUnit.test("parallel calls hitting a 404 share one new session", async function (assert) {
      let sessions = 0;
      const mock = makeMcpMock({
        "initialize": (call) => {
          sessions += 1;
          return makeInitializeReply("session-" + sessions)(call);
        },
        "tools/call": (call) => {
          if (call.headers["Mcp-Session-Id"] === "session-1") {
            throw makeHttpError(404);
          }
          return makeToolResult("ok");
        },
      });
      const client = await makeConnectedClient(mock);
      const results = await Promise.all([client.callTool("t", {}), client.callTool("t", {})]);
      assert.deepEqual(results, ["ok", "ok"]);
      assert.strictEqual(sessions, 2);
    });
  });
}

/**
 * Register the timeout and cancel tests with QUnit.
 */
function buildCancelTests() {
  QUnit.module("McpClient cancel", function () {
    QUnit.test("a timeout rejects and tells the server to stop", async function (assert) {
      const timer = makeFakeTimer();
      const mock = makeServerMock({"tools/call": () => new Promise(() => {})});
      const client = await makeConnectedClient(mock, (b) => {
        b.setRequestTimeout(7);
        b._setTimer(timer);
      });
      const pending = client.callTool("t", {});
      await tick();
      assert.strictEqual(timer.timers[timer.timers.length - 1].millis, 7000);
      timer.fireAll();
      const error = await getRejection(pending);
      assert.strictEqual(error.name, "TimeoutError");
      assert.strictEqual(error.message, "MCP request tools/call timed out after 7 seconds.");

      await tick();
      const cancelled = mock.calls.filter((x) => x.key === "notifications/cancelled");
      assert.strictEqual(cancelled.length, 1);
      const call = mock.calls.filter((x) => x.key === "tools/call")[0];
      assert.strictEqual(cancelled[0].request.params.requestId, call.request.id);
      assert.strictEqual(cancelled[0].request.params.reason, error.message);
    });

    QUnit.test("no timeout is set when cleared", async function (assert) {
      const timer = makeFakeTimer();
      const mock = makeServerMock({"tools/call": () => makeToolResult("ok")});
      const client = await makeConnectedClient(mock, (b) => {
        b.clearRequestTimeout();
        b._setTimer(timer);
      });
      await client.callTool("t", {});
      assert.strictEqual(timer.timers.length, 0);
    });

    QUnit.test("the timer is cleared when a request finishes", async function (assert) {
      const timer = makeFakeTimer();
      const mock = makeServerMock({"tools/call": () => makeToolResult("ok")});
      const client = await makeConnectedClient(mock, (b) => b._setTimer(timer));
      await client.callTool("t", {});
      assert.ok(timer.timers.length > 0);
      assert.ok(timer.timers.every((x) => x.cleared));
    });

    QUnit.test("an abort signal cancels even when the transport ignores it", async function (
      assert,
    ) {
      const mock = makeServerMock({"tools/call": () => new Promise(() => {})});
      const client = await makeConnectedClient(mock);
      const controller = new AbortController();
      const pending = client.callTool("t", {}, controller.signal);
      await tick();
      controller.abort();
      const error = await getRejection(pending);
      assert.strictEqual(error.name, "AbortError");
      await tick();
      assert.strictEqual(getKeys(mock).filter((x) => x === "notifications/cancelled").length, 1);
      const call = mock.calls.filter((x) => x.key === "tools/call")[0];
      assert.true(call.signal.aborted);
    });

    QUnit.test("abort listeners are removed once a request finishes", async function (assert) {
      const mock = makeServerMock({"tools/call": () => makeToolResult("ok")});
      const client = await makeConnectedClient(mock);
      const listeners = new Set();
      const signal = {
        getAborted: () => false,
        getReason: () => undefined,
        addAbortListener: (x) => listeners.add(x),
        removeAbortListener: (x) => listeners.delete(x),
      };
      assert.strictEqual(await client.callTool("t", {}, signal), "ok");
      assert.strictEqual(listeners.size, 0);

      const failing = makeServerMock({"tools/call": () => Promise.reject(makeHttpError(500))});
      const failingClient = await makeConnectedClient(failing);
      await getRejection(failingClient.callTool("t", {}, signal));
      assert.strictEqual(listeners.size, 0);
    });

    QUnit.test("an already aborted signal rejects without sending", async function (assert) {
      const mock = makeServerMock({});
      const client = await makeConnectedClient(mock);
      const controller = new AbortController();
      controller.abort();
      const before = mock.calls.length;
      const error = await getRejection(client.callTool("t", {}, controller.signal));
      assert.strictEqual(error.name, "AbortError");
      assert.strictEqual(mock.calls.length, before);
    });

    QUnit.test("an invalid signal is rejected", async function (assert) {
      const mock = makeServerMock({});
      const client = await makeConnectedClient(mock);
      const error = await getRejection(client.callTool("t", {}, "nope"));
      assert.strictEqual(error.message, "Signal must be an abort signal.");
    });

    QUnit.test("initialize is never cancelled on the server", async function (assert) {
      const timer = makeFakeTimer();
      const mock = makeMcpMock({initialize: () => new Promise(() => {})});
      const client = makeClient(mock, (b) => b._setTimer(timer));
      const pending = client.connect();
      await tick();
      timer.fireAll();
      const error = await getRejection(pending);
      assert.strictEqual(error.name, "TimeoutError");
      await tick();
      assert.deepEqual(getKeys(mock), ["initialize"]);
      assert.false(client.getIsConnected());
    });
  });
}

/**
 * Register the disconnect tests with QUnit.
 */
function buildDisconnectTests() {
  QUnit.module("McpClient disconnect", function () {
    QUnit.test("sends DELETE with the session id and resets state", async function (assert) {
      const mock = makeServerMock({});
      const client = await makeConnectedClient(mock);
      await client.disconnect();
      const last = mock.calls[mock.calls.length - 1];
      assert.strictEqual(last.key, "DELETE");
      assert.strictEqual(last.method, "DELETE");
      assert.strictEqual(last.headers["Mcp-Session-Id"], "session-1");
      assert.false(client.getIsConnected());
      assert.strictEqual(client.getSessionId().getIsPresent(), false);
      assert.strictEqual(client.getProtocolVersion().getIsPresent(), false);
    });

    QUnit.test("ignores a failed DELETE and is safe twice or never connected", async function (
      assert,
    ) {
      const mock = makeServerMock({
        DELETE: () => {
          throw makeHttpError(405);
        },
      });
      const client = await makeConnectedClient(mock);
      await client.disconnect();
      await client.disconnect();
      assert.strictEqual(getKeys(mock).filter((x) => x === "DELETE").length, 1);
      assert.false(client.getIsConnected());

      const fresh = makeClient(makeMcpMock({}));
      await fresh.disconnect();
      assert.false(fresh.getIsConnected());
    });

    QUnit.test("can connect again afterwards", async function (assert) {
      const mock = makeServerMock({});
      const client = await makeConnectedClient(mock);
      await client.disconnect();
      await client.connect();
      assert.true(client.getIsConnected());
      assert.strictEqual(getKeys(mock).filter((x) => x === "initialize").length, 2);
    });

    QUnit.test("a stateless client sends no DELETE", async function (assert) {
      const mock = makeMcpMock({"initialize": makeInitializeReply(undefined)});
      const client = await makeConnectedClient(mock);
      await client.disconnect();
      assert.deepEqual(getKeys(mock), ["initialize", "notifications/initialized"]);
      assert.false(client.getIsConnected());
    });
  });
}

/**
 * Register the tool building tests with QUnit.
 */
function buildToolBuildingTests() {
  QUnit.module("McpClient tools", function () {
    const SCHEMA = {
      type: "object",
      properties: {sql_query: {type: "string", description: "The SQL."}},
      required: ["sql_query"],
    };

    QUnit.test("buildTool passes name, description and schema through", async function (assert) {
      const mock = makeServerMock({});
      const client = await makeConnectedClient(mock);
      const tool = client.buildTool(new McpToolDefinition("query", "Run SQL.", SCHEMA));
      assert.strictEqual(tool.getName(), "query");
      assert.strictEqual(tool.getDescription(), "Run SQL.");
      assert.deepEqual(tool.getParams(), SCHEMA);
      assert.deepEqual(tool.getDefinition().function.parameters, SCHEMA);
    });

    QUnit.test("buildTool falls back to the name for a blank description", async function (
      assert,
    ) {
      const client = makeClient(makeMcpMock({}));
      const tool = client.buildTool(new McpToolDefinition("query", "  ", SCHEMA));
      assert.strictEqual(tool.getDescription(), "query");
    });

    QUnit.test("buildTool needs a definition and a name Gai can send", function (assert) {
      const client = makeClient(makeMcpMock({}));
      assert.throws(() => client.buildTool({getName: () => "x"}), /must be an McpToolDefinition/);
      assert.throws(
        () => client.buildTool(new McpToolDefinition("db.query", "", SCHEMA)),
        /MCP tool name "db\.query" must be 1 to 64 letters, digits, underscores or hyphens\./,
      );
      assert.throws(() => client.buildTool(new McpToolDefinition("x".repeat(65), "", SCHEMA)));
    });

    QUnit.test("built tool calls the server and reports failures as json", async function (
      assert,
    ) {
      let reply = makeToolResult("rows");
      const mock = makeServerMock({
        "tools/list": makeListHandler([{name: "query", description: "Run.", inputSchema: SCHEMA}]),
        "tools/call": () => reply,
      });
      const client = await makeConnectedClient(mock);
      const tools = await client.buildTools();
      assert.strictEqual(tools.length, 1);

      const ok = await tools[0].run({sql_query: "SELECT 1"});
      assert.strictEqual(ok.getText(), "rows");
      assert.false(ok.getIsError());
      const call = mock.calls.filter((x) => x.key === "tools/call")[0];
      assert.deepEqual(call.request.params, {name: "query", arguments: {sql_query: "SELECT 1"}});

      reply = makeToolResult("bad sql", true);
      const failed = await tools[0].run({sql_query: "x"});
      assert.true(failed.getIsError());
      assert.deepEqual(JSON.parse(failed.getText()), {success: false, error: "bad sql"});
    });

    QUnit.test("built tool cancel reaches the model as text", async function (assert) {
      const mock = makeServerMock({
        "tools/list": makeListHandler([{name: "slow"}]),
        "tools/call": () => new Promise(() => {}),
      });
      const client = await makeConnectedClient(mock);
      const tools = await client.buildTools();
      const controller = new AbortController();
      const pending = tools[0].run({}, controller.signal);
      await tick();
      controller.abort();
      const result = await pending;
      assert.true(result.getIsError());
      assert.strictEqual(JSON.parse(result.getText()).success, false);
    });

    QUnit.test("buildTools filters by names and ignores unknown names", async function (assert) {
      const mock = makeServerMock({
        "tools/list": makeListHandler([{name: "a"}, {name: "b"}, {name: "c"}]),
      });
      const client = await makeConnectedClient(mock);
      assert.deepEqual((await client.buildTools()).map((x) => x.getName()), ["a", "b", "c"]);
      assert.deepEqual(
        (await client.buildTools(["c", "a", "missing"])).map((x) => x.getName()),
        ["a", "c"],
      );
      assert.deepEqual(await client.buildTools([]), []);
      const error = await getRejection(client.buildTools("a"));
      assert.strictEqual(error.message, "Names must be an array of non-empty strings.");
    });

    QUnit.test("buildTools throws for a bad name unless names exclude it", async function (
      assert,
    ) {
      const mock = makeServerMock({
        "tools/list": makeListHandler([{name: "good"}, {name: "bad.name"}]),
      });
      const client = await makeConnectedClient(mock);
      const error = await getRejection(client.buildTools());
      assert.ok(error.message.includes("bad.name"));
      assert.ok(error.message.includes("1 to 64 letters, digits, underscores or hyphens"));
      const filtered = await client.buildTools(["good"]);
      assert.deepEqual(filtered.map((x) => x.getName()), ["good"]);
    });

    QUnit.test("built tools can be added to an agent", async function (assert) {
      const mock = makeServerMock({
        "tools/list": makeListHandler([{name: "a"}, {name: "b"}]),
        "tools/call": (call) => makeToolResult("ran " + call.request.params.name),
      });
      const client = await makeConnectedClient(mock);
      const builder = new AgentBuilder();
      builder.setModel(makeMockModel([makeAsk([["b", {}]]), {content: "done"}]));
      (await client.buildTools()).forEach((x) => builder.addTool(x));
      assert.deepEqual(builder.getTools().map((x) => x.getName()), ["a", "b"]);

      const log = await builder.build().send("go").getCompleteLog();
      assert.strictEqual(JSON.parse(log[0].getPayload()).result, "ran b");
    });
  });
}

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

/**
 * Get the JSON-RPC message of an HTTP response.
 *
 * @param {TransportResponse} response The response.
 * @param {number} id The id of the request.
 * @return {Object} The message.
 */
function parseResponse(response, id) {
  return new JsonRpcResponseParser(response, id).getMessage();
}

/** A JSON-RPC response to request 1 as text. */
const ANSWER = JSON.stringify({jsonrpc: "2.0", id: 1, result: {ok: true}});

/**
 * Register the MCP protocol tests with QUnit.
 */
function buildProtocolTests() {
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
      const message = parseResponse(response, 1);
      assert.deepEqual(message.result, {ok: true});
    });

    QUnit.test("a json error response is returned for the caller to raise", function (assert) {
      const body = JSON.stringify({jsonrpc: "2.0", id: 1, error: {code: -1, message: "no"}});
      const message = parseResponse(makeResponse("application/json", body), 1);
      assert.deepEqual(message.error, {code: -1, message: "no"});
    });

    QUnit.test("json problems give clear errors", function (assert) {
      const parseJson = (body, id) => {
        return getThrown(() => parseResponse(makeResponse("application/json", body), id));
      };
      const malformed = parseJson("{", 1);
      assert.ok(malformed.message.startsWith("MCP response was not valid JSON: "));
      const wrongId = parseJson(ANSWER, 2);
      assert.strictEqual(wrongId.message, "MCP response held no response to request 2.");
      const empty = parseJson("[]", 1);
      assert.strictEqual(empty.message, "MCP response held no response to request 1.");
      const noType = getThrown(() => parseResponse(makeResponse(null, ANSWER), 1));
      assert.ok(noType.message.startsWith("MCP response had an unsupported content type"));
      const html = getThrown(() => parseResponse(makeResponse("text/html", "<p>"), 1));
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
      const message = parseResponse(makeResponse("text/event-stream", body), 1);
      assert.deepEqual(message.result, {ok: true});
    });

    QUnit.test("event streams may use CRLF and split data over lines", function (assert) {
      const half = ANSWER.indexOf("\"result\"");
      const body = "data: " + ANSWER.substring(0, half) + "\r\ndata:" +
        ANSWER.substring(half) + "\r\n\r\n";
      const message = parseResponse(makeResponse("text/event-stream", body), 1);
      assert.deepEqual(message.result, {ok: true});
    });

    QUnit.test("event stream problems give clear errors", function (assert) {
      const none = getThrown(() => parseResponse(makeResponse("text/event-stream", ""), 1));
      assert.strictEqual(none.message, "MCP response held no response to request 1.");
      const other = JSON.stringify({jsonrpc: "2.0", id: 9, result: {}});
      const wrongId = getThrown(() => parseResponse(
        makeResponse("text/event-stream", "data: " + other + "\n\n"),
        1,
      ));
      assert.strictEqual(wrongId.message, "MCP response held no response to request 1.");
      const malformed = getThrown(() => parseResponse(
        makeResponse("text/event-stream", "data: {oops\n\n"),
        1,
      ));
      assert.ok(malformed.message.startsWith("MCP event was not valid JSON: "));
    });

    QUnit.test("the last response in an event stream wins", function (assert) {
      const first = JSON.stringify({jsonrpc: "2.0", id: 1, result: {n: 1}});
      const second = JSON.stringify({jsonrpc: "2.0", id: 1, result: {n: 2}});
      const response = makeResponse("text/event-stream", `data: ${first}\n\ndata: ${second}\n\n`);
      assert.deepEqual(parseResponse(response, 1).result, {n: 2});
    });

    QUnit.test("ServerSentEventDataReader drops empty events", function (assert) {
      const read = (body) => new ServerSentEventDataReader(body).getEventData();
      assert.deepEqual(read("data: a\n\ndata:\n\n: x\n\ndata: b"), ["a", "b"]);
      assert.deepEqual(read("data: a\rdata: b\r\r"), ["a\nb"]);
      assert.deepEqual(read(""), []);
      assert.deepEqual(read("data:  a\r\ndata:b\r\n\r\n"), [" a\nb"]);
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

/**
 * Register the MCP tests with QUnit.
 */
function buildMcpTests() {
  buildBuilderTests();
  buildProtocolVersionTests();
  buildSpecExampleTests();
  buildConnectTests();
  buildCallToolTests();
  buildListToolsTests();
  buildSessionTests();
  buildCancelTests();
  buildDisconnectTests();
  buildToolBuildingTests();
  buildProtocolTests();
}

export {buildMcpTests};
