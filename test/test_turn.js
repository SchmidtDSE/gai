/**
 * Tests for Turn and TurnResponse.
 *
 * @license BSD, see LICENSE.md.
 */

import {Turn, TurnResponse, TurnResponseType} from "gai";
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
  });
}

export {buildTurnTests};
