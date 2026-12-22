/**
 * Tests for ToolRequest and its internal state.
 *
 * @license BSD, see LICENSE.md.
 */

import {Optional, makeEmpty, makeOptionalOf, ToolRequest} from "gai";
import {
  ToolDecision,
  ToolRequestAndCall,
  ToolRequestState,
  ToolRequestStatus,
} from "../js/tool.js";

/**
 * Make a pending request.
 *
 * @param {boolean=} preApproved True to start approved.
 * @return {ToolRequest} The request.
 */
function makeRequest(preApproved) {
  const state = new ToolRequestState(preApproved === true);
  return new ToolRequest("call_1", "calculate", {expression: "1 + 1", nested: {a: [1]}}, state);
}

/**
 * Register the ToolRequest tests with QUnit.
 */
function buildToolRequestTests() {
  QUnit.module("ToolRequest", function () {
    QUnit.test("status values", function (assert) {
      assert.deepEqual(
        {...ToolRequestStatus},
        {PENDING: "pending", APPROVED: "approved", DENIED: "denied"},
      );
      assert.ok(Object.isFrozen(ToolRequestStatus));
    });

    QUnit.test("getters of a pending request", function (assert) {
      const request = makeRequest();
      assert.ok(Object.isFrozen(request));
      assert.strictEqual(request.getId(), "call_1");
      assert.strictEqual(request.getName(), "calculate");
      assert.deepEqual(request.getArguments(), {expression: "1 + 1", nested: {a: [1]}});
      assert.strictEqual(request.getStatus(), "pending");
      assert.strictEqual(request.getReason(), "");
    });

    QUnit.test("arguments are deep frozen and copied", function (assert) {
      const args = {nested: {a: [1]}};
      const request = new ToolRequest("c", "t", args, new ToolRequestState(false));
      args.nested.a.push(2);
      assert.deepEqual(request.getArguments(), {nested: {a: [1]}});
      assert.ok(Object.isFrozen(request.getArguments()));
      assert.ok(Object.isFrozen(request.getArguments().nested));
      assert.ok(Object.isFrozen(request.getArguments().nested.a));
    });

    QUnit.test("approve", async function (assert) {
      const request = makeRequest();
      request.approve();
      assert.strictEqual(request.getStatus(), "approved");
      const decision = await request._getDecision();
      assert.ok(decision instanceof ToolDecision);
      assert.ok(Object.isFrozen(decision));
      assert.ok(decision.isApproved());
      assert.strictEqual(decision.getReason(), "");
    });

    QUnit.test("deny with and without a reason", async function (assert) {
      const plain = makeRequest();
      plain.deny();
      assert.strictEqual(plain.getStatus(), "denied");
      assert.strictEqual(plain.getReason(), "");
      assert.notOk((await plain._getDecision()).isApproved());

      const reasoned = makeRequest();
      reasoned.deny("Not allowed.");
      assert.strictEqual(reasoned.getReason(), "Not allowed.");
      assert.strictEqual((await reasoned._getDecision()).getReason(), "Not allowed.");
    });

    QUnit.test("deny validates a given reason", function (assert) {
      const request = makeRequest();
      assert.throws(() => request.deny(5), /Reason must be a string/);
      assert.throws(() => request.deny(null), /Reason must be a string/);
      assert.strictEqual(request.getStatus(), "pending");
      request.deny("");
      assert.strictEqual(request.getStatus(), "denied");
    });

    QUnit.test("the first decision wins and later calls are silent", function (assert) {
      const approved = makeRequest();
      approved.approve();
      approved.deny("late");
      approved.approve();
      assert.strictEqual(approved.getStatus(), "approved");
      assert.strictEqual(approved.getReason(), "");

      const denied = makeRequest();
      denied.deny("first");
      denied.approve();
      denied.deny("second");
      assert.strictEqual(denied.getStatus(), "denied");
      assert.strictEqual(denied.getReason(), "first");
    });

    QUnit.test("a pre-approved request ignores both calls", async function (assert) {
      const request = makeRequest(true);
      assert.strictEqual(request.getStatus(), "approved");
      request.deny("no");
      assert.strictEqual(request.getStatus(), "approved");
      assert.ok((await request._getDecision()).isApproved());
    });

    QUnit.test("the decision promise stays pending until decided", async function (assert) {
      const request = makeRequest();
      let decided = false;
      const waiting = request._getDecision().then(() => {
        decided = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.notOk(decided);
      request.approve();
      await waiting;
      assert.ok(decided);
    });
  });

  QUnit.module("ToolRequestAndCall", function () {
    QUnit.test("holds a request and a call", function (assert) {
      const request = makeRequest();
      const call = {getCall: () => null};
      const pair = new ToolRequestAndCall(makeOptionalOf(request), call);
      assert.strictEqual(pair.getRequest().getValue(), request);
      assert.strictEqual(pair.getCall(), call);
      assert.ok(Object.isFrozen(pair));
    });

    QUnit.test("allows a null request", function (assert) {
      const pair = new ToolRequestAndCall(makeEmpty(), {getCall: () => null});
      assert.strictEqual(pair.getRequest().getIsPresent(), false);
    });

    QUnit.test("rejects a bad request or call", function (assert) {
      assert.throws(() => new ToolRequestAndCall({}, {getCall: () => null}), /Optional/);
      assert.throws(() => new ToolRequestAndCall(makeEmpty(), null), /Call/);
      assert.throws(() => new ToolRequestAndCall(makeEmpty(), {}), /Call/);
    });
  });
}

export {buildToolRequestTests};
