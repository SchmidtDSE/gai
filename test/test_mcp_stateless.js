/**
 * Tests for the stateless MCP client (revision 2026-07-28).
 *
 * @license BSD, see LICENSE.md.
 */

import {McpClientBuilder, McpError} from "gai";
import {
  CLIENT_PROTOCOL_VERSIONS,
  MAX_INPUT_RETRIES,
  STATELESS_PROTOCOL_VERSION,
  SchemaWalker,
  encodeHeaderValue,
  getResultText,
  getToolHeaders,
  isHeaderSafe,
} from "mcp";
import {
  getRejection,
  makeFakeTimer,
  makeHttpError,
  makeMcpMock,
  makeRpcErrorResponse,
  makeSseResponse,
  makeToolResult,
  tick,
} from "test_helpers";

/** Endpoint used by the tests. */
const ENDPOINT = "https://example.com/mcp";

/** Text of a result with nothing to show. */
const EMPTY = "The tool returned no content.";

/** The five examples of the encoding in the protocol, as pairs of text and header value. */
const SPEC_EXAMPLES = [
  ["us-west1", "us-west1"],
  ["Hello, 世界", "=?base64?SGVsbG8sIOS4lueVjA==?="],
  [" padded ", "=?base64?IHBhZGRlZCA=?="],
  ["line1\nline2", "=?base64?bGluZTEKbGluZTI=?="],
  ["=?base64?literal?=", "=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?="],
];

/**
 * Build a stateless client over a mock transport and connect it.
 *
 * @param {Object} mock The mock transport.
 * @param {function(McpClientBuilder): void=} configure Optional builder configuration.
 * @return {Promise<McpClient>} The connected client.
 */
async function makeStatelessClient(mock, configure) {
  const builder = new McpClientBuilder();
  builder.setEndpoint(ENDPOINT);
  builder.setProtocolVersion("2026-07-28");
  builder.setTransportStrategy(mock);
  if (configure) {
    configure(builder);
  }
  const client = builder.build();
  await client.connect();
  return client;
}

/**
 * Get a request header of a recorded call, ignoring the case of the name.
 *
 * @param {Object} call The call recorded by the mock.
 * @param {string} name The header name.
 * @return {string|undefined} The value or undefined if not sent.
 */
