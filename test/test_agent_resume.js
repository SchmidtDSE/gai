/**
 * Tests for resuming a turn which ended at the turn max tools limit.
 *
 * @license BSD, see LICENSE.md.
 */

import {Turn} from "gai";
import {TurnState} from "../js/turn.js";
import {
  makeAsk,
  makeEventAgent,
  makeMockModel,
  makeRecordingTool,
  makeSlowTool,
  getRejection,
  tick,
} from "test_helpers";

/** Reply asking for the recording tool a. */
const ASK_A = makeAsk([["a", {n: 1}]]);

/**
 * Build an agent with a limit and the recording tool a.
 *
 * @param {Object} model Mock model.
 * @param {Array<Object>} seen Array receiving the arguments of each run.
 * @param {number} max Turn max tools.
 * @param {function(AgentBuilder): void=} configure Optional further configuration.
 * @return {Object} Event agent fields.
 */
function makeLimited(model, seen, max, configure) {
  return makeEventAgent(model, [makeRecordingTool("a", seen)], (b) => {
    b.setTurnMaxTools(max);
    if (configure) {
      configure(b);
    }
  });
}

/**
 * Run a turn to a checkpoint with a limit of 2 and the replies of two tool rounds and a summary.
 *
 * @param {Array<Object>=} more Further replies for what happens after resuming.
 * @return {Promise<Object>} The model, agent, events and the checkpoint turn.
 */
async function makeCheckpoint(more) {
  const model = makeMockModel([ASK_A, ASK_A, {content: "Summary."}, ...(more || [])]);
  const setup = makeLimited(model, [], 2);
  const turn = setup.agent.send("first");
  await turn.getCompleteLog();
  return {...setup, model, turn};
}

/**
 * Register the Agent resume tests with QUnit.
 */
