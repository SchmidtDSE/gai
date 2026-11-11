/**
 * Tests for the minimal Agent.
 *
 * @license BSD, see LICENSE.md.
 */

import {Agent, AgentBuilder, TurnResponseType} from "gai";
import {makeBody, makeMock, makeMockModel, makeModel, getRejection, tick} from "test_helpers";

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
        sendMessage: () => {
          throw error;
        },
      };
      const turn = makeAgent(model).send("hello");
      assert.strictEqual(await getRejection(turn.getCompleteLog()), error);
    });

    QUnit.test("builder validates the model", function (assert) {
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
}

export {buildAgentTests};