function getHeader(call, name) {
  const key = Object.keys(call.headers).find((x) => x.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : call.headers[key];
}

/**
 * Get the keys of the calls a mock has recorded.
 *
 * @param {Object} mock The mock transport.
 * @return {Array<string>} JSON-RPC methods in order.
 */
function getKeys(mock) {
  return mock.calls.map((x) => x.key);
}

/**
 * Make an input schema with one annotated property.
 *
 * @param {Object} property Schema of the property, with or without x-mcp-header.
 * @return {Object} An object schema.
 */
function makeSchema(property) {
  return {type: "object", properties: {value: property}};
}

/**
 * Make a tool entry as a server lists it.
 *
 * @param {string} name The name.
 * @param {Object} schema The input schema.
 * @return {Object} The entry.
 */
function makeEntry(name, schema) {
  return {name: name, description: "A tool.", inputSchema: schema};
}

/**
 * Make a mock whose tools/list answers a tool and tools/call answers plain text.
 *
 * @param {Object} schema Input schema of the tool called t.
 * @param {Object<string, function(Object): *>=} extra More handlers, replacing these.
 * @return {Object} The mock transport.
 */
function makeAnnotatedMock(schema, extra) {
  return makeMcpMock({
    "tools/list": () => ({tools: [makeEntry("t", schema)]}),
    "tools/call": () => makeToolResult("ok"),
    ...(extra || {}),
  });
}

/**
 * Run a function with console.warn recording its messages.
 *
 * @param {function(Array<string>): Promise<void>} run Gets the array the warnings go into.
 * @return {Promise<void>} Resolves when done, the original console.warn being restored.
 */
async function withWarnings(run) {
  const original = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(message);
  try {
    await run(warnings);
  } finally {
    console.warn = original;
  }
}

/**
 * Register tests of the builder and the interface.
 */
function buildInterfaceTests() {
  QUnit.module("McpStatelessClient interface", function () {
    QUnit.test("builder accepts the revision and lists both", function (assert) {
      assert.true(Object.isFrozen(CLIENT_PROTOCOL_VERSIONS));
      assert.deepEqual([...CLIENT_PROTOCOL_VERSIONS], ["2025-11-25", "2026-07-28"]);
      const builder = new McpClientBuilder();
      builder.setProtocolVersion("2026-07-28");
      assert.strictEqual(builder.getProtocolVersion(), "2026-07-28");
      ["2024-11-05", "auto", "", null].forEach((x) => {
        assert.throws(
          () => builder.setProtocolVersion(x),
          /Protocol version must be one of: 2025-11-25, 2026-07-28/,
        );
      });
    });

    QUnit.test("the client has no session and knows its version at once", async function (assert) {
      const mock = makeMcpMock({});
      const client = await makeStatelessClient(mock);
      assert.strictEqual(client.getSessionId, undefined);
      assert.strictEqual(client.getEndpoint(), ENDPOINT);
      assert.strictEqual(client.getProtocolVersion().getValue(), STATELESS_PROTOCOL_VERSION);

      const builder = new McpClientBuilder();
      builder.setEndpoint(ENDPOINT);
      builder.setProtocolVersion("2026-07-28");
      const fresh = builder.build();
      assert.strictEqual(fresh.getProtocolVersion().getValue(), "2026-07-28");
      assert.false(fresh.getIsConnected());
    });

    QUnit.test("connect sends nothing, is idempotent and checks the signal", async function (
      assert,
    ) {
      const mock = makeMcpMock({});
      const client = await makeStatelessClient(mock);
      assert.true(client.getIsConnected());
      await client.connect();
      await Promise.all([client.connect(), client.connect()]);
      assert.strictEqual(mock.calls.length, 0);

      const controller = new AbortController();
      controller.abort();
      const aborted = await getRejection(client.connect(controller.signal));
      assert.strictEqual(aborted.name, "AbortError");
      const invalid = await getRejection(client.connect("nope"));
      assert.strictEqual(invalid.message, "Signal must be an abort signal.");
      assert.strictEqual(mock.calls.length, 0);
    });

    QUnit.test("a client which was not connected rejects calls", async function (assert) {
      const builder = new McpClientBuilder();
      builder.setEndpoint(ENDPOINT);
      builder.setProtocolVersion("2026-07-28");
      builder.setTransportStrategy(makeMcpMock({}));
      const client = builder.build();
      const list = await getRejection(client.listTools());
      assert.strictEqual(list.message, "MCP client is not connected.");
      const call = await getRejection(client.callTool("t", {}));
      assert.strictEqual(call.message, "MCP client is not connected.");
    });

    QUnit.test("disconnect sends nothing, is safe twice and clears the cache", async function (
      assert,
    ) {
      const schema = makeSchema({"type": "string", "x-mcp-header": "Region"});
      const mock = makeAnnotatedMock(schema);
      const client = await makeStatelessClient(mock);
      await client.listTools();
      await client.disconnect();
      await client.disconnect();
      assert.false(client.getIsConnected());
      assert.deepEqual(getKeys(mock), ["tools/list"]);
      assert.strictEqual((await getRejection(client.callTool("t", {}))).message,
        "MCP client is not connected.");

      await client.connect();
      await client.callTool("t", {value: "x"});
      assert.strictEqual(getHeader(mock.calls[1], "Mcp-Param-Region"), undefined);
      assert.deepEqual(getKeys(mock), ["tools/list", "tools/call"]);
    });

    QUnit.test("tools can be built from the server", async function (assert) {
      const mock = makeAnnotatedMock({type: "object", properties: {}});
      const client = await makeStatelessClient(mock);
      const tools = await client.buildTools();
      assert.deepEqual(tools.map((x) => x.getName()), ["t"]);
    });
  });
}

/**
 * Register tests of what is sent.
 */
function buildWireTests() {
  QUnit.module("McpStatelessClient wire shape", function () {
    QUnit.test("requests carry _meta and the protocol headers", async function (assert) {
      const mock = makeAnnotatedMock({type: "object", properties: {}});
      const client = await makeStatelessClient(mock);
      await client.listTools();
      await client.callTool("t", {a: 1});
      await client.disconnect();

      const [list, call] = mock.calls;
      const meta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": {name: "gai", version: "1.0.0"},
        "io.modelcontextprotocol/clientCapabilities": {},
      };
      assert.deepEqual(list.request.params, {_meta: meta});
      assert.deepEqual(call.request.params, {name: "t", arguments: {a: 1}, _meta: meta});
      [list, call].forEach((x) => {
        assert.strictEqual(x.method, "POST");
        assert.strictEqual(x.url, ENDPOINT);
        assert.strictEqual(getHeader(x, "MCP-Protocol-Version"), "2026-07-28");
        assert.strictEqual(getHeader(x, "Content-Type"), "application/json");
        assert.strictEqual(getHeader(x, "Accept"), "application/json, text/event-stream");
        assert.strictEqual(getHeader(x, "Mcp-Session-Id"), undefined);
      });
      assert.strictEqual(getHeader(list, "Mcp-Method"), "tools/list");
      assert.strictEqual(getHeader(list, "Mcp-Name"), undefined);
      assert.strictEqual(getHeader(call, "Mcp-Method"), "tools/call");
      assert.strictEqual(getHeader(call, "Mcp-Name"), "t");
      assert.deepEqual(getKeys(mock), ["tools/list", "tools/call"]);
      assert.strictEqual(list.request.jsonrpc, "2.0");
    });

    QUnit.test("each request has its own meta object and a new, rising id", async function (
      assert,
    ) {
      const mock = makeAnnotatedMock({type: "object", properties: {}});
      const client = await makeStatelessClient(mock);
      await client.listTools();
      await client.callTool("t", {});
      await client.callTool("t", {});
      const ids = mock.calls.map((x) => x.request.id);
      assert.deepEqual(ids, [1, 2, 3]);
      const metas = mock.calls.map((x) => x.request.params._meta);
      assert.strictEqual(new Set(metas).size, 3);
    });

    QUnit.test("tools/list sends the cursor beside _meta and pages are followed", async function (
      assert,
    ) {
      const mock = makeMcpMock({
        "tools/list": (call) => {
          const cursor = call.request.params.cursor;
          return cursor === undefined ?
            {tools: [makeEntry("a", {type: "object"})], nextCursor: "page2"} :
            {tools: [makeEntry("b", {type: "object"})]};
        },
      });
      const client = await makeStatelessClient(mock);
      const tools = await client.listTools();
      assert.deepEqual(tools.map((x) => x.getName()), ["a", "b"]);
      assert.deepEqual(Object.keys(mock.calls[0].request.params), ["_meta"]);
      assert.deepEqual(Object.keys(mock.calls[1].request.params), ["cursor", "_meta"]);
      assert.strictEqual(mock.calls[1].request.params.cursor, "page2");
    });

    QUnit.test("more than 100 pages are refused", async function (assert) {
      const mock = makeMcpMock({"tools/list": () => ({tools: [], nextCursor: "again"})});
      const client = await makeStatelessClient(mock);
      const error = await getRejection(client.listTools());
      assert.true(error instanceof McpError);
      assert.strictEqual(mock.calls.length, 100);
    });

    QUnit.test("builder headers are sent but the reserved ones are dropped", async function (
      assert,
    ) {
      const mock = makeAnnotatedMock({type: "object", properties: {}});
      const client = await makeStatelessClient(mock, (b) => b.setHeaders({
        "Authorization": "Bearer abc",
        "Mcp-Session-Id": "forged",
        "mcp-protocol-version": "1999-01-01",
        "MCP-METHOD": "forged",
        "Mcp-Name": "forged",
        "MCP-PARAM-REGION": "forged",
        "mcp-param-other": "forged",
        "X-Custom": "kept",
      }));
      await client.callTool("t", {});
      const call = mock.calls[0];
      assert.strictEqual(getHeader(call, "Authorization"), "Bearer abc");
      assert.strictEqual(getHeader(call, "X-Custom"), "kept");
      assert.strictEqual(getHeader(call, "Mcp-Session-Id"), undefined);
      assert.strictEqual(getHeader(call, "MCP-Protocol-Version"), "2026-07-28");
      assert.strictEqual(getHeader(call, "Mcp-Method"), "tools/call");
      assert.strictEqual(getHeader(call, "Mcp-Name"), "t");
      assert.strictEqual(getHeader(call, "Mcp-Param-Region"), undefined);
      assert.strictEqual(getHeader(call, "Mcp-Param-Other"), undefined);
      assert.strictEqual(Object.keys(call.headers).filter((x) => /param/i.test(x)).length, 0);
    });

    QUnit.test("the legacy client still keeps Mcp-Param and Mcp-Method headers", async function (
      assert,
    ) {
      const mock = makeMcpMock({
        "initialize": (call) => ({protocolVersion: "2025-11-25", capabilities: {}, call: call.key}),
        "tools/call": () => makeToolResult("ok"),
      });
      const builder = new McpClientBuilder();
      builder.setEndpoint(ENDPOINT);
      builder.setTransportStrategy(mock);
      builder.setHeaders({"Mcp-Param-X": "1", "Mcp-Method": "m", "Mcp-Session-Id": "forged"});
      const client = builder.build();
      await client.connect();
      await client.callTool("t", {});
      const call = mock.calls.find((x) => x.key === "tools/call");
      assert.strictEqual(getHeader(call, "Mcp-Param-X"), "1");
      assert.strictEqual(getHeader(call, "Mcp-Method"), "m");
      assert.strictEqual(getHeader(call, "Mcp-Session-Id"), undefined);
    });
  });
}

