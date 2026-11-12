/**
 * Tests for the minimal Agent.
 *
 * @license BSD, see LICENSE.md.
 */

import {Agent, AgentBuilder, ToolBuilder, TurnResponseType} from "gai";
import {AgentLimits, AgentTurnResponse, TurnSettler} from "../js/agent.js";
import {
  makeBody,
  makeKalkerTool,
  makeMock,
  makeMockModel,
  makeModel,
  makeToolCallBody,
  getRejection,
  tick,
} from "test_helpers";

/**
 * Build an agent over a model.
 *
 * @param {Object} model Model or mock model.
 * @return {Agent} Built agent.
 */
function makeAgent(model) {
  const builder = new AgentBuilder();
  builder.setModel(model);
  return builder.build();
}

/**
 * Build an agent with the given tools.
 *
 * @param {Object} model Model or mock model.
 * @param {Array<Tool>} tools Tools to add.
 * @return {Agent} Built agent.
 */
function makeToolAgent(model, tools) {
  const builder = new AgentBuilder();
  builder.setModel(model);
  tools.forEach((x) => builder.addTool(x));
  return builder.build();
}

/**
 * Make a tool which records its arguments and returns "done".
 *
 * @param {string} name Tool name.
 * @param {Array<Object>} seen Array receiving each call's arguments.
 * @return {Tool} The tool.
 */
function makeRecordingTool(name, seen) {
  const builder = new ToolBuilder();
  builder.setName(name);
  builder.setDescription("Records calls.");
  builder.setExecute(async (args) => {
    seen.push(args);
    return "done";
  });
  return builder.build();
}

/** Reply asking for the calculate tool with 5 + 5. */
const ASK_CALCULATE = {toolCalls: [{id: "call_1", name: "calculate", arguments: {
  expression: "5 + 5",
}}]};

/**
 * Register the Agent tests with QUnit.
 */
