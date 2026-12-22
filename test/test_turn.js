/**
 * Tests for Turn and TurnResponse.
 *
 * @license BSD, see LICENSE.md.
 */

import {ToolRequest, Turn, TurnResponse, TurnResponseType} from "gai";
import {CANCELLED_REASON, ToolRequestState} from "../js/tool.js";
import {TurnState} from "../js/turn.js";
import {getRejection} from "test_helpers";

/**
 * Register the Turn tests with QUnit.
 */
function buildTurnTests() {
  QUnit.module("Turn", function () {
    QUnit.test("response is frozen and exposes type and payload", function (assert) {
      const response = new TurnResponse(TurnResponseType.CHAT, "hi");
      assert.ok(Object.isFrozen(response));
      assert.strictEqual(response.getType(), "chat");
      assert.strictEqual(response.getPayload(), "hi");
    });

    QUnit.test("type constants match the spec", function (assert) {
      assert.strictEqual(TurnResponseType.REASONING, "reasoning");
      assert.strictEqual(TurnResponseType.CHAT, "chat");
      assert.strictEqual(TurnResponseType.TOOL_CALL, "toolCall");
    });

    QUnit.test("turn is frozen and reports snapshots", async function (assert) {
      const state = new TurnState();
      const turn = new Turn(7, "hello", state);
      assert.ok(Object.isFrozen(turn));
      assert.strictEqual(turn.getChatId(), 7);
      assert.strictEqual(turn.getUserMessage(), "hello");

      const before = turn.getResponses();
      state.addResponse(new TurnResponse(TurnResponseType.CHAT, "a"));
      assert.strictEqual(before.length, 0);
      assert.ok(Object.isFrozen(before));
      assert.strictEqual(turn.getResponses().length, 1);

      state.resolve();
      state.addResponse(new TurnResponse(TurnResponseType.CHAT, "late"));
      const log = await turn.getCompleteLog();
      assert.strictEqual(log.length, 1);
      assert.ok(Object.isFrozen(log));
    });

    QUnit.test("rejection reaches the complete log only", async function (assert) {
      const state = new TurnState();
      const turn = new Turn(1, "hello", state);
      const error = new Error("boom");
      state.reject(error);
      state.resolve();
      assert.strictEqual(await getRejection(turn.getCompleteLog()), error);
    });

    QUnit.test("new turn is not cancelled, a checkpoint or failed", function (assert) {
      const turn = new Turn(1, "hi", new TurnState());
      assert.notOk(turn.isCancelled());
      assert.notOk(turn.isCheckpoint());
      assert.strictEqual(turn.getError().getIsPresent(), false);
      assert.strictEqual(turn.getRetryCount(), 0);
    });

    QUnit.test("turn reports state changes through its getters", function (assert) {
      const state = new TurnState();
      const turn = new Turn(1, "hi", state);
      const error = new Error("down");
      state.setError(error);
      state.addRetry();
      state.addRetry();
      state.setCheckpoint();
      assert.strictEqual(turn.getError().getValue(), error);
      assert.strictEqual(turn.getRetryCount(), 2);
      assert.ok(turn.isCheckpoint());
    });

    QUnit.test("conversation is kept as a frozen copy and handed out as a deep copy", function (
      assert,
    ) {
      const state = new TurnState();
      const turn = new Turn(1, "hi", state);
      assert.strictEqual(turn.getConversation().getIsPresent(), false);
      assert.notOk(turn.isResumable());

      const messages = [{role: "user", content: "hi"}];
      state.setConversation(messages);
      messages[0].content = "changed";
      assert.ok(turn.isResumable());
      const copy = turn.getConversation().getValue();
      copy[0].content = "edited";
      assert.deepEqual(turn.getConversation().getValue(), [{role: "user", content: "hi"}]);
    });

    QUnit.test("cancel aborts the signal, the prompt and pending requests", function (
      assert,
    ) {
      const state = new TurnState();
      const turn = new Turn(1, "hi", state);
      let promptCancels = 0;
      state.setActivePrompt({cancel: () => promptCancels++});
      const requestState = new ToolRequestState(false);
      const request = new ToolRequest("c", "t", {}, requestState);
      state.registerPending(request);

      assert.notOk(state.getSignal().aborted);
      turn.cancel();
      turn.cancel();

      assert.ok(turn.isCancelled());
      assert.ok(state.getSignal().aborted);
      assert.strictEqual(promptCancels, 1);
      assert.strictEqual(request.getStatus(), "denied");
      assert.strictEqual(request.getReason(), CANCELLED_REASON);
    });

    QUnit.test("cancel after settle has no effect", async function (assert) {
      const state = new TurnState();
      const turn = new Turn(1, "hi", state);
      state.resolve();
      turn.cancel();
      assert.notOk(turn.isCancelled());
      assert.notOk(state.getSignal().aborted);
      await turn.getCompleteLog();
    });

    QUnit.test("a prompt set after cancel is cancelled at once", function (assert) {
      const state = new TurnState();
      state.cancel();
      let promptCancels = 0;
      state.setActivePrompt({cancel: () => promptCancels++});
      assert.strictEqual(promptCancels, 1);
    });

    QUnit.test("cleared pending requests are not denied by cancel", function (assert) {
      const state = new TurnState();
      const request = new ToolRequest("c", "t", {}, new ToolRequestState(false));
      state.registerPending(request);
      state.clearPending(request);
      state.cancel();
      assert.strictEqual(request.getStatus(), "pending");
    });

    QUnit.test("tool call count adds up", function (assert) {
      const state = new TurnState();
      assert.strictEqual(state.getToolCallCount(), 0);
      state.addToolCalls(1);
      state.addToolCalls(2);
      assert.strictEqual(state.getToolCallCount(), 3);
    });
  });
}

export {buildTurnTests};