/**
 * Register tests of the header encoding helpers and Mcp-Name.
 */
function buildEncodingTests() {
  QUnit.module("McpStatelessClient header encoding", function () {
    QUnit.test("the examples of the protocol", function (assert) {
      SPEC_EXAMPLES.forEach(([text, header]) => {
        assert.strictEqual(encodeHeaderValue(text), header, text);
      });
    });

    QUnit.test("isHeaderSafe", function (assert) {
      ["", "abc", "a b", "a\tb", "~!", "=?base64?x", "x?="].forEach((x) => {
        assert.true(isHeaderSafe(x), JSON.stringify(x));
      });
      [" a", "a ", "\ta", "a\t", "a\nb", "a\u0000b", "a\u007fb", "é", "世",
        "=?base64?literal?=", "=?base64?="].forEach((x) => {
        assert.false(isHeaderSafe(x), JSON.stringify(x));
      });
    });

    QUnit.test("encodeHeaderValue", function (assert) {
      assert.strictEqual(encodeHeaderValue(""), "");
      assert.strictEqual(encodeHeaderValue("a b\tc"), "a b\tc");
      assert.strictEqual(encodeHeaderValue("\ta"), "=?base64?CWE=?=");
      assert.strictEqual(encodeHeaderValue("a\r\nb"), "=?base64?YQ0KYg==?=");
      assert.strictEqual(encodeHeaderValue("=?base64?=").startsWith("=?base64?"), true);
      assert.strictEqual(encodeHeaderValue("=?base64?="), "=?base64?PT9iYXNlNjQ/PQ==?=");
      assert.strictEqual(encodeHeaderValue("\ud800"), "=?base64?77+9?=");
    });

    QUnit.test("Mcp-Name is encoded", async function (assert) {
      const mock = makeMcpMock({"tools/call": () => makeToolResult("ok")});
      const client = await makeStatelessClient(mock);
      await client.callTool("世界", {});
      await client.callTool("=?base64?literal?=", {});
      assert.strictEqual(getHeader(mock.calls[0], "Mcp-Name"), "=?base64?5LiW55WM?=");
      assert.strictEqual(
        getHeader(mock.calls[1], "Mcp-Name"),
        "=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=",
      );
      assert.strictEqual(mock.calls[0].request.params.name, "世界");
    });
  });
}

/**
 * Register tests that no value can inject into the HTTP headers.
 */
function buildInjectionTests() {
  QUnit.module("McpStatelessClient header injection", function () {
    const hostile = ["a\r\nX-Evil: 1", "a\nb", "\r", "\u0000", "\u007f", "é\r\n", " \r\n ",
      "=?base64?\r\n?=", "\u2028", "tab\there\n"];

    QUnit.test("every hostile value is encoded to printable ASCII", function (assert) {
      hostile.forEach((x) => {
        const encoded = encodeHeaderValue(x);
        assert.true(/^[\x20\x09\x21-\x7E]*$/.test(encoded), JSON.stringify(x));
        assert.false(/[\r\n\x00]/.test(encoded), JSON.stringify(x));
      });
    });

    QUnit.test("hostile tool names and arguments never reach a header raw", async function (
      assert,
    ) {
      const schema = makeSchema({"type": "string", "x-mcp-header": "V"});
      const names = hostile.filter((x) => x.trim() !== "");
      const mock = makeMcpMock({
        "tools/list": () => ({tools: names.map((x) => makeEntry(x, schema))}),
        "tools/call": () => makeToolResult("ok"),
      });
      const client = await makeStatelessClient(mock);
      await withWarnings(async () => {
        await client.listTools();
      });
      for (const x of names) {
        await client.callTool(x, {value: x});
      }
      const calls = mock.calls.filter((x) => x.key === "tools/call");
      assert.strictEqual(calls.length, names.length);
      calls.forEach((call) => {
        Object.entries(call.headers).forEach(([key, value]) => {
          assert.true(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key), key);
          assert.true(/^[\x20\x09\x21-\x7E]*$/.test(value), JSON.stringify(value));
        });
        assert.strictEqual(getHeader(call, "X-Evil"), undefined);
      });
    });

    QUnit.test("annotation names with control characters are never turned into headers", function (
      assert,
    ) {
      ["a\r\nX-Evil", "a\nb", "a:b", "a b", "é", "a\u0000", "a\u007f"].forEach((x) => {
        const result = getToolHeaders(makeSchema({"type": "string", "x-mcp-header": x}));
        assert.strictEqual(result.getHeaders().length, 0, JSON.stringify(x));
        assert.ok(result.getProblem().getIsPresent(), JSON.stringify(x));
      });
    });

    QUnit.test("a builder header cannot replace a reserved one in any case", async function (
      assert,
    ) {
      const mock = makeAnnotatedMock({type: "object", properties: {}});
      const client = await makeStatelessClient(mock, (b) => b.setHeaders({
        "ACCEPT": "text/evil",
        "content-TYPE": "text/evil",
        "Mcp-Protocol-VERSION": "1999-01-01",
        "mcp-method": "evil",
        "MCP-NAME": "evil",
        "mcp-session-id": "evil",
      }));
      await client.callTool("t", {});
      const call = mock.calls[0];
      const names = Object.keys(call.headers).map((x) => x.toLowerCase());
      assert.strictEqual(names.length, new Set(names).size);
      assert.strictEqual(getHeader(call, "Accept"), "application/json, text/event-stream");
      assert.strictEqual(getHeader(call, "Content-Type"), "application/json");
      assert.strictEqual(getHeader(call, "MCP-Protocol-Version"), "2026-07-28");
      assert.strictEqual(getHeader(call, "Mcp-Method"), "tools/call");
      assert.strictEqual(getHeader(call, "Mcp-Name"), "t");
      assert.strictEqual(getHeader(call, "Mcp-Session-Id"), undefined);
    });
  });
}