function buildAgentResumeTests() {
  QUnit.module("Agent resume", function () {
    QUnit.test("a checkpoint saves its conversation with the summary", async function (assert) {
      const {turn} = await makeCheckpoint();
      assert.ok(turn.isCheckpoint());
      assert.ok(turn.isResumable());
      const saved = turn.getConversation().getValue();
      assert.deepEqual(
        saved.map((x) => x.role),
        ["user", "assistant", "tool", "assistant", "tool", "assistant"],
      );
      assert.deepEqual(saved[0], {role: "user", content: "first"});
      assert.deepEqual(saved[5], {role: "assistant", content: "Summary."});
      assert.notOk(saved.some((x) => x.role === "user" && x.content !== "first"));
    });

    QUnit.test("getConversation is null unless resumable", async function (assert) {
      const normal = makeMockModel([ASK_A, {content: "Done."}]);
      const normalTurn = makeLimited(normal, [], 5).agent.send("hi");
      await normalTurn.getCompleteLog();
      assert.strictEqual(normalTurn.getConversation().getIsPresent(), false);
      assert.notOk(normalTurn.isResumable());

      const failing = makeMockModel([ASK_A, new Error("down")]);
      const errorTurn = makeLimited(failing, [], 1).agent.send("hi");
      await getRejection(errorTurn.getCompleteLog());
      assert.strictEqual(errorTurn.getConversation().getIsPresent(), false);

      const held = makeMockModel([{hold: true}]);
      const cancelTurn = makeLimited(held, [], 1).agent.send("hi");
      await tick();
      cancelTurn.cancel();
      await getRejection(cancelTurn.getCompleteLog());
      assert.strictEqual(cancelTurn.getConversation().getIsPresent(), false);
      assert.notOk(cancelTurn.isResumable());

      assert.strictEqual(
        new Turn(1, "hi", new TurnState()).getConversation().getIsPresent(),
        false,
      );
    });

    QUnit.test("getConversation returns an independent copy", async function (assert) {
      const {turn, agent, model} = await makeCheckpoint([{content: "Next."}]);
      const first = turn.getConversation().getValue();
      first[0].content = "changed";
      first.push({role: "user", content: "extra"});
      const second = turn.getConversation().getValue();
      assert.notStrictEqual(first, second);
      assert.strictEqual(second.length, 6);
      assert.strictEqual(second[0].content, "first");

      await agent.resume(turn, "go").getCompleteLog();
      assert.strictEqual(model.conversations[3].messages[0].content, "first");
    });

    QUnit.test("resume sends the saved conversation plus the new message", async function (assert) {
      const {turn, agent, model} = await makeCheckpoint([{content: "Next."}]);
      const saved = turn.getConversation().getValue();
      const resumed = agent.resume(turn, "go on");
      const log = await resumed.getCompleteLog();

      assert.deepEqual(
        model.conversations[3].messages,
        [...saved, {role: "user", content: "go on"}],
      );
      assert.strictEqual(log[0].getPayload(), "Next.");
      assert.strictEqual(resumed.getUserMessage(), "go on");
      assert.notStrictEqual(resumed.getChatId(), turn.getChatId());
      assert.notOk(resumed.isCheckpoint());
      assert.strictEqual(resumed.getConversation().getIsPresent(), false);
    });

    QUnit.test("the resumed log holds only its own responses", async function (assert) {
      const {turn, agent} = await makeCheckpoint([{content: "Next."}]);
      const before = turn.getResponses().length;
      const resumed = agent.resume(turn, "go on");
      const log = await resumed.getCompleteLog();
      assert.strictEqual(log.length, 1);
      assert.strictEqual(turn.getResponses().length, before);
      assert.strictEqual(before, 3);
    });

    QUnit.test("the tool count restarts and the first round is auto", async function (assert) {
      const {turn, agent, model} = await makeCheckpoint([ASK_A, ASK_A, {content: "More."}]);
      const resumed = agent.resume(turn, "go on");
      const log = await resumed.getCompleteLog();
      assert.deepEqual(log.map((x) => x.getType()), ["toolCall", "toolCall", "chat"]);
      assert.deepEqual(model.toolChoices, ["auto", "auto", "none", "auto", "auto", "none"]);
      assert.ok(resumed.isCheckpoint());
    });

    QUnit.test("required applies to the first round of the resumed turn", async function (assert) {
      const model = makeMockModel([
        ASK_A, ASK_A, {content: "Summary."}, ASK_A, {content: "Done."},
      ]);
      const {agent} = makeLimited(model, [], 2, (b) => b.setToolChoice("required"));
      const turn = agent.send("first");
      await turn.getCompleteLog();
      await agent.resume(turn, "go on").getCompleteLog();
      assert.deepEqual(model.toolChoices, ["required", "auto", "none", "required", "auto"]);
    });

    QUnit.test("a resumed turn can checkpoint and be resumed again", async function (assert) {
      const {turn, agent, model} = await makeCheckpoint([
        ASK_A, ASK_A, {content: "Summary two."}, {content: "Finished."},
      ]);
      const second = agent.resume(turn, "two");
      await second.getCompleteLog();
      assert.ok(second.isCheckpoint());
      const third = agent.resume(second, "three");
      const log = await third.getCompleteLog();
      assert.strictEqual(log[0].getPayload(), "Finished.");

      const last = model.conversations[model.conversations.length - 1].messages;
      assert.deepEqual(
        last.filter((x) => x.role === "user").map((x) => x.content),
        ["first", "two", "three"],
      );
      assert.strictEqual(last.length, 13);
    });

    QUnit.test("resuming twice makes independent branches", async function (assert) {
      const {turn, agent, model} = await makeCheckpoint([{content: "A."}, {content: "B."}]);
      const one = agent.resume(turn, "one");
      await one.getCompleteLog();
      const two = agent.resume(turn, "two");
      await two.getCompleteLog();

      const [a, b] = model.conversations.slice(3).map((x) => x.messages);
      assert.strictEqual(a[a.length - 1].content, "one");
      assert.strictEqual(b[b.length - 1].content, "two");
      assert.strictEqual(a.length, b.length);
      assert.strictEqual(turn.getConversation().getValue().length, 6);
    });

    QUnit.test("callbacks, approval and cancel work in a resumed turn", async function (assert) {
      const seen = [];
      const model = makeMockModel([ASK_A, {content: "Summary."}, ASK_A, {content: "Done."}]);
      const {agent, events} = makeLimited(model, seen, 1, (b) => {
        b.setAutoApprove(false);
        const record = b.getOnToolProposal();
        b.setOnToolProposal((turn, request) => {
          record(turn, request);
          request.approve();
        });
      });
      const turn = agent.send("first");
      await turn.getCompleteLog();
      const before = events.length;
      await agent.resume(turn, "go on").getCompleteLog();
      assert.deepEqual(events.slice(before), [
        "thinkingStart", "thinkingEnd", "toolProposal:a", "toolExecuting:a", "toolResults",
        "thinkingStart", "thinkingEnd", "response", "checkpoint",
      ]);
      assert.strictEqual(seen.length, 2);

      const held = makeMockModel([ASK_A, {content: "Summary."}, {hold: true}]);
      const setup = makeLimited(held, [], 1);
      const first = setup.agent.send("first");
      await first.getCompleteLog();
      const resumed = setup.agent.resume(first, "go on");
      await tick();
      resumed.cancel();
      const error = await getRejection(resumed.getCompleteLog());
      assert.strictEqual(error.name, "AbortError");
      assert.ok(resumed.isCancelled());
    });

    QUnit.test("cancel in the wrap-up round leaves the turn resumable", async function (assert) {
      const model = makeMockModel([ASK_A, ASK_A, {hold: true}, {content: "Next."}]);
      const {agent, events} = makeLimited(model, [], 2);
      const turn = agent.send("first");
      await tick();
      await tick();
      await tick();
      await tick();
      assert.strictEqual(model.conversations.length, 3);
      turn.cancel();
      const error = await getRejection(turn.getCompleteLog());

      assert.strictEqual(error.name, "AbortError");
      assert.ok(turn.isCancelled());
      assert.notOk(turn.isCheckpoint());
      assert.ok(turn.isResumable());
      assert.notOk(events.includes("checkpoint"));
      const saved = turn.getConversation().getValue();
      assert.deepEqual(
        saved.map((x) => x.role),
        ["user", "assistant", "tool", "assistant", "tool"],
      );

      await agent.resume(turn, "go on").getCompleteLog();
      const sent = model.conversations[3].messages;
      assert.deepEqual(sent, [...saved, {role: "user", content: "go on"}]);
      assert.notOk(sent.some((x) => String(x.content).includes("tool call limit")));
    });

    QUnit.test("cancel as the last tool call finishes leaves the turn resumable", async function (
      assert,
    ) {
      const releases = [];
      const model = makeMockModel([ASK_A, {content: "Next."}]);
      const {agent, events} = makeEventAgent(model, [makeSlowTool("a", [], releases, [])], (b) => {
        b.setTurnMaxTools(1);
      });
      const turn = agent.send("first");
      await tick();
      turn.cancel();
      const error = await getRejection(turn.getCompleteLog());

      assert.strictEqual(error.name, "AbortError");
      assert.ok(turn.isCancelled());
      assert.notOk(turn.isCheckpoint());
      assert.ok(turn.isResumable());
      assert.strictEqual(model.conversations.length, 1);
      assert.notOk(events.includes("checkpoint"));
      const saved = turn.getConversation().getValue();
      assert.deepEqual(saved.map((x) => x.role), ["user", "assistant", "tool"]);

      await agent.resume(turn, "go on").getCompleteLog();
      assert.deepEqual(
        model.conversations[1].messages,
        [...saved, {role: "user", content: "go on"}],
      );
      releases.forEach((x) => x());
    });

    QUnit.test("cancel with calls left unanswered is not resumable", async function (assert) {
      const releases = [];
      const model = makeMockModel([makeAsk([["a", {}], ["a", {}], ["a", {}]])]);
      const {agent} = makeEventAgent(model, [makeSlowTool("a", [], releases, [])], (b) => {
        b.setTurnMaxTools(2);
      });
      const turn = agent.send("first");
      await tick();
      releases.shift()();
      await tick();
      turn.cancel();
      await getRejection(turn.getCompleteLog());
      assert.notOk(turn.isResumable());
      assert.strictEqual(turn.getConversation().getIsPresent(), false);
      releases.forEach((x) => x());
    });

    QUnit.test("cancel in an earlier round is not resumable", async function (assert) {
      const model = makeMockModel([ASK_A, {hold: true}]);
      const {agent} = makeLimited(model, [], 3);
      const turn = agent.send("first");
      await tick();
      await tick();
      await tick();
      turn.cancel();
      await getRejection(turn.getCompleteLog());
      assert.notOk(turn.isResumable());
      assert.throws(() => agent.resume(turn, "go on"), /not a checkpoint/);
    });

    QUnit.test("resume validates its arguments synchronously", async function (assert) {
      const {turn, agent, model} = await makeCheckpoint();
      const count = model.conversations.length;
      assert.throws(() => agent.resume("turn", "go"), /Turn must be a Turn/);
      assert.throws(() => agent.resume(null, "go"), /Turn must be a Turn/);
      assert.throws(() => agent.resume(turn, ""), /Message/);
      assert.throws(() => agent.resume(turn), /Message/);

      const normal = makeMockModel([{content: "Done."}]);
      const other = makeLimited(normal, [], 2);
      const normalTurn = other.agent.send("hi");
      await normalTurn.getCompleteLog();
      assert.throws(
        () => other.agent.resume(normalTurn, "go"),
        /Turn is not a checkpoint and cannot be resumed\./,
      );
      await tick();
      assert.strictEqual(model.conversations.length, count);
    });
  });
}

export {buildAgentResumeTests};