function buildAgentTests() {
  QUnit.module("Agent", function () {
    QUnit.test("spec example runs with mocked model", async function (assert) {
      const model = makeMockModel([{content: "5 + 5 = 10"}]);

      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      const agent = agentBuilder.build();
      const turn = agent.send("What is 5 + 5?");
      const log = await turn.getCompleteLog();

      assert.deepEqual(model.calls, ["What is 5 + 5?"]);
      assert.strictEqual(turn.getUserMessage(), "What is 5 + 5?");
      assert.strictEqual(typeof turn.getChatId(), "number");
      assert.strictEqual(log.length, 1);
      assert.strictEqual(log[0].getType(), TurnResponseType.CHAT);
      assert.strictEqual(log[0].getPayload(), "5 + 5 = 10");
      assert.strictEqual(agent.getModel(), model);
    });

    QUnit.test("reasoning comes before chat when present", async function (assert) {
      const agent = makeAgent(makeMockModel([{content: "10", reasoning: "Add them."}]));
      const log = await agent.send("What is 5 + 5?").getCompleteLog();
      assert.deepEqual(log.map((x) => x.getType()), ["reasoning", "chat"]);
      assert.deepEqual(log.map((x) => x.getPayload()), ["Add them.", "10"]);
    });

    QUnit.test("responses fill in after send", async function (assert) {
      const agent = makeAgent(makeMockModel([{content: "10"}]));
      const turn = agent.send("What is 5 + 5?");
      const early = turn.getResponses();
      assert.strictEqual(early.length, 0);
      assert.ok(Object.isFrozen(early));

      await turn.getCompleteLog();
      assert.strictEqual(turn.getResponses().length, 1);
      assert.strictEqual(early.length, 0);
    });

    QUnit.test("model failure rejects the log", async function (assert) {
      const error = new Error("model down");
      const agent = makeAgent(makeMockModel([error]));
      const turn = agent.send("hello");
      assert.strictEqual(await getRejection(turn.getCompleteLog()), error);
      assert.strictEqual(turn.getResponses().length, 0);
    });

    QUnit.test("unobserved failing turn is not an unhandled rejection", async function (assert) {
      let unhandled = false;
      const handler = () => {
        unhandled = true;
      };
      window.addEventListener("unhandledrejection", handler);
      makeAgent(makeMockModel([new Error("nope")])).send("hello");
      await tick();
      await tick();
      window.removeEventListener("unhandledrejection", handler);
      assert.notOk(unhandled);
    });

    QUnit.test("synchronous model failure rejects the log", async function (assert) {
      const error = new Error("sync boom");
      const model = {
        _sendConversation: () => {
          throw error;
        },
      };
      const turn = makeAgent(model).send("hello");
      assert.strictEqual(await getRejection(turn.getCompleteLog()), error);
    });

    QUnit.test("builder validates the model", function (assert) {
      assert.throws(() => new AgentBuilder().setModel({sendMessage: () => null}));
      const builder = new AgentBuilder();
      assert.throws(() => builder.setModel(null));
      assert.throws(() => builder.setModel("model"));
      assert.throws(() => builder.setModel({}));
      assert.throws(() => builder.build(), /Model must be set\./);
    });

    QUnit.test("send validates the message", function (assert) {
      const agent = makeAgent(makeMockModel([{content: "x"}]));
      assert.throws(() => agent.send(""));
      assert.throws(() => agent.send(5));
    });

    QUnit.test("agent is frozen", function (assert) {
      assert.ok(Object.isFrozen(makeAgent(makeMockModel([{content: "x"}]))));
    });

    QUnit.test("chat ids differ between sends", async function (assert) {
      const agent = makeAgent(makeMockModel([{content: "x"}]));
      const first = agent.send("one");
      const second = agent.send("two");
      await Promise.all([first.getCompleteLog(), second.getCompleteLog()]);
      assert.notStrictEqual(first.getChatId(), second.getChatId());
    });

    QUnit.test("later builder changes do not affect a built agent", async function (assert) {
      const first = makeMockModel([{content: "first"}]);
      const second = makeMockModel([{content: "second"}]);
      const builder = new AgentBuilder();
      builder.setModel(first);
      const agent = builder.build();
      builder.setModel(second);

      const log = await agent.send("hello").getCompleteLog();
      assert.strictEqual(log[0].getPayload(), "first");
      assert.strictEqual(agent.getModel(), first);
      assert.strictEqual(second.calls.length, 0);
    });

    QUnit.test("works end to end through a real Model", async function (assert) {
      const transport = makeMock(makeBody("5 + 5 = 10", {reasoning: "Add."}));
      const agent = makeAgent(makeModel(transport));
      const log = await agent.send("What is 5 + 5?").getCompleteLog();

      assert.deepEqual(log.map((x) => x.getType()), ["reasoning", "chat"]);
      assert.strictEqual(log[1].getPayload(), "5 + 5 = 10");
      assert.strictEqual(transport.calls.length, 1);
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.messages, [{role: "user", content: "What is 5 + 5?"}]);
      assert.notOk("tools" in body);
      assert.notOk("tool_choice" in body);
    });
  });

  QUnit.module("Agent tools", function () {
    QUnit.test("spec example runs with Kalker and a mocked model", async function (assert) {
      const kalkerTool = makeKalkerTool();
      const model = makeMockModel([ASK_CALCULATE, {content: "5 + 5 = 10"}]);

      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(kalkerTool);

      const agent = agentBuilder.build();
      const turn = agent.send("What is 5 + 5?");
      const log = await turn.getCompleteLog();

      const kalkerJson = "{\"success\":true,\"expression\":\"5 + 5\",\"result\":10}";
      assert.strictEqual(model.conversations.length, 2);
      assert.deepEqual(model.conversations[1].messages, [
        {role: "user", content: "What is 5 + 5?"},
        {role: "assistant", content: null, tool_calls: [{
          id: "call_1",
          type: "function",
          function: {name: "calculate", arguments: "{\"expression\":\"5 + 5\"}"},
        }]},
        {role: "tool", tool_call_id: "call_1", content: kalkerJson},
      ]);
      assert.deepEqual(model.conversations[0].tools, [kalkerTool.getDefinition()]);
      assert.strictEqual(model.conversations[0].toolChoice, null);
      assert.deepEqual(agent.getTools(), [kalkerTool]);

      assert.deepEqual(log.map((x) => x.getType()), ["toolCall", "chat"]);
      assert.deepEqual(JSON.parse(log[0].getPayload()), {
        id: "call_1",
        name: "calculate",
        arguments: {expression: "5 + 5"},
        result: kalkerJson,
        error: false,
      });
      assert.strictEqual(log[1].getPayload(), "5 + 5 = 10");
    });

    QUnit.test("reasoning, text and tool call are in order", async function (assert) {
      const model = makeMockModel([
        {content: "Let me check.", reasoning: "Need math.", ...ASK_CALCULATE},
        {content: "10", reasoning: "Done."},
      ]);
      const log = await makeToolAgent(model, [makeKalkerTool()]).send("hi").getCompleteLog();
      assert.deepEqual(
        log.map((x) => x.getType()),
        ["reasoning", "chat", "toolCall", "reasoning", "chat"],
      );
      assert.strictEqual(log[1].getPayload(), "Let me check.");
      assert.strictEqual(model.conversations[1].messages[1].content, "Let me check.");
    });

    QUnit.test("tool failure goes to the model with error true", async function (assert) {
      const model = makeMockModel([
        {toolCalls: [{id: "c", name: "calculate", arguments: {expression: "5 / 0"}}]},
        {content: "Cannot divide."},
      ]);
      const log = await makeToolAgent(model, [makeKalkerTool()]).send("hi").getCompleteLog();
      const expected = "{\"success\":false,\"error\":\"Calculation failed: Division by zero\"}";
      assert.strictEqual(model.conversations[1].messages[2].content, expected);
      const payload = JSON.parse(log[0].getPayload());
      assert.strictEqual(payload.error, true);
      assert.strictEqual(payload.result, expected);
    });

    QUnit.test("unknown tool is reported and not run", async function (assert) {
      const seen = [];
      const model = makeMockModel([
        {toolCalls: [{id: "c", name: "nope", arguments: {}}]},
        {content: "Sorry."},
      ]);
      const agent = makeToolAgent(model, [makeRecordingTool("a", seen), makeKalkerTool()]);
      const log = await agent.send("hi").getCompleteLog();
      assert.deepEqual(JSON.parse(model.conversations[1].messages[2].content), {
        success: false,
        error: "Unknown tool: nope. Available tools: a, calculate.",
      });
      assert.strictEqual(JSON.parse(log[0].getPayload()).error, true);
      assert.deepEqual(seen, []);
    });

    QUnit.test("malformed arguments are replayed as an empty object", async function (assert) {
      const seen = [];
      const model = makeMockModel([
        {toolCalls: [{id: "c", name: "a", arguments: "{not json"}]},
        {content: "Sorry."},
      ]);
      const log = await makeToolAgent(model, [makeRecordingTool("a", seen)])
        .send("hi").getCompleteLog();
      const messages = model.conversations[1].messages;
      assert.strictEqual(messages[1].tool_calls[0].function.arguments, "{}");
      const result = JSON.parse(messages[2].content);
      assert.strictEqual(result.success, false);
      assert.ok(result.error.startsWith("Invalid JSON arguments for tool a: "));
      const payload = JSON.parse(log[0].getPayload());
      assert.strictEqual(payload.arguments, "{not json");
      assert.strictEqual(payload.error, true);
      assert.deepEqual(seen, []);
    });

    QUnit.test("array arguments are rejected", async function (assert) {
      const seen = [];
      const model = makeMockModel([
        {toolCalls: [{id: "c", name: "a", arguments: "[1]"}]},
        {content: "Sorry."},
      ]);
      const log = await makeToolAgent(model, [makeRecordingTool("a", seen)])
        .send("hi").getCompleteLog();
      const result = JSON.parse(model.conversations[1].messages[2].content);
      assert.strictEqual(
        result.error,
        "Invalid JSON arguments for tool a: expected a JSON object.",
      );
      assert.deepEqual(JSON.parse(log[0].getPayload()).arguments, [1]);
      assert.deepEqual(seen, []);
    });

    QUnit.test("blank arguments run a no argument tool", async function (assert) {
      const seen = [];
      const model = makeMockModel([
        {toolCalls: [{id: "c", name: "a", arguments: ""}]},
        {content: "Fine."},
      ]);
      const log = await makeToolAgent(model, [makeRecordingTool("a", seen)])
        .send("hi").getCompleteLog();
      assert.deepEqual(seen, [{}]);
      assert.strictEqual(model.conversations[1].messages[2].content, "done");
      assert.strictEqual(JSON.parse(log[0].getPayload()).error, false);
    });

    QUnit.test("two calls in one round run in order", async function (assert) {
      const seen = [];
      const model = makeMockModel([
        {toolCalls: [
          {id: "c1", name: "a", arguments: {n: 1}},
          {id: "c2", name: "a", arguments: {n: 2}},
        ]},
        {content: "Both."},
      ]);
      const log = await makeToolAgent(model, [makeRecordingTool("a", seen)])
        .send("hi").getCompleteLog();
      assert.deepEqual(seen, [{n: 1}, {n: 2}]);
      const messages = model.conversations[1].messages;
      assert.strictEqual(messages[1].tool_calls.length, 2);
      assert.deepEqual(messages.slice(2).map((x) => x.tool_call_id), ["c1", "c2"]);
      assert.deepEqual(log.map((x) => x.getType()), ["toolCall", "toolCall", "chat"]);
    });

    QUnit.test("without tools nothing changes", async function (assert) {
      const model = makeMockModel([{content: "10"}]);
      const log = await makeAgent(model).send("hi").getCompleteLog();
      assert.deepEqual(model.conversations[0].tools, []);
      assert.strictEqual(model.conversations[0].toolChoice, null);
      assert.deepEqual(log.map((x) => x.getType()), ["chat"]);
    });

    QUnit.test("tool calls without tools are unknown tool errors", async function (assert) {
      const model = makeMockModel([ASK_CALCULATE, {content: "Sorry."}]);
      const log = await makeAgent(model).send("hi").getCompleteLog();
      assert.deepEqual(JSON.parse(model.conversations[1].messages[2].content), {
        success: false,
        error: "Unknown tool: calculate. Available tools: .",
      });
      assert.strictEqual(log.length, 2);
    });

    QUnit.test("round cap rejects and keeps responses", async function (assert) {
      const model = makeMockModel([ASK_CALCULATE]);
      const turn = makeToolAgent(model, [makeKalkerTool()]).send("hi");
      const error = await getRejection(turn.getCompleteLog());
      assert.strictEqual(AgentLimits.MAX_ROUNDS, 25);
      assert.strictEqual(model.conversations.length, 25);
      assert.strictEqual(
        error.message,
        "Agent stopped after 25 rounds of tool calls without a final answer.",
      );
      const responses = turn.getResponses();
      assert.strictEqual(responses.length, 25);
      assert.ok(responses.every((x) => x.getType() === "toolCall"));
    });

    QUnit.test("model error in a later round rejects the turn", async function (assert) {
      const error = new Error("down");
      const model = makeMockModel([ASK_CALCULATE, error]);
      const turn = makeToolAgent(model, [makeKalkerTool()]).send("hi");
      assert.strictEqual(await getRejection(turn.getCompleteLog()), error);
      assert.strictEqual(turn.getResponses().length, 1);
    });

    QUnit.test("addTool validates", function (assert) {
      const builder = new AgentBuilder();
      assert.throws(() => builder.addTool({}), /Tool/);
      assert.throws(() => builder.addTool(null), /Tool/);
      builder.addTool(makeKalkerTool());
      assert.throws(() => builder.addTool(makeKalkerTool()), /already added/);
      assert.strictEqual(builder.getTools().length, 1);
      assert.ok(Object.isFrozen(builder.getTools()));
    });

    QUnit.test("later addTool does not affect a built agent", async function (assert) {
      const model = makeMockModel([{content: "x"}]);
      const builder = new AgentBuilder();
      builder.setModel(model);
      const agent = builder.build();
      builder.addTool(makeKalkerTool());
      await agent.send("hi").getCompleteLog();
      assert.deepEqual(agent.getTools(), []);
      assert.deepEqual(model.conversations[0].tools, []);
    });

    QUnit.test("sends do not share history", async function (assert) {
      const model = makeMockModel([ASK_CALCULATE, {content: "10"}, {content: "again"}]);
      const agent = makeToolAgent(model, [makeKalkerTool()]);
      await agent.send("one").getCompleteLog();
      await agent.send("two").getCompleteLog();
      assert.deepEqual(model.conversations[2].messages, [{role: "user", content: "two"}]);
    });

    QUnit.test("works end to end through a real Model", async function (assert) {
      const kalkerTool = makeKalkerTool();
      const transport = makeMock([
        async () => makeToolCallBody([
          {id: "call_1", name: "calculate", arguments: {expression: "5 + 5"}},
        ]),
        async () => makeBody("5 + 5 = 10"),
      ]);
      let responses = 0;
      const model = makeModel(transport, (b) => b.setOnResponse(() => {
        responses += 1;
      }));
      const log = await makeToolAgent(model, [kalkerTool]).send("What is 5 + 5?")
        .getCompleteLog();

      assert.strictEqual(transport.calls.length, 2);
      const first = JSON.parse(transport.calls[0].message);
      assert.deepEqual(first.messages, [{role: "user", content: "What is 5 + 5?"}]);
      assert.deepEqual(first.tools, [JSON.parse(JSON.stringify(kalkerTool.getDefinition()))]);
      assert.notOk("tool_choice" in first);

      const second = JSON.parse(transport.calls[1].message);
      assert.strictEqual(second.messages.length, 3);
      assert.strictEqual(second.messages[1].role, "assistant");
      assert.strictEqual(second.messages[1].content, null);
      assert.strictEqual(second.messages[1].tool_calls[0].id, "call_1");
      assert.strictEqual(second.messages[2].role, "tool");
      assert.strictEqual(second.messages[2].tool_call_id, "call_1");
      assert.strictEqual(JSON.parse(second.messages[2].content).result, 10);

      assert.deepEqual(log.map((x) => x.getType()), ["toolCall", "chat"]);
      assert.strictEqual(log[1].getPayload(), "5 + 5 = 10");
      assert.strictEqual(responses, 2);
    });

    QUnit.test("turn settler runs rounds until resolveState says settled", async function (assert) {
      const outcome = new AgentTurnResponse(null, "text", Object.freeze([]), null);
      let executed = 0;
      const seen = [];
      const settler = new TurnSettler(
        async () => {
          executed += 1;
          return outcome;
        },
        () => {
          seen.push([settler.getRounds(), settler.getLatestResponse()]);
          return settler.getRounds() === 3;
        },
      );

      assert.strictEqual(settler.getRounds(), 0);
      assert.strictEqual(settler.getLatestResponse(), null);
      assert.notOk(settler.getSettled());
      await settler.settle();

      assert.strictEqual(executed, 3);
      assert.strictEqual(settler.getRounds(), 3);
      assert.ok(settler.getSettled());
      assert.strictEqual(settler.getLatestResponse(), outcome);
      assert.deepEqual(seen.map((x) => x[0]), [1, 2, 3]);
    });
  });
}

export {buildAgentTests};