/**
 * Register tests of x-mcp-header handling.
 */
function buildAnnotationTests() {
  QUnit.module("McpStatelessClient x-mcp-header", function () {
    QUnit.test("annotated arguments are mirrored as headers", async function (assert) {
      const schema = {
        type: "object",
        properties: {
          region: {"type": "string", "x-mcp-header": "Region"},
          count: {"type": "integer", "x-mcp-header": "Count"},
          flag: {"type": "boolean", "x-mcp-header": "Flag"},
          opts: {
            type: "object",
            properties: {zone: {"type": "string", "x-mcp-header": "Zone"}},
          },
          plain: {type: "string"},
        },
      };
      const mock = makeAnnotatedMock(schema);
      const client = await makeStatelessClient(mock);
      assert.strictEqual((await client.listTools()).length, 1);
      await client.callTool("t", {
        region: "us-west1", count: 0, flag: false, opts: {zone: "zé"}, plain: "p",
      });
      const call = mock.calls[1];
      assert.strictEqual(getHeader(call, "Mcp-Param-Region"), "us-west1");
      assert.strictEqual(getHeader(call, "Mcp-Param-Count"), "0");
      assert.strictEqual(getHeader(call, "Mcp-Param-Flag"), "false");
      assert.strictEqual(getHeader(call, "Mcp-Param-Zone"), "=?base64?esOp?=");
      assert.strictEqual(Object.keys(call.headers).filter((x) => /plain/i.test(x)).length, 0);

      await client.callTool("t", {region: " padded ", count: -12, flag: true});
      const second = mock.calls[2];
      assert.strictEqual(getHeader(second, "Mcp-Param-Region"), "=?base64?IHBhZGRlZCA=?=");
      assert.strictEqual(getHeader(second, "Mcp-Param-Count"), "-12");
      assert.strictEqual(getHeader(second, "Mcp-Param-Flag"), "true");
      assert.strictEqual(getHeader(second, "Mcp-Param-Zone"), undefined);
    });

    QUnit.test("missing, null and parentless arguments leave the header out", async function (
      assert,
    ) {
      const schema = {
        type: "object",
        properties: {
          a: {"type": "string", "x-mcp-header": "A"},
          b: {"type": "string", "x-mcp-header": "B"},
          o: {type: "object", properties: {c: {"type": "string", "x-mcp-header": "C"}}},
        },
      };
      const mock = makeAnnotatedMock(schema);
      const client = await makeStatelessClient(mock);
      await client.listTools();
      await client.callTool("t", {a: null, o: "not an object"});
      await client.callTool("t", {});
      mock.calls.slice(1).forEach((x) => {
        assert.strictEqual(Object.keys(x.headers).filter((y) => /param/i.test(y)).length, 0);
      });
    });

    QUnit.test("an argument which cannot be a header rejects before sending", async function (
      assert,
    ) {
      const schema = makeSchema({"type": "integer", "x-mcp-header": "V"});
      const mock = makeAnnotatedMock(schema);
      const client = await makeStatelessClient(mock);
      await client.listTools();
      const bad = [1.5, Number.MAX_SAFE_INTEGER + 1, {a: 1}, [1], NaN];
      for (const value of bad) {
        const error = await getRejection(client.callTool("t", {value: value}));
        assert.true(error instanceof Error && !(error instanceof McpError), String(value));
        assert.true(/Argument value of tool "t".*Mcp-Param-V/.test(error.message), error.message);
      }
      assert.deepEqual(getKeys(mock), ["tools/list"]);
    });

    QUnit.test("invalid annotations drop the tool with a warning", async function (assert) {
      const nested = (inner) => ({type: "object", properties: {value: inner}});
      const annotated = (extra) => ({"x-mcp-header": "H", "type": "string", ...extra});
      const cases = {
        "empty name": makeSchema(annotated({"x-mcp-header": ""})),
        "space": makeSchema(annotated({"x-mcp-header": "a b"})),
        "carriage return": makeSchema(annotated({"x-mcp-header": "a\rb"})),
        "line feed": makeSchema(annotated({"x-mcp-header": "a\nb"})),
        "not a string": makeSchema(annotated({"x-mcp-header": 5})),
        "number": makeSchema(annotated({type: "number"})),
        "missing type": makeSchema({"x-mcp-header": "H"}),
        "type array": makeSchema(annotated({type: ["string", "null"]})),
        "object type": makeSchema(annotated({type: "object"})),
        "duplicate": {
          type: "object",
          properties: {
            a: annotated({"x-mcp-header": "Dup"}),
            b: annotated({"x-mcp-header": "dUP"}),
          },
        },
        "items": makeSchema({type: "array", items: annotated()}),
        "oneOf": makeSchema({oneOf: [annotated()]}),
        "anyOf": makeSchema({anyOf: [annotated()]}),
        "allOf": makeSchema({allOf: [annotated()]}),
        "not": makeSchema({not: annotated()}),
        "if": makeSchema({if: annotated()}),
        "$defs": {type: "object", $defs: {d: annotated()}, properties: {}},
        "$ref target": {
          type: "object",
          properties: {v: {$ref: "#/$defs/d"}},
          $defs: {d: annotated()},
        },
        "additionalProperties": {type: "object", additionalProperties: annotated()},
        "root": annotated({type: "object"}),
        "nested only": nested(nested(annotated({"x-mcp-header": "bad name"}))),
        "too deep": (() => {
          let schema = annotated();
          for (let i = 0; i < 70; i += 1) {
            schema = {type: "object", properties: {v: schema}};
          }
          return schema;
        })(),
      };
      const entries = Object.entries(cases).map(([name, schema]) => makeEntry(name, schema));
      entries.push(makeEntry("good", makeSchema(annotated())));
      const mock = makeMcpMock({"tools/list": () => ({tools: entries})});
      const client = await makeStatelessClient(mock);

      await withWarnings(async (warnings) => {
        const tools = await client.listTools();
        assert.deepEqual(tools.map((x) => x.getName()), ["good"]);
        assert.strictEqual(warnings.length, entries.length - 1);
        assert.true(warnings.every((x) => x.startsWith("Gai MCP: ignoring tool \"")));
        assert.true(warnings.every((x) => /x-mcp-header|too deeply nested/.test(x)));
        assert.true(warnings[0].includes("\"empty name\""), warnings[0]);
      });

      const refused = await getRejection(client.callTool("duplicate", {}));
      assert.true(/^Tool "duplicate" was ignored: x-mcp-header "dUP" at b: /.test(refused.message));
      assert.deepEqual(getKeys(mock), ["tools/list"]);
    });

    QUnit.test("data and a property named x-mcp-header are not annotations", function (assert) {
      const schema = {
        type: "object",
        properties: {
          "x-mcp-header": {type: "string"},
          "mode": {type: "string", enum: [{"x-mcp-header": "Nope"}], default: {"x-mcp-header": 1}},
          "k": {type: "string", const: {"x-mcp-header": "Nope"}, examples: [{"x-mcp-header": 1}]},
        },
      };
      const result = getToolHeaders(schema);
      assert.strictEqual(result.getProblem().getIsPresent(), false);
      assert.strictEqual(result.getHeaders().length, 0);
    });

    QUnit.test("SchemaWalker gives the headers and the first problem", function (assert) {
      const walker = new SchemaWalker();
      assert.deepEqual(walker.getHeaders(), []);
      assert.strictEqual(walker.getProblem().getIsPresent(), false);
      const schema = {
        type: "object",
        properties: {
          a: {"type": "string", "x-mcp-header": "A"},
          b: {"type": "string", "x-mcp-header": "a"},
        },
      };
      walker.walk(schema, [], true, 0);
      assert.deepEqual(walker.getHeaders().map((x) => x.getName()), ["A"]);
      assert.ok(walker.getProblem().getValue().includes("the name is used more than once."));
    });

    QUnit.test("getToolHeaders gives immutable results and paths", function (assert) {
      const schema = {
        type: "object",
        properties: {o: {type: "object", properties: {r: {"type": "string", "x-mcp-header": "R"}}}},
      };
      const result = getToolHeaders(schema);
      const header = result.getHeaders()[0];
      assert.true(Object.isFrozen(result) && Object.isFrozen(result.getHeaders()));
      assert.true(Object.isFrozen(header) && Object.isFrozen(header.getPath()));
      assert.deepEqual([...header.getPath()], ["o", "r"]);
      assert.strictEqual(header.getName(), "R");
      assert.strictEqual(header.getHeaderName(), "Mcp-Param-R");
      assert.strictEqual(getToolHeaders("nope").getHeaders().length, 0);
      assert.strictEqual(getToolHeaders(null).getProblem().getIsPresent(), false);
    });

    QUnit.test("an unlisted tool is called without parameter headers", async function (assert) {
      const mock = makeAnnotatedMock(makeSchema({"type": "string", "x-mcp-header": "R"}));
      const client = await makeStatelessClient(mock);
      assert.strictEqual(await client.callTool("t", {value: "x"}), "ok");
      assert.deepEqual(getKeys(mock), ["tools/call"]);
      assert.strictEqual(getHeader(mock.calls[0], "Mcp-Param-R"), undefined);
    });

    QUnit.test("a listing replaces what was known", async function (assert) {
      let schema = makeSchema({"type": "string", "x-mcp-header": "R"});
      const mock = makeMcpMock({
        "tools/list": () => ({tools: [makeEntry("t", schema)]}),
        "tools/call": () => makeToolResult("ok"),
      });
      const client = await makeStatelessClient(mock);
      await client.listTools();
      schema = makeSchema({type: "string"});
      await client.listTools();
      await client.callTool("t", {value: "x"});
      assert.strictEqual(getHeader(mock.calls[2], "Mcp-Param-R"), undefined);
    });
  });
}

