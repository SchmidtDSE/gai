/**
 * Tests for conversation history.
 *
 * @license BSD, see LICENSE.md.
 */

import {AgentBuilder, ModelBuilder} from "gai";
import {
  getRejection,
  makeHttpError,
  makeKalkerTool,
  makeMock,
  makeModel,
  makeToolCallBody,
  tick,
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
 * Body for an assistant reply with reasoning.
 *
 * @param {string} content The reply text.
 * @param {string} reasoning The reasoning text.
 * @return {string} The JSON body.
 */
function reasoningBody(content, reasoning) {
  return JSON.stringify({
    choices: [{message: {role: "assistant", content, reasoning_content: reasoning}}],
  });
}

/**
 * Build a real model with a mocked transport scripted with reply bodies.
 *
 * @param {Array<string>} bodies Reply bodies, one per call (the last repeats).
 * @param {function(ModelBuilder): void=} configure Optional builder configuration.
 * @return {{model: Object, transport: Object}} The model and the mock transport.
 */
function makeScriptedModel(bodies, configure) {
  const transport = makeMock(bodies.map((body) => async () => body));
  const builder = new ModelBuilder();
  builder.setApiKey("sk-test");
  builder.setTransportStrategy(transport);
  if (configure) {
    configure(builder);
  }
  return {model: builder.build(), transport};
}

/**
 * Register the history tests with QUnit.
 */
function buildHistoryTests() {
  QUnit.module("History", function () {
    QUnit.test("history accumulates across sends", async function (assert) {
      const {model, transport} = makeScriptedModel([replyBody("First"), replyBody("Second")]);
      await model.sendMessage("One").getCompleteResponse();
      await model.sendMessage("Two").getCompleteResponse();
      const sent = JSON.parse(transport.calls[1].message);
      assert.deepEqual(sent.messages.map((x) => x.role), ["user", "assistant", "user"]);
      assert.deepEqual(sent.messages.map((x) => x.content), ["One", "First", "Two"]);
      assert.deepEqual(model.getHistory().map((x) => x.content), ["One", "First", "Two", "Second"]);
    });

    QUnit.test("history can be disabled", async function (assert) {
      const {model, transport} = makeScriptedModel(
        [replyBody("First"), replyBody("Second")],
        (builder) => builder.setHistoryEnabled(false),
      );
      await model.sendMessage("One").getCompleteResponse();
      await model.sendMessage("Two").getCompleteResponse();
      const sent = JSON.parse(transport.calls[1].message);
      assert.deepEqual(sent.messages.map((x) => x.content), ["Two"]);
      assert.deepEqual(model.getHistory(), []);
    });

    QUnit.test("clearHistory drops the stored conversation", async function (assert) {
      const {model, transport} = makeScriptedModel(
        [replyBody("First"), replyBody("Second"), replyBody("Third")],
      );
      await model.sendMessage("One").getCompleteResponse();
      await model.sendMessage("Two").getCompleteResponse();
      model.clearHistory();
      assert.deepEqual(model.getHistory(), []);
      await model.sendMessage("Three").getCompleteResponse();
      const sent = JSON.parse(transport.calls[2].message);
      assert.deepEqual(sent.messages.map((x) => x.content), ["Three"]);
    });

    QUnit.test("getHistory returns a copy", async function (assert) {
      const {model} = makeScriptedModel([replyBody("First")]);
      await model.sendMessage("One").getCompleteResponse();
      const history = model.getHistory();
      history[0].content = "Tampered";
      history.push({role: "user", content: "Extra"});
      assert.strictEqual(model.getHistory()[0].content, "One");
      assert.strictEqual(model.getHistory().length, 2);
    });

    QUnit.test("reasoning is not stored by default", async function (assert) {
      const {model} = makeScriptedModel([reasoningBody("First", "because")]);
      await model.sendMessage("One").getCompleteResponse();
      assert.notOk("reasoning" in model.getHistory()[1]);
    });

    QUnit.test("reasoning is stored when the flag is set", async function (assert) {
      const {model} = makeScriptedModel(
        [reasoningBody("First", "because")],
        (builder) => builder.setHistoryIncludeReasoning(true),
      );
      await model.sendMessage("One").getCompleteResponse();
      assert.strictEqual(model.getHistory()[1].reasoning, "because");
    });

    QUnit.test("failed turns are not recorded by default", async function (assert) {
      const transport = makeMock([async () => {
        throw makeHttpError(400, "bad request");
      }]);
      const model = makeModel(transport);
      await getRejection(model.sendMessage("Hi").getCompleteResponse());
      assert.deepEqual(model.getHistory(), []);
    });

    QUnit.test("failed turns are recorded when the flag is set", async function (assert) {
      const transport = makeMock([async () => {
        throw makeHttpError(400, "bad request");
      }]);
      const model = makeModel(transport, (builder) => {
        builder.setHistoryIncludeFailedTurns(true);
      });
      await getRejection(model.sendMessage("Hi").getCompleteResponse());
      assert.deepEqual(model.getHistory().map((x) => x.role), ["user"]);
      assert.strictEqual(model.getHistory()[0].content, "Hi");
    });

    QUnit.test("cancelled sends are not recorded", async function (assert) {
      const transport = makeMock([() => new Promise(() => {})]);
      const model = makeModel(transport);
      const prompt = model.sendMessage("Hi");
      prompt.cancel();
      await getRejection(prompt.getCompleteResponse());
      assert.deepEqual(model.getHistory(), []);
    });

    QUnit.test("max history messages drops the oldest rounds", async function (assert) {
      const {model} = makeScriptedModel(
        [replyBody("A"), replyBody("B"), replyBody("C")],
        (builder) => builder.setMaxHistoryMessages(4),
      );
      await model.sendMessage("One").getCompleteResponse();
      await model.sendMessage("Two").getCompleteResponse();
      await model.sendMessage("Three").getCompleteResponse();
      assert.deepEqual(model.getHistory().map((x) => x.content), ["Two", "B", "Three", "C"]);
    });

    QUnit.test("a single round larger than the cap is kept whole", async function (assert) {
      const {model} = makeScriptedModel(
        [replyBody("A")],
        (builder) => builder.setMaxHistoryMessages(1),
      );
      await model.sendMessage("One").getCompleteResponse();
      assert.deepEqual(model.getHistory().map((x) => x.content), ["One", "A"]);
    });

    QUnit.test("clearMaxHistoryMessages removes the cap", function (assert) {
      const builder = new ModelBuilder();
      builder.setMaxHistoryMessages(2);
      assert.strictEqual(builder.getMaxHistoryMessages().getValue(), 2);
      builder.clearMaxHistoryMessages();
      assert.strictEqual(builder.getMaxHistoryMessages().getIsPresent(), false);
      const model = builder.build();
      assert.strictEqual(model.getMaxHistoryMessages().getIsPresent(), false);
    });

    QUnit.test("history settings are validated", function (assert) {
      const model = makeScriptedModel([replyBody("A")], (builder) => {
        builder.setMaxHistoryMessages(7);
      }).model;
      assert.strictEqual(model.getMaxHistoryMessages().getValue(), 7);
      assert.strictEqual(makeScriptedModel([replyBody("A")]).model
        .getMaxHistoryMessages().getIsPresent(), false);
      assert.throws(() => new ModelBuilder().setMaxHistoryMessages(0), /Max history messages/);
      assert.throws(() => new ModelBuilder().setMaxHistoryMessages(1.5), /Max history messages/);
      assert.throws(() => new ModelBuilder().setMaxHistoryMessages("3"), /Max history messages/);
      assert.throws(() => new ModelBuilder().setHistoryEnabled("yes"), /History enabled/);
      assert.throws(() => new ModelBuilder().setHistoryIncludeReasoning(1),
        /History include reasoning/);
      assert.throws(() => new ModelBuilder().setHistoryIncludeFailedTurns(null),
        /History include failed turns/);
    });

    QUnit.test("agent turns share the model history", async function (assert) {
      const transport = makeMock([
        async () => makeToolCallBody([
          {id: "call_1", name: "calculate", arguments: {expression: "5 + 5"}},
        ]),
        async () => replyBody("The answer is 10"),
        async () => replyBody("Second answer"),
      ]);
      const model = makeModel(transport);
      const builder = new AgentBuilder();
      builder.setModel(model);
      builder.addTool(makeKalkerTool());
      const agent = builder.build();
      await agent.send("What is 5 + 5?").getCompleteLog();
      await agent.send("And again?").getCompleteLog();
      const second = JSON.parse(transport.calls[2].message);
      assert.deepEqual(
        second.messages.map((x) => x.role),
        ["user", "assistant", "tool", "assistant", "user"],
      );
      assert.deepEqual(
        model.getHistory().map((x) => x.role),
        ["user", "assistant", "tool", "assistant", "user", "assistant"],
      );
    });

    QUnit.test("agent clearHistory delegates to the model", async function (assert) {
      const model = makeModel(makeMock([
        async () => replyBody("Hi"),
        async () => replyBody("Again"),
      ]));
      const builder = new AgentBuilder();
      builder.setModel(model);
      const agent = builder.build();
      await agent.send("One").getCompleteLog();
      agent.clearHistory();
      assert.deepEqual(model.getHistory(), []);
      assert.deepEqual(agent.getHistory(), []);
    });

    QUnit.test("failed agent turn is not recorded by default", async function (assert) {
      const transport = makeMock([async () => {
        throw makeHttpError(400, "bad request");
      }]);
      const model = makeModel(transport);
      const builder = new AgentBuilder();
      builder.setModel(model);
      const agent = builder.build();
      await getRejection(agent.send("Hi").getCompleteLog());
      assert.deepEqual(model.getHistory(), []);
    });

    QUnit.test("failed agent turn is recorded when the flag is set", async function (assert) {
      const transport = makeMock([async () => {
        throw makeHttpError(400, "bad request");
      }]);
      const model = makeModel(transport, (builder) => {
        builder.setHistoryIncludeFailedTurns(true);
      });
      const builder = new AgentBuilder();
      builder.setModel(model);
      const agent = builder.build();
      await getRejection(agent.send("Hi").getCompleteLog());
      assert.deepEqual(model.getHistory().map((x) => x.role), ["user"]);
    });

    QUnit.test("checkpoint turn records history and resume continues it", async function (assert) {
      const transport = makeMock([
        async () => makeToolCallBody([
          {id: "call_1", name: "calculate", arguments: {expression: "1 + 1"}},
        ]),
        async () => replyBody("Summary."),
        async () => replyBody("Done."),
      ]);
      const model = makeModel(transport);
      const builder = new AgentBuilder();
      builder.setModel(model);
      builder.addTool(makeKalkerTool());
      builder.setTurnMaxTools(1);
      const agent = builder.build();
      const turn = agent.send("hi");
      await turn.getCompleteLog();
      assert.ok(turn.isCheckpoint());
      assert.deepEqual(
        model.getHistory().map((x) => x.role),
        ["user", "assistant", "tool", "assistant"],
      );
      assert.strictEqual(model.getHistory()[3].content, "Summary.");
      const resumed = agent.resume(turn, "Keep going");
      await resumed.getCompleteLog();
      assert.deepEqual(
        model.getHistory().map((x) => x.role),
        ["user", "assistant", "tool", "assistant", "user", "assistant"],
      );
      assert.strictEqual(model.getHistory()[4].content, "Keep going");
    });

    QUnit.test("cancel at the tool limit records history", async function (assert) {
      const transport = makeMock([
        async () => makeToolCallBody([
          {id: "call_1", name: "calculate", arguments: {expression: "1 + 1"}},
        ]),
        () => new Promise(() => {}),
      ]);
      const model = makeModel(transport);
      const builder = new AgentBuilder();
      builder.setModel(model);
      builder.addTool(makeKalkerTool());
      builder.setTurnMaxTools(1);
      const agent = builder.build();
      const turn = agent.send("hi");
      for (let i = 0; i < 5; i++) {
        await tick();
      }
      turn.cancel();
      await getRejection(turn.getCompleteLog());
      assert.deepEqual(
        model.getHistory().map((x) => x.role),
        ["user", "assistant", "tool"],
      );
    });
  });
}

export {buildHistoryTests};
