/**
 * Tests for the agent loop guards: finish_reason handling and stop-on-fail.
 *
 * @license BSD, see LICENSE.md.
 */

import {AgentBuilder, HelperStore, ToolBuilder} from "gai";
import {
  getRejection,
  makeMock,
  makeMockModel,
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
 * Make a tool that always fails with a long-ish error via onError.
 *
 * @param {string} name Name of the tool.
 * @param {Array<number>} [counter] Optional counter incremented on each execute.
 * @return {Object} The built tool.
 */
function makeFailingTool(name, counter) {
  const builder = new ToolBuilder();
  builder.setName(name);
  builder.setDescription("Always fails.");
  builder.setExecute(async () => {
    if (counter) {
      counter.push(1);
    }
    throw new Error("boom");
  });
  builder.setOnError(() => "it failed");
  return builder.build();
}

/**
 * Body for a tool call reply.
 *
 * @param {string} name Tool name to call.
 * @param {number} [id] Call id number.
 * @return {string} The JSON body.
 */
function toolBody(name, id) {
  return makeToolCallBody([{id: "call_" + (id || 1), name: name, arguments: {}}]);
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

/**
 * Build an agent with the given mock model, tools and builder configuration.
 *
 * @param {Object} model The model to use.
 * @param {Array<Object>} tools The tools to add.
 * @param {function(AgentBuilder): void=} configure Optional builder configuration.
 * @return {Object} The built agent.
 */
function makeAgent(model, tools, configure) {
  const builder = new AgentBuilder();
  builder.setModel(model);
  for (const tool of tools) {
    builder.addTool(tool);
  }
  if (configure) {
    configure(builder);
  }
  return builder.build();
}

/**
 * Register the loop guard tests with QUnit.
 */
function buildLoopGuardsTests() {
  QUnit.module("Loop guards", function () {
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
      const agent = makeAgent(model, [tool.build()], (builder) => {
        builder.setOnError((turn) => errors.push(turn.getError()));
      });
      const error = await getRejection(agent.send("go").getCompleteLog());
      assert.strictEqual(executions.length, 0, "no tool ran");
      assert.strictEqual(errors.length, 1, "onError fired once");
      assert.true(/output limit/.test(error.message));
    });

    QUnit.test("finish_reason length with text marks the answer", async function (assert) {
      const model = makeMockModel([{content: "The answer is cut", finishReason: "length"}]);
      const agent = makeAgent(model, [], null);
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
      const agent = makeAgent(model, [], null);
      await agent.send("go").getCompleteLog();
      const history = model.getHistory();
      assert.strictEqual(history.length, 2);
      assert.ok(history[1].content.endsWith(
        "*(This answer was cut off at the model's output limit.)*"));
    });

    QUnit.test("a missing finish_reason behaves as before", async function (assert) {
      const body = JSON.stringify({choices: [{message: {role: "assistant", content: "Plain"}}]});
      const model = makeScriptedModel([body]);
      const agent = makeAgent(model, [], null);
      const log = await agent.send("go").getCompleteLog();
      const chat = log.find((x) => x.getType() === "chat");
      assert.strictEqual(chat.getPayload(), "Plain");
    });

    QUnit.test("stop on failed turns rejects after the configured streak", async function (assert) {
      const executions = [];
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
        {toolCalls: [{id: "call_2", name: "boom", arguments: {}}]},
        {content: "never reached"},
      ]);
      const errors = [];
      const agent = makeAgent(model, [makeFailingTool("boom", executions)], (builder) => {
        new HelperStore(builder).addStopOnFailedTurns(2, false);
        builder.setOnError((turn) => errors.push(turn.getError()));
      });
      const error = await getRejection(agent.send("go").getCompleteLog());
      assert.strictEqual(executions.length, 2);
      assert.true(/Agent stopped after 2 consecutive rounds/.test(error.message));
      assert.strictEqual(errors.length, 1);
    });

    QUnit.test("stop on failed turns resolves as a checkpoint when autoCheckpoint is true",
      async function (assert) {
        const model = makeMockModel([
          {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
          {toolCalls: [{id: "call_2", name: "boom", arguments: {}}]},
          {content: "Summary of attempts."},
        ]);
        const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
          new HelperStore(builder).addStopOnFailedTurns(2, true);
        });
        const turn = agent.send("go");
        const log = await turn.getCompleteLog();
        assert.ok(turn.isCheckpoint(), "turn is a checkpoint");
        const last = log[log.length - 1];
        assert.strictEqual(last.getType(), "chat");
        assert.strictEqual(last.getPayload(), "Summary of attempts.");
      });

    QUnit.test("a successful round resets the failure streak", async function (assert) {
      const ok = new ToolBuilder();
      ok.setName("ok");
      ok.setDescription("Succeeds.");
      ok.setExecute(async () => "fine");
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
        {toolCalls: [{id: "call_2", name: "ok", arguments: {}}]},
        {toolCalls: [{id: "call_3", name: "boom", arguments: {}}]},
        {content: "done"},
      ]);
      const agent = makeAgent(model, [makeFailingTool("boom"), ok.build()], (builder) => {
        new HelperStore(builder).addStopOnFailedTurns(2, false);
      });
      const log = await agent.send("go").getCompleteLog();
      const chat = log[log.length - 1];
      assert.strictEqual(chat.getPayload(), "done");
    });

    QUnit.test("stop on failed turns does not fire below the threshold", async function (assert) {
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
        {content: "recovered"},
      ]);
      const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
        new HelperStore(builder).addStopOnFailedTurns(2, false);
      });
      const log = await agent.send("go").getCompleteLog();
      const chat = log[log.length - 1];
      assert.strictEqual(chat.getPayload(), "recovered");
    });

    QUnit.test("turn max tools wins over stop in the same round", async function (assert) {
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
        {toolCalls: [{id: "call_2", name: "boom", arguments: {}}]},
        {content: "wrapped up"},
      ]);
      const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
        builder.setTurnMaxTools(2);
        new HelperStore(builder).addStopOnFailedTurns(2, false);
      });
      const turn = agent.send("go");
      const log = await turn.getCompleteLog();
      assert.ok(turn.isCheckpoint(), "turn checkpointed via the tool limit, not the stop policy");
      const chat = log[log.length - 1];
      assert.strictEqual(chat.getPayload(), "wrapped up");
    });

    QUnit.test("the nudge is injected once per streak and kept out of the history",
      async function (assert) {
        const transport = makeMock([
          async () => toolBody("boom", 1),
          async () => toolBody("boom", 2),
          async () => replyBody("gave up"),
        ]);
        const model = makeModel(transport);
        const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
          new HelperStore(builder)
            .addAllToolFailsNudge("Try something completely different.")
            .addStopOnFailedTurns(5, false);
        });
        await agent.send("go").getCompleteLog();
        const secondRound = JSON.parse(transport.calls[1].message);
        const nudges = secondRound.messages.filter(
          (x) => x.role === "user" && x.content === "Try something completely different.");
        assert.strictEqual(nudges.length, 1, "nudge injected on the next round");
        const thirdRound = JSON.parse(transport.calls[2].message);
        const nudgesThird = thirdRound.messages.filter(
          (x) => x.role === "user" && x.content === "Try something completely different.");
        assert.strictEqual(nudgesThird.length, 1, "nudge not duplicated on later rounds");
        const history = model.getHistory();
        assert.notOk(history.some((x) => x.content === "Try something completely different."),
          "nudge is not recorded in the history");
      });

    QUnit.test("the nudge resets with the streak", async function (assert) {
      const ok = new ToolBuilder();
      ok.setName("ok");
      ok.setDescription("Succeeds.");
      ok.setExecute(async () => "fine");
      const transport = makeMock([
        async () => toolBody("boom", 1),
        async () => toolBody("ok", 2),
        async () => toolBody("boom", 3),
        async () => replyBody("done"),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [makeFailingTool("boom"), ok.build()], (builder) => {
        new HelperStore(builder).addAllToolFailsNudge("Try something completely different.");
      });
      await agent.send("go").getCompleteLog();
      const thirdRound = JSON.parse(transport.calls[2].message);
      const nudges = thirdRound.messages.filter(
        (x) => x.role === "user" && x.content === "Try something completely different.");
      assert.strictEqual(nudges.length, 1, "nudge re-injected on the new streak");
    });

    QUnit.test("the nudge is present in a checkpoint resume but not the history",
      async function (assert) {
        const model = makeMockModel([
          {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
          {toolCalls: [{id: "call_2", name: "boom", arguments: {}}]},
          {content: "Summary."},
          {content: "Continued."},
        ]);
        const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
          new HelperStore(builder)
            .addAllToolFailsNudge("Try something completely different.")
            .addStopOnFailedTurns(2, true);
        });
        const turn = agent.send("go");
        await turn.getCompleteLog();
        assert.ok(turn.isCheckpoint());
        const resumed = agent.resume(turn, "keep going");
        await resumed.getCompleteLog();
        const resumeCall = model.conversations[model.conversations.length - 1];
        const nudges = resumeCall.messages.filter(
          (x) => x.role === "user" && x.content === "Try something completely different.");
        assert.strictEqual(nudges.length, 1, "resume context carries the nudge");
      });

    QUnit.test("stop on failed turns settings are validated", function (assert) {
      const builder = new AgentBuilder();
      const store = new HelperStore(builder);
      const badArgs = /Count must be a positive integer/;
      assert.throws(() => store.addStopOnFailedTurns(0, false), badArgs);
      assert.throws(() => store.addStopOnFailedTurns(1.5, false), badArgs);
      assert.throws(() => store.addStopOnFailedTurns("2", false), badArgs);
      assert.throws(() => store.addStopOnFailedTurns(2, "yes"),
        /Auto checkpoint must be a boolean/);
      assert.strictEqual(builder.getHelperStrategies().length, 0);
      store.addStopOnFailedTurns(2, true);
      assert.strictEqual(builder.getHelperStrategies().length, 1);
      builder.clearHelperStrategies();
      assert.strictEqual(builder.getHelperStrategies().length, 0);
    });

    QUnit.test("the nudge message is validated", function (assert) {
      const builder = new AgentBuilder();
      const store = new HelperStore(builder);
      assert.throws(() => store.addAllToolFailsNudge(""), /Message must be a non-empty string/);
      assert.throws(() => store.addAllToolFailsNudge("   "), /Message must be a non-empty string/);
      assert.throws(() => store.addAllToolFailsNudge(42), /Message must be a non-empty string/);
      assert.strictEqual(builder.getHelperStrategies().length, 0);
      store.addAllToolFailsNudge("Try something else.");
      assert.strictEqual(builder.getHelperStrategies().length, 1);
      builder.clearHelperStrategies();
      assert.strictEqual(builder.getHelperStrategies().length, 0);
    });

    QUnit.test("the failed turn is not recorded by default but is with the flag",
      async function (assert) {
        const transport = makeMock([
          async () => toolBody("boom", 1),
          async () => toolBody("boom", 2),
        ]);
        const model = makeModel(transport, (builder) => {
          builder.setHistoryIncludeFailedTurns(true);
        });
        const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
          new HelperStore(builder).addStopOnFailedTurns(2, false);
        });
        await getRejection(agent.send("go").getCompleteLog());
        const roles = model.getHistory().map((x) => x.role);
        assert.deepEqual(roles, ["user", "assistant", "tool", "assistant", "tool"]);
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
        const agent = makeAgent(model, [tool.build()], null);
        const error = await getRejection(agent.send("go").getCompleteLog());
        assert.strictEqual(executed.length, 0);
        assert.true(/output limit/.test(error.message));
        assert.deepEqual(model.getHistory(), []);
      });
  });
}

export {buildLoopGuardsTests};