/**
 * Register tests of the HeaderMismatch error.
 */
function buildMismatchTests() {
  QUnit.module("McpStatelessClient header mismatch", function () {
    const mismatch = (call) => makeRpcErrorResponse(call.request.id, -32020, "Header mismatch");

    QUnit.test("a changed schema is refreshed and the call repeated once", async function (
      assert,
    ) {
      const mock = makeMcpMock({
        "tools/list": () => ({
          tools: [makeEntry("t", makeSchema({"type": "string", "x-mcp-header": "Region"}))],
        }),
        "tools/call": (call) => {
          return getHeader(call, "Mcp-Param-Region") === undefined ?
            mismatch(call) :
            makeToolResult("done " + getHeader(call, "Mcp-Param-Region"));
        },
      });
      const client = await makeStatelessClient(mock);
      assert.strictEqual(await client.callTool("t", {value: "eu"}), "done eu");
      assert.deepEqual(getKeys(mock), ["tools/call", "tools/list", "tools/call"]);
      const ids = mock.calls.map((x) => x.request.id);
      assert.strictEqual(new Set(ids).size, 3);
    });

    QUnit.test("an unchanged schema throws without a second call", async function (assert) {
      const mock = makeAnnotatedMock({type: "object", properties: {}}, {"tools/call": mismatch});
      const client = await makeStatelessClient(mock);
      await client.listTools();
      const error = await getRejection(client.callTool("t", {}));
      assert.strictEqual(error.getCode().getValue(), -32020);
      assert.deepEqual(getKeys(mock), ["tools/list", "tools/call", "tools/list"]);
    });

    QUnit.test("a mismatch on the repeat is thrown", async function (assert) {
      const schema = makeSchema({"type": "string", "x-mcp-header": "R"});
      const mock = makeAnnotatedMock(schema, {"tools/call": mismatch});
      const client = await makeStatelessClient(mock);
      const error = await getRejection(client.callTool("t", {value: "x"}));
      assert.strictEqual(error.getCode().getValue(), -32020);
      assert.deepEqual(getKeys(mock), ["tools/call", "tools/list", "tools/call"]);
    });

    QUnit.test("a failing refresh gives the original error", async function (assert) {
      const mock = makeMcpMock({
        "tools/list": () => {
          throw makeHttpError(500, "boom");
        },
        "tools/call": mismatch,
      });
      const client = await makeStatelessClient(mock);
      const error = await getRejection(client.callTool("t", {}));
      assert.strictEqual(error.getCode().getValue(), -32020);
      assert.deepEqual(getKeys(mock), ["tools/call", "tools/list"]);
    });

    QUnit.test("an abort during the refresh propagates", async function (assert) {
      const controller = new AbortController();
      const mock = makeMcpMock({
        "tools/list": () => new Promise(() => {}),
        "tools/call": mismatch,
      });
      const client = await makeStatelessClient(mock);
      const pending = client.callTool("t", {}, controller.signal);
      await tick();
      controller.abort();
      assert.strictEqual((await getRejection(pending)).name, "AbortError");
    });
  });
}

