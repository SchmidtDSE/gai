/**
 * Tests for the minimal Agent.
 *
 * @license BSD, see LICENSE.md.
 */

import {Agent, AgentBuilder, ToolBuilder, TurnResponseType} from "gai";
import {Optional, makeEmpty, makeOptionalOf} from "../js/support.js";
import {AgentTurnResponseBuilder, RoundPlan, TurnSettler} from "../js/agent.js";
import {
  makeAsk,
  makeBody,
  makeEventAgent,
  makeFakeTimer,
  makeHistorySurface,
  makeKalkerTool,
  makeMock,
  makeMockModel,
  makeRecordingTool,
  makeSlowTool,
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
 * Build a real model over a mocked transport with scripted reply bodies.
 *
 * @param {Array<string>} bodies Bodies, one per call (the last repeats).
 * @return {Object} The model.
 */
function makeScriptedModel(bodies) {
  return makeModel(makeMock(bodies.map((body) => async () => body)));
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
        ...makeHistorySurface(),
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
      assert.strictEqual(model.conversations[0].toolChoice, "auto");
      assert.deepEqual(agent.getTools(), [kalkerTool]);

      assert.deepEqual(log.map((x) => x.getType()), ["toolCall", "chat"]);
      assert.deepEqual(JSON.parse(log[0].getPayload()), {
        id: "call_1",
        name: "calculate",
        arguments: {expression: "5 + 5"},
        result: kalkerJson,
        error: false,
        fromHelper: false,
      });
      assert.strictEqual(log[1].getPayload(), "5 + 5 = 10");
    });

    QUnit.test("reasoning, tool call and chat are in order", async function (assert) {
      const model = makeMockModel([
        {content: "Let me check.", reasoning: "Need math.", ...ASK_CALCULATE},
        {content: "10", reasoning: "Done."},
      ]);
      const log = await makeToolAgent(model, [makeKalkerTool()]).send("hi").getCompleteLog();
      assert.deepEqual(
        log.map((x) => x.getType()),
        ["reasoning", "toolCall", "reasoning", "chat"],
      );
      assert.strictEqual(log[3].getPayload(), "10");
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
      assert.strictEqual(first.tool_choice, "auto");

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
      const outcomeBuilder = new AgentTurnResponseBuilder();
      outcomeBuilder.setContent("text");
      outcomeBuilder.setPlan(new RoundPlan(null, false));
      const outcome = outcomeBuilder.build();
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
      assert.strictEqual(settler.getLatestResponse().getIsPresent(), false);
      assert.notOk(settler.getSettled());
      await settler.settle();

      assert.strictEqual(executed, 3);
      assert.strictEqual(settler.getRounds(), 3);
      assert.ok(settler.getSettled());
      assert.strictEqual(settler.getLatestResponse().getValue(), outcome);
      assert.deepEqual(seen.map((x) => x[0]), [1, 2, 3]);
    });
  });

  QUnit.module("Agent turn max tools", function () {
    /**
     * Build an agent with a limit and the recording tool a.
     *
     * @param {Object} model Mock model.
     * @param {Array<string>} seen Array receiving the arguments of each run.
     * @param {number|null} max Turn max tools or null for none.
     * @return {Object} Event agent fields.
     */
    const makeLimited = (model, seen, max) => {
      return makeEventAgent(model, [makeRecordingTool("a", seen)], (b) => {
        if (max !== null) {
          b.setTurnMaxTools(max);
        }
      });
    };
    const ASK_A = makeAsk([["a", {n: 1}]]);

    QUnit.test("reaching the max makes a final round and resolves", async function (assert) {
      const seen = [];
      const model = makeMockModel([ASK_A, ASK_A, {content: "Summary."}]);
      const {agent, events} = makeLimited(model, seen, 2);
      const turn = agent.send("hi");
      const log = await turn.getCompleteLog();

      assert.deepEqual(log.map((x) => x.getType()), ["toolCall", "toolCall", "chat"]);
      assert.strictEqual(log[2].getPayload(), "Summary.");
      assert.deepEqual(model.toolChoices, ["auto", "auto", "none"]);
      assert.strictEqual(model.conversations[2].tools.length, 1);
      assert.strictEqual(seen.length, 2);
      assert.ok(turn.isCheckpoint());
      assert.deepEqual(events.slice(-2), ["response", "checkpoint"]);
    });

    QUnit.test("wrap-up message is sent in the final round only and not logged", async function (
      assert,
    ) {
      const model = makeMockModel([ASK_A, ASK_A, {content: "Summary."}]);
      const {agent} = makeLimited(model, [], 2);
      const turn = agent.send("hi");
      const log = await turn.getCompleteLog();

      const wrapUp = "You have reached the tool call limit for this turn after 2 tool calls. " +
        "Summarize for the user what you have done so far, the key findings, and what remains " +
        "to be done.";
      const [first, second, final] = model.conversations.map((x) => x.messages);
      assert.strictEqual(first.length, 1);
      assert.strictEqual(second.length, 3);
      assert.strictEqual(final.length, 6);
      assert.deepEqual(final[5], {role: "user", content: wrapUp});
      assert.notOk(first.concat(second).some((x) => x.content === wrapUp));
      assert.notOk(turn.getResponses().concat(log).some((x) => x.getPayload() === wrapUp));
      assert.strictEqual(log.length, 3);
    });

    QUnit.test("isCheckpoint is false for a normal answer", async function (assert) {
      const model = makeMockModel([ASK_A, {content: "Done."}]);
      const turn = makeLimited(model, [], 5).agent.send("hi");
      await turn.getCompleteLog();
      assert.notOk(turn.isCheckpoint());
      assert.deepEqual(model.toolChoices, ["auto", "auto"]);
    });

    QUnit.test("isCheckpoint is false without a limit, on cancel and on error", async function (
      assert,
    ) {
      const plain = makeMockModel([{content: "x"}]);
      const plainTurn = makeLimited(plain, [], null).agent.send("hi");
      await plainTurn.getCompleteLog();
      assert.notOk(plainTurn.isCheckpoint());

      const held = makeMockModel([{hold: true}]);
      const cancelTurn = makeLimited(held, [], 1).agent.send("hi");
      await tick();
      cancelTurn.cancel();
      await getRejection(cancelTurn.getCompleteLog());
      assert.notOk(cancelTurn.isCheckpoint());

      const failing = makeMockModel([ASK_A, new Error("down")]);
      const errorTurn = makeLimited(failing, [], 1).agent.send("hi");
      await getRejection(errorTurn.getCompleteLog());
      assert.notOk(errorTurn.isCheckpoint());
    });

    QUnit.test("extra calls in a round get the limit error without running", async function (
      assert,
    ) {
      const seen = [];
      const model = makeMockModel([
        makeAsk([["a", {n: 1}], ["a", {n: 2}], ["a", {n: 3}]]),
        {content: "Summary."},
      ]);
      const turn = makeLimited(model, seen, 2).agent.send("hi");
      const log = await turn.getCompleteLog();

      assert.deepEqual(seen, [{n: 1}, {n: 2}]);
      const entries = log.slice(0, 3).map((x) => JSON.parse(x.getPayload()));
      assert.deepEqual(entries.map((x) => x.error), [false, false, true]);
      assert.deepEqual(JSON.parse(entries[2].result), {
        success: false,
        error: "Tool call limit reached for this turn.",
      });
      const messages = model.conversations[1].messages;
      assert.deepEqual(
        messages.filter((x) => x.role === "tool").map((x) => x.tool_call_id),
        ["call_1", "call_2", "call_3"],
      );
      assert.strictEqual(model.toolChoices[1], "none");
      assert.ok(turn.isCheckpoint());
    });

    QUnit.test("unknown and malformed calls count toward the limit", async function (assert) {
      const model = makeMockModel([makeAsk([["nope", {}], ["a", "{bad"]]), {content: "Summary."}]);
      const turn = makeLimited(model, [], 2).agent.send("hi");
      await turn.getCompleteLog();
      assert.strictEqual(model.toolChoices[1], "none");
      assert.ok(turn.isCheckpoint());
      assert.ok(model.conversations[1].messages[2].content.includes("Unknown tool"));
    });

    QUnit.test("a model which ignores none rejects with the stop error", async function (assert) {
      const seen = [];
      const model = makeMockModel([ASK_A, ASK_A, {content: "Still going.", ...ASK_A}]);
      const {agent, events} = makeLimited(model, seen, 2);
      const turn = agent.send("hi");
      const error = await getRejection(turn.getCompleteLog());

      assert.strictEqual(error.message, "Agent stopped after 2 tool calls without a final answer.");
      assert.strictEqual(turn.getError().getValue(), error);
      assert.deepEqual(
        turn.getResponses().map((x) => x.getType()),
        ["toolCall", "toolCall"],
      );
      assert.strictEqual(model.conversations.length, 3);
      assert.strictEqual(seen.length, 2);
      assert.notOk(turn.isCheckpoint());
      assert.strictEqual(events.filter((x) => x === "error").length, 1);
      assert.notOk(events.includes("response"));
    });

    QUnit.test("no max means no limit", async function (assert) {
      const replies = Array(30).fill(ASK_A).concat([{content: "Done."}]);
      const model = makeMockModel(replies);
      const turn = makeLimited(model, [], null).agent.send("hi");
      const log = await turn.getCompleteLog();
      assert.strictEqual(model.conversations.length, 31);
      assert.strictEqual(log.length, 31);
      assert.notOk(model.toolChoices.includes("none"));
      assert.notOk(turn.isCheckpoint());
    });

    QUnit.test("clearTurnMaxTools removes the limit", async function (assert) {
      const model = makeMockModel([ASK_A, ASK_A, {content: "Done."}]);
      const builder = new AgentBuilder();
      builder.setModel(model);
      builder.addTool(makeRecordingTool("a", []));
      builder.setTurnMaxTools(1);
      builder.clearTurnMaxTools();
      const turn = builder.build().send("hi");
      await turn.getCompleteLog();
      assert.deepEqual(model.toolChoices, ["auto", "auto", "auto"]);
      assert.notOk(turn.isCheckpoint());
    });

    QUnit.test("the count starts again for each turn", async function (assert) {
      const model = makeMockModel([
        ASK_A, {content: "One."},
        ASK_A, {content: "Two."},
      ]);
      const agent = makeLimited(model, [], 2).agent;
      await agent.send("one").getCompleteLog();
      const turn = agent.send("two");
      await turn.getCompleteLog();
      assert.deepEqual(model.toolChoices, ["auto", "auto", "auto", "auto"]);
      assert.notOk(turn.isCheckpoint());
    });
  });

  QUnit.module("Agent tool choice", function () {
    const ASK_CALC = makeAsk([["calculate", {expression: "1 + 1"}]]);

    /**
     * Run a turn and return the tool choice of each model call.
     *
     * @param {string|null} choice Tool choice to set or null to leave the default.
     * @param {Array<Object>} replies Mock replies.
     * @param {Array<Tool>} tools Tools to add.
     * @return {Promise<Array<string|null>>} Choices in call order.
     */
    const runChoices = async (choice, replies, tools) => {
      const model = makeMockModel(replies);
      const builder = new AgentBuilder();
      builder.setModel(model);
      tools.forEach((x) => builder.addTool(x));
      if (choice !== null) {
        builder.setToolChoice(choice);
      }
      await builder.build().send("hi").getCompleteLog();
      return model.toolChoices;
    };

    QUnit.test("required applies to the first round only", async function (assert) {
      const choices = await runChoices(
        "required",
        [ASK_CALC, ASK_CALC, {content: "2"}],
        [makeKalkerTool()],
      );
      assert.deepEqual(choices, ["required", "auto", "auto"]);
    });

    QUnit.test("none stays none on every round", async function (assert) {
      const choices = await runChoices("none", [ASK_CALC, {content: "2"}], [makeKalkerTool()]);
      assert.deepEqual(choices, ["none", "none"]);
    });

    QUnit.test("auto is sent explicitly and stays", async function (assert) {
      const explicit = await runChoices("auto", [ASK_CALC, {content: "2"}], [makeKalkerTool()]);
      assert.deepEqual(explicit, ["auto", "auto"]);
      const byDefault = await runChoices(null, [ASK_CALC, {content: "2"}], [makeKalkerTool()]);
      assert.deepEqual(byDefault, ["auto", "auto"]);
    });

    QUnit.test("nothing is sent without tools whatever the choice", async function (assert) {
      for (const choice of ["auto", "required", "none"]) {
        const choices = await runChoices(choice, [{content: "x"}], []);
        assert.deepEqual(choices, [null], choice);
      }
    });

    QUnit.test("the wrap-up round is none even when required", async function (assert) {
      const model = makeMockModel([ASK_CALC, {content: "Summary."}]);
      const builder = new AgentBuilder();
      builder.setModel(model);
      builder.addTool(makeKalkerTool());
      builder.setToolChoice("required");
      builder.setTurnMaxTools(1);
      await builder.build().send("hi").getCompleteLog();
      assert.deepEqual(model.toolChoices, ["required", "none"]);
    });

    QUnit.test("a real Model sends tools and tool_choice for each mode", async function (assert) {
      const kalkerTool = makeKalkerTool();
      for (const choice of ["auto", "required", "none"]) {
        const transport = makeMock(makeBody("2"));
        const builder = new AgentBuilder();
        builder.setModel(makeModel(transport));
        builder.addTool(kalkerTool);
        builder.setToolChoice(choice);
        await builder.build().send("hi").getCompleteLog();
        const body = JSON.parse(transport.calls[0].message);
        assert.strictEqual(body.tool_choice, choice);
        assert.strictEqual(body.tools.length, 1);
      }
    });

    QUnit.test("a real Model sends neither without tools", async function (assert) {
      const transport = makeMock(makeBody("2"));
      const builder = new AgentBuilder();
      builder.setModel(makeModel(transport));
      builder.setToolChoice("required");
      await builder.build().send("hi").getCompleteLog();
      const body = JSON.parse(transport.calls[0].message);
      assert.notOk("tools" in body);
      assert.notOk("tool_choice" in body);
    });

    QUnit.test("an internal failure rejects the turn instead of hanging", async function (assert) {
      const brokenPrompt = {
        getCompleteResponse: async () => "text",
        getReasoning: () => makeEmpty(),
        getToolCalls: () => {
          throw new Error("broken prompt");
        },
        getFinishReason: () => makeOptionalOf("stop"),
        cancel: () => {},
      };
      const model = {...makeHistorySurface(), _sendConversation: () => brokenPrompt};
      const original = console.error;
      console.error = () => {};
      try {
        const error = await getRejection(makeAgent(model).send("hi").getCompleteLog());
        assert.strictEqual(error.message, "broken prompt");
      } finally {
        console.error = original;
      }
    });

    QUnit.test("a model call rejecting with nothing fails the turn", async function (assert) {
      const nothing = null;
      const prompt = {
        getCompleteResponse: () => Promise.reject(nothing),
        getReasoning: () => makeEmpty(),
        getToolCalls: () => [],
        cancel: () => {},
      };
      const model = {...makeHistorySurface(), _sendConversation: () => prompt};
      const turn = makeAgent(model).send("hi");
      const error = await getRejection(turn.getCompleteLog());
      assert.strictEqual(error.message, "The model call failed without an error.");
      assert.strictEqual(turn.getError().getValue(), error);
    });

    QUnit.test("the agent passes the signal of the turn to execute", async function (assert) {
      const signals = [];
      const builder = new ToolBuilder();
      builder.setName("a");
      builder.setDescription("Records signals.");
      builder.setExecute(async (args, signal) => {
        signals.push(signal);
        return "signal ok";
      });
      const model = makeMockModel([makeAsk([["a", {}]]), {content: "done"}]);
      const log = await makeToolAgent(model, [builder.build()]).send("hi").getCompleteLog();

      assert.ok(signals[0] instanceof AbortSignal);
      assert.notOk(signals[0].aborted);
      const messages = model.conversations[1].messages;
      assert.strictEqual(messages[messages.length - 1].content, "signal ok");
      assert.strictEqual(log[log.length - 1].getPayload(), "done");
    });

    QUnit.test("a tool timeout is reported to the model and the turn continues", async function (
      assert,
    ) {
      const timer = makeFakeTimer();
      const builder = new ToolBuilder();
      builder.setName("slowpoke");
      builder.setDescription("Never finishes.");
      builder.setExecute(() => new Promise(() => {}));
      builder.setExecuteTimeout(2);
      builder._setTimer(timer);
      const model = makeMockModel([makeAsk([["slowpoke", {}]]), {content: "recovered"}]);
      const turn = makeToolAgent(model, [builder.build()]).send("hi");
      await tick();
      timer.fireAll();
      const log = await turn.getCompleteLog();

      const entry = JSON.parse(log[0].getPayload());
      assert.ok(entry.error);
      assert.strictEqual(
        JSON.parse(entry.result).error,
        "Tool slowpoke timed out after 2 seconds.",
      );
      assert.strictEqual(log[log.length - 1].getPayload(), "recovered");
      assert.notOk(turn.isCancelled());
      assert.strictEqual(turn.getError().getIsPresent(), false);
    });
  });

  QUnit.module("Agent cancel", function () {
    QUnit.test("cancel before the first microtask makes no model call", async function (assert) {
      const model = makeMockModel([{content: "x"}]);
      const {agent, events} = makeEventAgent(model, []);
      const turn = agent.send("hi");
      turn.cancel();
      const error = await getRejection(turn.getCompleteLog());
      assert.strictEqual(error.name, "AbortError");
      assert.strictEqual(model.conversations.length, 0);
      assert.deepEqual(events, []);
      assert.ok(turn.isCancelled());
    });

    QUnit.test("cancel in the model call cancels the prompt", async function (assert) {
      const model = makeMockModel([{hold: true}]);
      const {agent, events} = makeEventAgent(model, []);
      const turn = agent.send("hi");
      await tick();
      turn.cancel();
      const error = await getRejection(turn.getCompleteLog());
      await tick();

      assert.strictEqual(error.name, "AbortError");
      assert.strictEqual(model.cancelCount, 1);
      assert.deepEqual(events, ["thinkingStart", "thinkingEnd"]);
      assert.ok(turn.isCancelled());
      assert.strictEqual(turn.getError().getIsPresent(), false);
    });

    QUnit.test("a model which ignores cancel still cancels", async function (assert) {
      const model = makeMockModel([{hold: true, ignoreCancel: true}]);
      const {agent, events} = makeEventAgent(model, []);
      const turn = agent.send("hi");
      await tick();
      turn.cancel();
      const error = await getRejection(turn.getCompleteLog());
      assert.strictEqual(error.name, "AbortError");
      assert.deepEqual(events, ["thinkingStart", "thinkingEnd"]);
      model.release();
    });

    QUnit.test("cancel while awaiting approval", async function (assert) {
      const seen = [];
      const model = makeMockModel([makeAsk([["a", {n: 1}], ["a", {n: 2}]]), {content: "x"}]);
      const {agent, requests, events} = makeEventAgent(
        model,
        [makeRecordingTool("a", seen)],
        (b) => b.setAutoApprove(false),
      );
      const turn = agent.send("hi");
      await tick();
      assert.strictEqual(requests.length, 2);
      turn.cancel();
      const error = await getRejection(turn.getCompleteLog());
      await tick();

      assert.strictEqual(error.name, "AbortError");
      assert.deepEqual(seen, []);
      assert.strictEqual(model.conversations.length, 1);
      assert.deepEqual(requests.map((x) => x.getStatus()), ["denied", "denied"]);
      assert.deepEqual(
        events.filter((x) => !x.startsWith("toolProposal") && !x.startsWith("thinking")),
        [],
      );
      assert.strictEqual(turn.getResponses().length, 0);
    });

    QUnit.test("a request cannot be approved after cancel", async function (assert) {
      const seen = [];
      const model = makeMockModel([makeAsk([["a", {n: 1}]]), {content: "x"}]);
      const {agent, requests} = makeEventAgent(
        model,
        [makeRecordingTool("a", seen)],
        (b) => b.setAutoApprove(false),
      );
      const turn = agent.send("hi");
      await tick();
      turn.cancel();
      requests[0].approve();
      await getRejection(turn.getCompleteLog());
      assert.strictEqual(requests[0].getStatus(), "denied");
      assert.deepEqual(seen, []);
    });

    QUnit.test("cancel during a running tool aborts it and skips the rest", async function (
      assert,
    ) {
      const seen = [];
      const releases = [];
      const signals = [];
      const model = makeMockModel([
        makeAsk([["slow", {}], ["slow", {}]]),
        {content: "never"},
      ]);
      const {agent, events} = makeEventAgent(
        model,
        [makeSlowTool("slow", seen, releases, signals)],
      );
      const turn = agent.send("hi");
      await tick();
      assert.deepEqual(seen, ["slow:start"]);
      assert.notOk(signals[0].aborted);

      turn.cancel();
      const error = await getRejection(turn.getCompleteLog());
      await tick();

      assert.strictEqual(error.name, "AbortError");
      assert.ok(signals[0].aborted);
      assert.deepEqual(seen, ["slow:start"]);
      assert.strictEqual(model.conversations.length, 1);
      const responses = turn.getResponses();
      assert.deepEqual(responses.map((x) => x.getType()), ["toolCall"]);
      const entry = JSON.parse(responses[0].getPayload());
      assert.ok(entry.error);
      assert.strictEqual(JSON.parse(entry.result).error, "Request was cancelled.");
      assert.notOk(events.includes("toolResults"));
      assert.notOk(events.includes("checkpoint"));
      releases.forEach((x) => x());
    });

    QUnit.test("cancel after the turn settled does nothing", async function (assert) {
      const model = makeMockModel([{content: "10"}]);
      const {agent} = makeEventAgent(model, []);
      const turn = agent.send("hi");
      const log = await turn.getCompleteLog();
      turn.cancel();
      assert.notOk(turn.isCancelled());
      assert.strictEqual(model.cancelCount, 0);
      assert.strictEqual(turn.getResponses().length, log.length);
    });

    QUnit.test("cancel is idempotent", async function (assert) {
      const model = makeMockModel([{hold: true}]);
      const {agent} = makeEventAgent(model, []);
      const turn = agent.send("hi");
      await tick();
      turn.cancel();
      turn.cancel();
      await getRejection(turn.getCompleteLog());
      turn.cancel();
      assert.strictEqual(model.cancelCount, 1);
      assert.ok(turn.isCancelled());
    });

    QUnit.test("responses so far are kept after a cancel", async function (assert) {
      const model = makeMockModel([
        {reasoning: "Need math.", content: "Let me check.", ...makeAsk([["calculate", {
          expression: "1 + 1",
        }]])},
        {hold: true},
      ]);
      const {agent} = makeEventAgent(model, [makeKalkerTool()]);
      const turn = agent.send("hi");
      await tick();
      turn.cancel();
      await getRejection(turn.getCompleteLog());
      assert.deepEqual(
        turn.getResponses().map((x) => x.getType()),
        ["reasoning", "toolCall"],
      );
    });

    QUnit.test("a turn is not cancelled by default", async function (assert) {
      const {agent} = makeEventAgent(makeMockModel([{content: "x"}]), []);
      const turn = agent.send("hi");
      assert.notOk(turn.isCancelled());
      await turn.getCompleteLog();
      assert.notOk(turn.isCancelled());
    });
  });

  QUnit.module("Agent finish reason", function () {
    QUnit.test("finish_reason length with tool calls rejects", async function (assert) {
      const executions = [];
      const tool = new ToolBuilder();
      tool.setName("echo");
      tool.setDescription("Records calls.");
      tool.setExecute(async () => {
        executions.push(1);
        return "ok";
      });
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "echo", arguments: {}}], finishReason: "length"},
      ]);
      const errors = [];
      const builder = new AgentBuilder();
      builder.setModel(model);
      builder.addTool(tool.build());
      builder.setOnError((turn) => errors.push(turn.getError()));
      const agent = builder.build();
      const error = await getRejection(agent.send("go").getCompleteLog());
      assert.strictEqual(executions.length, 0, "no tool ran");
      assert.strictEqual(errors.length, 1, "onError fired once");
      assert.true(/output limit/.test(error.message));
    });

    QUnit.test("finish_reason length with text marks the answer", async function (assert) {
      const model = makeMockModel([{content: "The answer is cut", finishReason: "length"}]);
      const agent = makeToolAgent(model, []);
      const log = await agent.send("go").getCompleteLog();
      const chat = log.find((x) => x.getType() === "chat");
      assert.strictEqual(
        chat.getPayload(),
        "The answer is cut\n\n*(This answer was cut off at the model's output limit.)*");
    });

    QUnit.test("finish_reason length is recorded with the marker", async function (assert) {
      const model = makeScriptedModel([
        JSON.stringify({
          choices: [{message: {role: "assistant", content: "Cut short"}, finish_reason: "length"}],
        }),
      ]);
      const agent = makeToolAgent(model, []);
      await agent.send("go").getCompleteLog();
      const history = model.getHistory();
      assert.strictEqual(history.length, 2);
      assert.ok(history[1].content.endsWith(
        "*(This answer was cut off at the model's output limit.)*"));
    });

    QUnit.test("a missing finish_reason behaves as before", async function (assert) {
      const body = JSON.stringify({choices: [{message: {role: "assistant", content: "Plain"}}]});
      const model = makeScriptedModel([body]);
      const agent = makeToolAgent(model, []);
      const log = await agent.send("go").getCompleteLog();
      const chat = log.find((x) => x.getType() === "chat");
      assert.strictEqual(chat.getPayload(), "Plain");
    });

    QUnit.test("a length finish on a tool-call response rejects the turn and runs nothing",
      async function (assert) {
        const executed = [];
        const tool = new ToolBuilder();
        tool.setName("echo");
        tool.setDescription("Records calls.");
        tool.setExecute(async () => {
          executed.push(1);
          return "ok";
        });
        const body = JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {id: "call_1", type: "function", function: {name: "echo", arguments: "{\"a\":"}},
              ],
            },
            finish_reason: "length",
          }],
        });
        const model = makeScriptedModel([body]);
        const agent = makeToolAgent(model, [tool.build()]);
        const error = await getRejection(agent.send("go").getCompleteLog());
        assert.strictEqual(executed.length, 0);
        assert.true(/output limit/.test(error.message));
        assert.deepEqual(model.getHistory(), []);
      });
  });
}

export {buildAgentTests};
