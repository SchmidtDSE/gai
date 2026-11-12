/**
 * Tests for cancelling a turn.
 *
 * @license BSD, see LICENSE.md.
 */

import {ToolBuilder} from "gai";
import {
  getRejection,
  makeAsk,
  makeEventAgent,
  makeKalkerTool,
  makeMockModel,
  makeRecordingTool,
  tick,
} from "test_helpers";

/**
 * Make a tool which waits to be released and records when it started and finished.
 *
 * @param {string} name Tool name.
 * @param {Array<string>} seen Array receiving "name:start" and "name:end".
 * @param {Array<function(): void>} releases Array receiving the function which finishes the tool.
 * @return {Tool} The tool.
 */
function makeSlowTool(name, seen, releases) {
  const builder = new ToolBuilder();
  builder.setName(name);
  builder.setDescription("Waits for release.");
  builder.setExecute(async () => {
    seen.push(name + ":start");
    await new Promise((resolve) => releases.push(resolve));
    seen.push(name + ":end");
    return "slow done";
  });
  return builder.build();
}

/**
 * Register the cancel tests with QUnit.
 */
function buildAgentCancelTests() {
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
      assert.strictEqual(turn.getError(), null);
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

    QUnit.test("cancel during a running tool lets it finish and skips the rest", async function (
      assert,
    ) {
      const seen = [];
      const releases = [];
      const model = makeMockModel([
        makeAsk([["slow", {}], ["slow", {}]]),
        {content: "never"},
      ]);
      const {agent, events} = makeEventAgent(model, [makeSlowTool("slow", seen, releases)]);
      const turn = agent.send("hi");
      await tick();
      assert.deepEqual(seen, ["slow:start"]);

      turn.cancel();
      releases.forEach((x) => x());
      const error = await getRejection(turn.getCompleteLog());
      await tick();

      assert.strictEqual(error.name, "AbortError");
      assert.deepEqual(seen, ["slow:start", "slow:end"]);
      assert.strictEqual(model.conversations.length, 1);
      const responses = turn.getResponses();
      assert.deepEqual(responses.map((x) => x.getType()), ["toolCall"]);
      assert.strictEqual(JSON.parse(responses[0].getPayload()).result, "slow done");
      assert.notOk(events.includes("toolResults"));
      assert.notOk(events.includes("checkpoint"));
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
        ["reasoning", "chat", "toolCall"],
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
}

export {buildAgentCancelTests};