/**
 * Register tests of cancel and timeout.
 */
function buildCancelTests() {
  QUnit.module("McpStatelessClient cancel", function () {
    QUnit.test("abort rejects, aborts the fetch and sends nothing else", async function (assert) {
      const mock = makeMcpMock({"tools/call": () => new Promise(() => {})});
      const client = await makeStatelessClient(mock);
      const controller = new AbortController();
      const pending = client.callTool("t", {}, controller.signal);
      await tick();
      controller.abort();
      assert.strictEqual((await getRejection(pending)).name, "AbortError");
      await tick();
      assert.deepEqual(getKeys(mock), ["tools/call"]);
      assert.true(mock.calls[0].signal.aborted);
      assert.strictEqual(mock.calls.filter((x) => x.method !== "POST").length, 0);
    });

    QUnit.test("an already aborted signal sends nothing", async function (assert) {
      const mock = makeMcpMock({});
      const client = await makeStatelessClient(mock);
      const controller = new AbortController();
      controller.abort();
      assert.strictEqual(
        (await getRejection(client.callTool("t", {}, controller.signal))).name,
        "AbortError",
      );
      assert.strictEqual(
        (await getRejection(client.listTools(controller.signal))).name,
        "AbortError",
      );
      assert.strictEqual(mock.calls.length, 0);
    });

    QUnit.test("a timeout rejects and sends nothing else", async function (assert) {
      const timer = makeFakeTimer();
      const mock = makeMcpMock({"tools/call": () => new Promise(() => {})});
      const client = await makeStatelessClient(mock, (b) => {
        b.setRequestTimeout(7);
        b._setTimer(timer);
      });
      const pending = client.callTool("t", {});
      await tick();
      assert.strictEqual(timer.timers[0].millis, 7000);
      timer.fireAll();
      const error = await getRejection(pending);
      assert.strictEqual(error.name, "TimeoutError");
      assert.strictEqual(error.message, "MCP request tools/call timed out after 7 seconds.");
      await tick();
      assert.deepEqual(getKeys(mock), ["tools/call"]);
    });
  });
}

/**
 * Register tests of results.
 */
function buildResultTests() {
  QUnit.module("McpStatelessClient results", function () {
    const callWith = async (result) => {
      const mock = makeMcpMock({"tools/call": () => result});
      const client = await makeStatelessClient(mock);
      return await getRejection(client.callTool("t", {})).then(async (error) => {
        return error === null ? await client.callTool("t", {}) : error;
      });
    };

    QUnit.test("a missing or complete resultType is complete", async function (assert) {
      assert.strictEqual(await callWith(makeToolResult("a")), "a");
      assert.strictEqual(await callWith({...makeToolResult("b"), resultType: "complete"}), "b");
      assert.strictEqual(
        await callWith({...makeToolResult("c"), ttlMs: 5, cacheScope: "x", _meta: {a: 1}}),
        "c",
      );
    });

    QUnit.test("an unknown resultType is rejected", async function (assert) {
      const error = await callWith({resultType: "later", content: []});
      assert.true(error instanceof McpError);
      assert.strictEqual(error.message, "Server sent an unknown result type \"later\".");
    });

    QUnit.test("text is joined and structured content of any type is written out", async function (
      assert,
    ) {
      const items = [{type: "text", text: "a"}, {type: "image"}, {type: "text", text: "b"}];
      const text = {content: items};
      assert.strictEqual(await callWith(text), "a\nb");
      const cases = [[[1, 2], "[1,2]"], ["s", "\"s\""], [false, "false"], [0, "0"],
        [{a: 1}, "{\"a\":1}"]];
      for (const [value, expected] of cases) {
        assert.strictEqual(await callWith({content: [], structuredContent: value}), expected);
      }
      assert.strictEqual(await callWith({structuredContent: null}), EMPTY);
    });

    QUnit.test("the legacy reading of structured content is unchanged", function (assert) {
      assert.strictEqual(getResultText({structuredContent: [1]}), "[1]");
      [0, false, "s", true, 7].forEach((x) => {
        assert.strictEqual(getResultText({structuredContent: x}), EMPTY, String(x));
        assert.strictEqual(getResultText({structuredContent: x}, false), EMPTY, String(x));
      });
      assert.strictEqual(getResultText({structuredContent: 0}, true), "0");
      assert.strictEqual(getResultText({structuredContent: "s"}, true), "\"s\"");
    });

    QUnit.test("isError rejects with the text", async function (assert) {
      const error = await callWith(makeToolResult("bad", true));
      assert.true(error instanceof McpError);
      assert.strictEqual(error.message, "bad");
    });

    QUnit.test("a JSON-RPC error keeps its code and data", async function (assert) {
      const mock = makeMcpMock({
        "tools/call": (call) => makeRpcErrorResponse(call.request.id, -32602, "Bad", {a: 1}),
      });
      const client = await makeStatelessClient(mock);
      const error = await getRejection(client.callTool("t", {}));
      assert.strictEqual(error.getCode().getValue(), -32602);
      assert.deepEqual(error.getData(), {a: 1});
    });

    QUnit.test("an event stream response is read", async function (assert) {
      const mock = makeMcpMock({
        "tools/call": (call) => makeSseResponse(call.request.id, makeToolResult("streamed")),
      });
      const client = await makeStatelessClient(mock);
      assert.strictEqual(await client.callTool("t", {}), "streamed");
    });

    QUnit.test("input_required for tools/list is rejected", async function (assert) {
      const mock = makeMcpMock({"tools/list": () => ({resultType: "input_required"})});
      const client = await makeStatelessClient(mock);
      const error = await getRejection(client.listTools());
      assert.true(error instanceof McpError);
    });
  });
}

