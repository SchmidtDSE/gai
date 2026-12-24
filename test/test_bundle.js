/**
 * Smoke tests for the built single-file bundles, run against the module and the classic script.
 *
 * The built files are what is under test: every class used comes from the build, and a test checks
 * that these are not the source classes. Only the helpers and the list of expected exports come
 * from the source modules, and the mocked transports return source TransportResponse objects,
 * which the build reads through their methods only, as it would from any caller's transport.
 *
 * @license BSD, see LICENSE.md.
 */

import * as source from "gai";
import {
  makeBody,
  makeInitializeReply,
  makeMcpMock,
  makeMock,
  makeToolCallBody,
  makeToolResult,
} from "test_helpers";

/** Name of the global defined by the classic script. */
const GLOBAL_NAME = "gai";

/**
 * Register the bundle tests with QUnit for one build.
 *
 * @param {string} label Kind of build, used to name the QUnit module.
 * @param {Object} api Namespace of the build, the module namespace or the global.
 */
function buildBundleTests(label, api) {
  QUnit.module("Bundle (" + label + ")", function () {
    QUnit.test("exports match the source entry point", function (assert) {
      const expected = Object.keys(source).sort();
      const actual = Object.keys(api).filter((x) => x !== "default").sort();
      assert.deepEqual(actual, expected);
      expected.forEach((name) => {
        assert.strictEqual(typeof api[name], typeof source[name], name);
      });
    });

    QUnit.test("classes are the built ones, not the source ones", function (assert) {
      assert.notStrictEqual(api.ModelBuilder, source.ModelBuilder);
      assert.notStrictEqual(api.McpClientBuilder, source.McpClientBuilder);
      assert.ok(new api.ModelBuilder() instanceof api.ModelBuilder);
      assert.notOk(new api.ModelBuilder() instanceof source.ModelBuilder);
    });

    QUnit.test("only the global is added to the page", function (assert) {
      assert.strictEqual(typeof window[GLOBAL_NAME], "object");
      assert.strictEqual(typeof window.ModelBuilder, "undefined");
    });

    QUnit.test("model sends a message with a mocked transport", async function (assert) {
      const mock = makeMock(makeBody("5 + 5 = 10"));

      const modelBuilder = new api.ModelBuilder();
      modelBuilder.setEndpoint("https://openrouter.ai/api/v1");
      modelBuilder.setApiKey("sk-or-test");
      modelBuilder.setTransportStrategy(mock);
      const model = modelBuilder.build();

      const responsePromise = model.sendMessage("What is 5 + 5?");
      assert.strictEqual(await responsePromise.getCompleteResponse(), "5 + 5 = 10");
      assert.ok(Number.isInteger(responsePromise.getChatId()));
      assert.strictEqual(mock.calls.length, 1);
      assert.strictEqual(mock.calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
      assert.strictEqual(mock.calls[0].headers["Authorization"], "Bearer sk-or-test");
    });

    QUnit.test("agent runs a tool with a mocked transport", async function (assert) {
      const mock = makeMock([
        async () => makeToolCallBody([{id: "call_1", name: "add", arguments: {a: 5, b: 5}}]),
        async () => makeBody("5 + 5 = 10"),
      ]);

      const modelBuilder = new api.ModelBuilder();
      modelBuilder.setTransportStrategy(mock);

      const paramsBuilder = new api.ToolObjectParamsBuilder();
      paramsBuilder.addProperty(true, "a", "number", "First number.");
      paramsBuilder.addProperty(true, "b", "number", "Second number.");

      const toolBuilder = new api.ToolBuilder();
      toolBuilder.setName("add");
      toolBuilder.setDescription("Add two numbers.");
      toolBuilder.setParams(paramsBuilder.build());
      toolBuilder.setExecute(async (args) => String(args.a + args.b));

      const agentBuilder = new api.AgentBuilder();
      agentBuilder.setModel(modelBuilder.build());
      agentBuilder.addTool(toolBuilder.build());
      const agent = agentBuilder.build();

      const turn = agent.send("What is 5 + 5?");
      const log = await turn.getCompleteLog();

      assert.strictEqual(mock.calls.length, 2);
      assert.ok(log.some((x) => x.getType() === api.TurnResponseType.TOOL_CALL));
      const last = log[log.length - 1];
      assert.strictEqual(last.getType(), api.TurnResponseType.CHAT);
      assert.strictEqual(last.getPayload(), "5 + 5 = 10");
      assert.ok(mock.calls[1].message.includes("10"));
    });

    QUnit.test("helper strategies stop a weak-model lookup loop", async function (assert) {
      const repeated = [{id: "call_1", name: "read", arguments: {q: "same"}}];
      const mock = makeMock([
        async () => makeToolCallBody(repeated),
        async () => makeToolCallBody([{id: "call_2", name: "read", arguments: {q: "same"}}]),
        async () => makeToolCallBody([{id: "call_3", name: "read", arguments: {q: "same"}}]),
        async () => makeBody("summary of attempts"),
      ]);

      const modelBuilder = new api.ModelBuilder();
      modelBuilder.setTransportStrategy(mock);
      const model = modelBuilder.build();

      let executions = 0;
      const toolBuilder = new api.ToolBuilder();
      toolBuilder.setName("read");
      toolBuilder.setDescription("Read something.");
      toolBuilder.setReadOnly(true);
      toolBuilder.setExecute(async () => {
        executions += 1;
        return "the value";
      });

      const agentBuilder = new api.AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(toolBuilder.build());
      new api.HelperStore(agentBuilder).addRepeatedLookup();
      const agent = agentBuilder.build();

      const turn = agent.send("Look it up.");
      await turn.getCompleteLog();
      assert.strictEqual(executions, 1, "the repeated lookups never ran");
      assert.ok(turn.isCheckpoint(), "two skips ended the turn as a checkpoint");
    });

    QUnit.test("mcp client lists and calls a tool with a mock", async function (assert) {
      const mock = makeMcpMock({
        "initialize": makeInitializeReply("session-1"),
        "tools/list": () => ({
          tools: [{
            name: "query",
            description: "Run a SQL query.",
            inputSchema: {
              type: "object",
              properties: {sql_query: {type: "string"}},
              required: ["sql_query"],
            },
          }],
        }),
        "tools/call": () => makeToolResult("1 row"),
      });

      const clientBuilder = new api.McpClientBuilder();
      clientBuilder.setEndpoint("https://example.com/mcp");
      clientBuilder.setTransportStrategy(mock);
      const client = clientBuilder.build();

      await client.connect();
      assert.strictEqual(client.getIsConnected(), true);

      const definitions = await client.listTools();
      assert.deepEqual(definitions.map((x) => x.getName()), ["query"]);
      assert.ok(definitions[0] instanceof api.McpToolDefinition);

      const tools = await client.buildTools();
      assert.strictEqual(tools.length, 1);
      assert.ok(tools[0] instanceof api.Tool);
      assert.strictEqual(await client.callTool("query", {sql_query: "SELECT 1"}), "1 row");
    });

    QUnit.test("stateless mcp client lists and calls a tool with a mock", async function (assert) {
      const mock = makeMcpMock({
        "tools/list": () => ({
          tools: [{name: "query", inputSchema: {type: "object", properties: {}}}],
        }),
        "tools/call": () => makeToolResult("1 row"),
      });

      const clientBuilder = new api.McpClientBuilder();
      clientBuilder.setEndpoint("https://example.com/mcp");
      clientBuilder.setProtocolVersion("2026-07-28");
      clientBuilder.setTransportStrategy(mock);
      const client = clientBuilder.build();

      await client.connect();
      assert.strictEqual(client.getProtocolVersion().getValue(), "2026-07-28");
      assert.deepEqual((await client.listTools()).map((x) => x.getName()), ["query"]);
      assert.strictEqual(await client.callTool("query", {}), "1 row");
      assert.deepEqual(mock.calls.map((x) => x.key), ["tools/list", "tools/call"]);
      assert.strictEqual(mock.calls[1].headers["Mcp-Method"], "tools/call");
    });
  });
}

export {buildBundleTests};
