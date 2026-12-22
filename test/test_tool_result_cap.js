/**
 * Tests for the agent's cap on tool result length.
 *
 * @license BSD, see LICENSE.md.
 */

import {AgentBuilder, ToolBuilder} from "gai";
import {
  makeMock,
  makeModel,
  makeToolCallBody,
} from "test_helpers";

/**
 * Body for a plain assistant reply.
 *
 * @param {string} content The reply text.
 * @return {string} The JSON body.
 */
function replyBody(content) {
  return JSON.stringify({choices: [{message: {role: "assistant", content}}]});
}

/**
 * Make a tool whose execute returns a fixed string.
 *
 * @param {string} name Name of the tool.
 * @param {string|function(): string} result Result text or a function producing it.
 * @return {Object} The built tool.
 */
function makeEchoTool(name, result) {
  const builder = new ToolBuilder();
  builder.setName(name);
  builder.setDescription("Returns a canned string.");
  builder.setExecute(async () => (typeof result === "function" ? result() : result));
  return builder.build();
}

/**
 * Build a mocked transport that answers with one tool call then a plain reply.
 *
 * @param {string} tool The name of the tool to call.
 * @param {function(): Promise<string>} reply The reply factory for the second call.
 * @return {Array<function(): Promise<string>>} The scripted replies.
 */
function toolCallThen(tool, reply) {
  return [
    async () => makeToolCallBody([{id: "call_1", name: tool, arguments: {}}]),
    reply,
  ];
}

/**
 * Build a real model over a scripted mocked transport.
 *
 * @param {Array<function(): Promise<string>>} replies Scripted replies.
 * @return {Object} The model.
 */
function makeScriptedModel(replies) {
  return makeModel(makeMock(replies));
}

/**
 * Register the tool result cap tests with QUnit.
 */
function buildToolResultCapTests() {
  QUnit.module("Tool result cap", function () {
    QUnit.test("no cap by default: long results pass through", async function (assert) {
      const long = "x".repeat(1000);
      const model = makeScriptedModel(toolCallThen("echo", async () => replyBody("done")));
      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(makeEchoTool("echo", long));
      const agent = agentBuilder.build();
      const log = await agent.send("go").getCompleteLog();
      const toolCall = log.find((x) => x.getType() === "toolCall");
      const payload = JSON.parse(toolCall.getPayload());
      assert.strictEqual(payload.result, long);
      assert.strictEqual(agent.getMaxToolResultChars().getIsPresent(), false);
    });

    QUnit.test("a long result is truncated with a marker", async function (assert) {
      const model = makeScriptedModel(toolCallThen("echo", async () => replyBody("done")));
      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(makeEchoTool("echo", "a".repeat(100)));
      agentBuilder.setMaxToolResultChars(10);
      const agent = agentBuilder.build();
      const log = await agent.send("go").getCompleteLog();
      const toolCall = log.find((x) => x.getType() === "toolCall");
      const payload = JSON.parse(toolCall.getPayload());
      assert.strictEqual(
        payload.result,
        "aaaaaaaaaa\n... (truncated, 90 of 100 characters omitted)");
    });

    QUnit.test("a result at exactly the cap is not truncated", async function (assert) {
      const text = "b".repeat(50);
      const model = makeScriptedModel(toolCallThen("echo", async () => replyBody("done")));
      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(makeEchoTool("echo", text));
      agentBuilder.setMaxToolResultChars(50);
      const agent = agentBuilder.build();
      const log = await agent.send("go").getCompleteLog();
      const toolCall = log.find((x) => x.getType() === "toolCall");
      const payload = JSON.parse(toolCall.getPayload());
      assert.strictEqual(payload.result, text);
    });

    QUnit.test("astral characters are never split and count as one", async function (assert) {
      const smiley = "\u{1F642}";
      const model = makeScriptedModel(toolCallThen("echo", async () => replyBody("done")));
      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(makeEchoTool("echo", smiley.repeat(50)));
      agentBuilder.setMaxToolResultChars(10);
      const agent = agentBuilder.build();
      const log = await agent.send("go").getCompleteLog();
      const toolCall = log.find((x) => x.getType() === "toolCall");
      const payload = JSON.parse(toolCall.getPayload());
      assert.strictEqual(
        payload.result,
        smiley.repeat(10) + "\n... (truncated, 40 of 50 characters omitted)");
    });

    QUnit.test("onError output is truncated too", async function (assert) {
      const builder = new ToolBuilder();
      builder.setName("boom");
      builder.setDescription("Always fails with a long message.");
      builder.setExecute(async () => {
        throw new Error("short");
      });
      builder.setOnError(() => "e".repeat(200));
      const tool = builder.build();
      const model = makeScriptedModel(toolCallThen("boom", async () => replyBody("done")));
      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(tool);
      agentBuilder.setMaxToolResultChars(25);
      const agent = agentBuilder.build();
      const log = await agent.send("go").getCompleteLog();
      const toolCall = log.find((x) => x.getType() === "toolCall");
      const payload = JSON.parse(toolCall.getPayload());
      assert.true(payload.error);
      assert.strictEqual(
        payload.result,
        "e".repeat(25) + "\n... (truncated, 175 of 200 characters omitted)");
    });

    QUnit.test("built-in error text is truncated too", async function (assert) {
      const model = makeScriptedModel(toolCallThen("missing", async () => replyBody("done")));
      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(makeEchoTool("echo", "ok"));
      agentBuilder.setMaxToolResultChars(5);
      const agent = agentBuilder.build();
      const log = await agent.send("go").getCompleteLog();
      const toolCall = log.find((x) => x.getType() === "toolCall");
      const payload = JSON.parse(toolCall.getPayload());
      const errorText = JSON.stringify({
        success: false,
        error: "Unknown tool: missing. Available tools: echo.",
      });
      const expected = errorText.slice(0, 5) +
        `\n... (truncated, ${errorText.length - 5} of ${errorText.length} characters omitted)`;
      assert.true(payload.error);
      assert.strictEqual(payload.result, expected);
    });

    QUnit.test("the stored history carries the truncated text", async function (assert) {
      const model = makeScriptedModel(toolCallThen("echo", async () => replyBody("done")));
      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(makeEchoTool("echo", "z".repeat(100)));
      agentBuilder.setMaxToolResultChars(10);
      const agent = agentBuilder.build();
      await agent.send("go").getCompleteLog();
      const toolMessage = model.getHistory().find((x) => x.role === "tool");
      assert.strictEqual(
        toolMessage.content,
        "zzzzzzzzzz\n... (truncated, 90 of 100 characters omitted)");
    });

    QUnit.test("validation and clearing", function (assert) {
      const builder = new AgentBuilder();
      assert.throws(() => builder.setMaxToolResultChars(0), /Max tool result chars/);
      assert.throws(() => builder.setMaxToolResultChars(1.5), /Max tool result chars/);
      assert.throws(() => builder.setMaxToolResultChars("10"), /Max tool result chars/);
      assert.throws(() => builder.setMaxToolResultChars(-1), /Max tool result chars/);
      assert.strictEqual(builder.getMaxToolResultChars().getIsPresent(), false);
      builder.setMaxToolResultChars(100);
      assert.strictEqual(builder.getMaxToolResultChars().getValue(), 100);
      builder.setModel(makeScriptedModel([async () => replyBody("x")]));
      const agent = builder.build();
      assert.strictEqual(agent.getMaxToolResultChars().getValue(), 100);
      builder.clearMaxToolResultChars();
      assert.strictEqual(builder.getMaxToolResultChars().getIsPresent(), false);
    });
  });
}

export {buildToolResultCapTests};