/**
 * Register tests of the retry loop for input_required.
 */
function buildInputTests() {
  QUnit.module("McpStatelessClient input_required", function () {
    const needState = (state) => ({resultType: "input_required", requestState: state});

    QUnit.test("a requestState is echoed byte for byte and the call is repeated", async function (
      assert,
    ) {
      const states = ["sé \"1\"\n\\", "second"];
      let round = 0;
      const mock = makeMcpMock({
        "tools/call": () => {
          round += 1;
          return round <= 2 ? needState(states[round - 1]) : makeToolResult("done");
        },
      });
      const client = await makeStatelessClient(mock);
      assert.strictEqual(await client.callTool("t", {a: 1}), "done");
      assert.strictEqual(mock.calls.length, 3);
      const params = mock.calls.map((x) => x.request.params);
      assert.strictEqual(params[0].requestState, undefined);
      assert.strictEqual(params[1].requestState, states[0]);
      assert.strictEqual(params[2].requestState, states[1]);
      params.forEach((x) => {
        assert.strictEqual(x.name, "t");
        assert.deepEqual(x.arguments, {a: 1});
        assert.strictEqual(x.inputResponses, undefined);
      });
      assert.deepEqual(mock.calls.map((x) => x.request.id), [1, 2, 3]);
    });

    QUnit.test("a retry after a result without state carries none", async function (assert) {
      let round = 0;
      const mock = makeMcpMock({
        "tools/call": () => {
          round += 1;
          if (round === 1) {
            return needState("x");
          } else if (round === 2) {
            return {resultType: "input_required", inputRequests: {}, requestState: "y"};
          } else {
            return makeToolResult("ok");
          }
        },
      });
      const client = await makeStatelessClient(mock);
      assert.strictEqual(await client.callTool("t", {}), "ok");
      assert.strictEqual(mock.calls[1].request.params.requestState, "x");
      assert.strictEqual(mock.calls[2].request.params.requestState, "y");
    });

    QUnit.test("a non-string requestState counts as none", async function (assert) {
      const mock = makeMcpMock({
        "tools/call": () => ({resultType: "input_required", requestState: 5}),
      });
      const client = await makeStatelessClient(mock);
      const error = await getRejection(client.callTool("t", {}));
      assert.strictEqual(
        error.message,
        "Server sent input_required without inputRequests or requestState.",
      );
      assert.strictEqual(mock.calls.length, 1);
    });

    QUnit.test("the same headers are sent on each retry", async function (assert) {
      const schema = makeSchema({"type": "string", "x-mcp-header": "R"});
      let round = 0;
      const mock = makeAnnotatedMock(schema, {
        "tools/call": () => {
          round += 1;
          return round < 3 ? needState("s" + round) : makeToolResult("ok");
        },
      });
      const client = await makeStatelessClient(mock);
      await client.listTools();
      await client.callTool("t", {value: "eu"});
      const calls = mock.calls.slice(1);
      assert.strictEqual(calls.length, 3);
      calls.forEach((x) => {
        assert.strictEqual(getHeader(x, "Mcp-Param-R"), "eu");
        assert.strictEqual(getHeader(x, "Mcp-Name"), "t");
      });
    });

    QUnit.test("ten retries work and the eleventh request for input gives up", async function (
      assert,
    ) {
      let calls = 0;
      const mock = makeMcpMock({
        "tools/call": () => {
          calls += 1;
          return calls <= MAX_INPUT_RETRIES ? needState("s" + calls) : makeToolResult("ok");
        },
      });
      const client = await makeStatelessClient(mock);
      assert.strictEqual(await client.callTool("t", {}), "ok");
      assert.strictEqual(mock.calls.length, 11);

      const forever = makeMcpMock({"tools/call": () => needState("again")});
      const other = await makeStatelessClient(forever);
      const error = await getRejection(other.callTool("t", {}));
      assert.true(error instanceof McpError);
      assert.strictEqual(
        error.message,
        "Server asked for input more than 10 times for tool \"t\"; giving up.",
      );
      assert.strictEqual(forever.calls.length, 11);
    });

    QUnit.test("inputRequests are refused naming the methods and keys", async function (assert) {
      const mock = makeMcpMock({
        "tools/call": () => ({
          resultType: "input_required",
          inputRequests: {
            github_login: {method: "elicitation/create", params: {}},
            capital_of_france: {method: "sampling/createMessage"},
            odd: {},
          },
          requestState: "kept",
        }),
      });
      const client = await makeStatelessClient(mock);
      const error = await getRejection(client.callTool("t", {}));
      assert.true(error instanceof McpError);
      assert.strictEqual(
        error.message,
        "Server requested input (elicitation/create \"github_login\", " +
          "sampling/createMessage \"capital_of_france\", unknown \"odd\"); " +
          "no input handler is configured.",
      );
      assert.deepEqual(error.getData().inputRequests, [
        {key: "github_login", method: "elicitation/create"},
        {key: "capital_of_france", method: "sampling/createMessage"},
        {key: "odd", method: "unknown"},
      ]);
      assert.strictEqual(mock.calls.length, 1);
    });

    QUnit.test("input_required with neither field is rejected", async function (assert) {
      const mock = makeMcpMock({
        "tools/call": () => ({resultType: "input_required", inputRequests: {}}),
      });
      const client = await makeStatelessClient(mock);
      const error = await getRejection(client.callTool("t", {}));
      assert.strictEqual(
        error.message,
        "Server sent input_required without inputRequests or requestState.",
      );
      assert.strictEqual(mock.calls.length, 1);
    });

    QUnit.test("an abort between rounds stops the loop", async function (assert) {
      const controller = new AbortController();
      const mock = makeMcpMock({
        "tools/call": () => {
          controller.abort();
          return needState("s");
        },
      });
      const client = await makeStatelessClient(mock);
      const error = await getRejection(client.callTool("t", {}, controller.signal));
      assert.strictEqual(error.name, "AbortError");
      assert.strictEqual(mock.calls.length, 1);
    });

    QUnit.test("the private seam is reached only with requests", async function (assert) {
      let round = 0;
      const mock = makeMcpMock({
        "tools/call": () => {
          round += 1;
          return round === 1 ? needState("s") : {resultType: "input_required", inputRequests: {}};
        },
      });
      const client = await makeStatelessClient(mock);
      const seen = [];
      client._resolveInputRequests = async (requests) => {
        seen.push(requests);
        return {};
      };
      const error = await getRejection(client.callTool("t", {}));
      assert.strictEqual(
        error.message,
        "Server sent input_required without inputRequests or requestState.",
      );
      assert.strictEqual(seen.length, 0);
      assert.strictEqual(round, 2);
    });

    QUnit.test("responses from the seam are sent as inputResponses", async function (assert) {
      let round = 0;
      const mock = makeMcpMock({
        "tools/call": () => {
          round += 1;
          return round === 1 ?
            {resultType: "input_required", inputRequests: {k: {method: "m"}}} :
            makeToolResult("ok");
        },
      });
      const client = await makeStatelessClient(mock);
      client._resolveInputRequests = async () => ({k: {action: "accept"}});
      assert.strictEqual(await client.callTool("t", {}), "ok");
      assert.deepEqual(mock.calls[1].request.params.inputResponses, {k: {action: "accept"}});
      assert.strictEqual(mock.calls[1].request.params.requestState, undefined);
    });
  });
}

/**
 * Register tests of HTTP failures.
 */
function buildHttpErrorTests() {
  QUnit.module("McpStatelessClient http errors", function () {
    const failWith = async (status, body) => {
      const mock = makeMcpMock({
        "tools/call": () => {
          throw makeHttpError(status, body);
        },
      });
      const client = await makeStatelessClient(mock);
      return await getRejection(client.callTool("t", {}));
    };
    const rpc = (code, message, data) => {
      return JSON.stringify({jsonrpc: "2.0", error: {code: code, message: message, data: data}});
    };
    const hint = "use builder.setProtocolVersion(\"2025-11-25\").";

    QUnit.test("-32022 keeps its data and lists the supported versions", async function (assert) {
      const data = {supported: ["2025-11-25", "2026-07-28"], requested: "2099-01-01"};
      const error = await failWith(400, rpc(-32022, "Unsupported protocol version.", data));
      assert.true(error instanceof McpError);
      assert.strictEqual(error.getCode().getValue(), -32022);
      assert.deepEqual(error.getData(), data);
      assert.true(Object.isFrozen(error.getData()));
      assert.strictEqual(
        error.message,
        "Unsupported protocol version. Supported versions: 2025-11-25, 2026-07-28.",
      );
    });

    QUnit.test("other codes surface with their code", async function (assert) {
      const missing = await failWith(400, rpc(-32021, "Needs roots.", {requiredCapabilities: {}}));
      assert.strictEqual(missing.getCode().getValue(), -32021);
      assert.strictEqual(missing.message, "Needs roots. This client declares no capabilities.");
      assert.strictEqual(
        (await failWith(400, rpc(-32020, "Mismatch."))).getCode().getValue(),
        -32020,
      );
      const notFound = await failWith(404, rpc(-32601, "Method not found."));
      assert.strictEqual(notFound.getCode().getValue(), -32601);
      assert.strictEqual(notFound.message, "Method not found.");
      const noId = await failWith(400, JSON.stringify({error: {code: -32602, message: "Bad."}}));
      assert.strictEqual(noId.getCode().getValue(), -32602);
      const noSupported = await failWith(400, rpc(-32022, "Nope.", {supported: "x"}));
      assert.strictEqual(noSupported.message, "Nope.");
    });

    QUnit.test("4xx without a JSON-RPC error explains the version", async function (assert) {
      const bodies = [undefined, "", "<html>no</html>", "{\"a\":1}", "{\"error\":\"text\"}",
        "{\"error\":{\"code\":\"x\"}}", "[]"];
      for (const status of [400, 404, 405]) {
        for (const body of bodies) {
          const error = await failWith(status, body);
          assert.true(error instanceof McpError, status + " " + body);
          assert.strictEqual(error.getCode().getIsPresent(), false);
          assert.true(error.message.startsWith(`MCP server answered HTTP ${status} without`));
          assert.true(error.message.endsWith(hint), error.message);
          assert.true(error.message.includes("2026-07-28"));
        }
      }
      const post405 = await failWith(405, rpc(-32601, "Nope."));
      assert.strictEqual(post405.getCode().getIsPresent(), false);
    });

    QUnit.test("other statuses are rethrown untouched", async function (assert) {
      for (const status of [401, 403, 429, 500, 503]) {
        const error = await failWith(status, rpc(-32022, "Looks like one."));
        assert.false(error instanceof McpError, String(status));
        assert.strictEqual(error.status, status);
        assert.strictEqual(error.message, `LLM API error (${status})`);
      }
    });

    QUnit.test("network errors are rethrown untouched", async function (assert) {
      const mock = makeMcpMock({
        "tools/call": () => {
          throw new TypeError("Failed to fetch");
        },
      });
      const client = await makeStatelessClient(mock);
      const error = await getRejection(client.callTool("t", {}));
      assert.true(error instanceof TypeError);
    });

    QUnit.test("listTools translates errors too", async function (assert) {
      const mock = makeMcpMock({
        "tools/list": () => {
          throw makeHttpError(400, rpc(-32022, "Old.", {supported: ["2025-11-25"]}));
        },
      });
      const client = await makeStatelessClient(mock);
      const error = await getRejection(client.listTools());
      assert.strictEqual(error.getCode().getValue(), -32022);
      assert.true(error.message.endsWith("Supported versions: 2025-11-25."));
    });
  });
}

/**
 * Register the stateless MCP client tests with QUnit.
 */
function buildMcpStatelessTests() {
  buildInterfaceTests();
  buildWireTests();
  buildEncodingTests();
  buildInjectionTests();
  buildAnnotationTests();
  buildMismatchTests();
  buildCancelTests();
  buildResultTests();
  buildInputTests();
  buildHttpErrorTests();
}

export {buildMcpStatelessTests};
