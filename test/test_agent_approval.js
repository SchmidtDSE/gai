/**
 * Tests for approving and denying tool calls.
 *
 * @license BSD, see LICENSE.md.
 */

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
 * Wait for a number of milliseconds.
 *
 * @param {number} millis Time to wait.
 * @return {Promise<void>} Resolves after the wait.
 */
function sleep(millis) {
  return new Promise((resolve) => setTimeout(resolve, millis));
}

/**
 * Make an agent which asks for approval, with two recording tools a and b and a model which asks
 * for both in one round and then answers.
 *
 * @param {function(AgentBuilder): void=} configure Optional builder configuration.
 * @return {Object} Event agent fields plus model and seen.
 */
function makeTwoCallSetup(configure) {
  const seen = [];
  const model = makeMockModel([makeAsk([["a", {n: 1}], ["b", {n: 2}]]), {content: "Both."}]);
  const tools = [makeRecordingTool("a", seen), makeRecordingTool("b", seen)];
  const setup = makeEventAgent(model, tools, (b) => {
    b.setAutoApprove(false);
    if (configure) {
      configure(b);
    }
  });
  return {...setup, model, seen};
}

/**
 * Parse the payload of a toolCall response.
 *
 * @param {TurnResponse} response A toolCall response.
 * @return {Object} Parsed payload.
 */
function parse(response) {
  return JSON.parse(response.getPayload());
}

/**
 * Register the approval tests with QUnit.
 */
function buildAgentApprovalTests() {
  QUnit.module("Agent approval", function () {
    QUnit.test("approve runs the tool", async function (assert) {
      const {agent, requests, seen} = makeTwoCallSetup();
      const turn = agent.send("hi");
      await tick();
      assert.deepEqual(requests.map((x) => x.getStatus()), ["pending", "pending"]);
      requests.forEach((x) => x.approve());
      const log = await turn.getCompleteLog();
      assert.deepEqual(seen, [{n: 1}, {n: 2}]);
      assert.deepEqual(log.map((x) => x.getType()), ["toolCall", "toolCall", "chat"]);
      assert.deepEqual(requests.slice(0, 2).map((x) => x.getStatus()), ["approved", "approved"]);
    });

    QUnit.test("deny without a reason stops the turn like cancel", async function (assert) {
      const {agent, requests, seen, model, events} = makeTwoCallSetup();
      const turn = agent.send("hi");
      await tick();
      requests[0].deny();
      requests[1].approve();
      const error = await getRejection(turn.getCompleteLog());
      await tick();

      assert.strictEqual(error.name, "AbortError");
      assert.ok(turn.isCancelled());
      assert.deepEqual(seen, []);
      assert.strictEqual(model.conversations.length, 1);
      const responses = turn.getResponses();
      assert.deepEqual(responses.map((x) => x.getType()), ["toolCall"]);
      const entry = parse(responses[0]);
      assert.strictEqual(entry.id, "call_1");
      assert.strictEqual(entry.error, true);
      assert.deepEqual(JSON.parse(entry.result), {
        success: false,
        error: "The user denied this tool call.",
      });
      ["toolResults", "response", "error", "checkpoint", "toolExecuting:a"].forEach((x) => {
        assert.notOk(events.includes(x), x);
      });
      assert.strictEqual(requests[0].getStatus(), "denied");
      assert.strictEqual(requests[0].getReason(), "");
      assert.strictEqual(turn.getError().getIsPresent(), false);
    });

    QUnit.test("deny with a reason puts it in the log", async function (assert) {
      const {agent, requests} = makeTwoCallSetup();
      const turn = agent.send("hi");
      await tick();
      requests[1].deny("Too risky.");
      requests[0].approve();
      await getRejection(turn.getCompleteLog());

      const entries = turn.getResponses().map(parse);
      assert.strictEqual(entries.length, 1);
      assert.strictEqual(entries[0].id, "call_2");
      assert.strictEqual(
        JSON.parse(entries[0].result).error,
        "The user denied this tool call. Reason: Too risky.",
      );
      assert.strictEqual(requests[1].getReason(), "Too risky.");
    });

    QUnit.test("deny validates the reason", async function (assert) {
      const {agent, requests} = makeTwoCallSetup();
      const turn = agent.send("hi");
      await tick();
      assert.throws(() => requests[0].deny(5), /Reason must be a string/);
      assert.strictEqual(requests[0].getStatus(), "pending");
      turn.cancel();
      await getRejection(turn.getCompleteLog());
    });

    QUnit.test("a denial before the other decision still waits for it", async function (assert) {
      const {agent, requests, seen} = makeTwoCallSetup();
      const turn = agent.send("hi");
      await tick();
      requests[0].deny("No.");
      await tick();
      assert.strictEqual(turn.getResponses().length, 0);
      assert.notOk(turn.isCancelled());
      requests[1].approve();
      await getRejection(turn.getCompleteLog());
      assert.ok(turn.isCancelled());
      assert.deepEqual(seen, []);
    });

    QUnit.test("decisions made asynchronously after a delay", async function (assert) {
      const {agent, seen} = makeTwoCallSetup((b) => {
        b.setOnToolProposal(async (turn, request) => {
          await sleep(5);
          request.approve();
        });
      });
      const log = await agent.send("hi").getCompleteLog();
      assert.deepEqual(seen, [{n: 1}, {n: 2}]);
      assert.strictEqual(log.length, 3);
    });

    QUnit.test("an asynchronous denial after a delay", async function (assert) {
      const {agent, seen} = makeTwoCallSetup((b) => {
        b.setOnToolProposal(async (turn, request) => {
          await sleep(5);
          request.deny("Later.");
        });
      });
      const turn = agent.send("hi");
      await getRejection(turn.getCompleteLog());
      assert.deepEqual(seen, []);
      assert.strictEqual(turn.getResponses().length, 2);
    });

    QUnit.test("decisions made out of order run the tools in call order", async function (assert) {
      const {agent, requests, seen, events} = makeTwoCallSetup();
      const turn = agent.send("hi");
      await tick();
      requests[1].approve();
      await tick();
      assert.deepEqual(seen, []);
      requests[0].approve();
      await turn.getCompleteLog();
      assert.deepEqual(seen, [{n: 1}, {n: 2}]);
      const executing = events.filter((x) => x.startsWith("toolExecuting"));
      assert.deepEqual(executing, ["toolExecuting:a", "toolExecuting:b"]);
    });

    QUnit.test("a double decision keeps the first", async function (assert) {
      const {agent, requests, seen} = makeTwoCallSetup();
      const turn = agent.send("hi");
      await tick();
      requests[0].approve();
      requests[0].deny("Changed my mind.");
      requests[1].deny("No.");
      requests[1].approve();
      await getRejection(turn.getCompleteLog());
      assert.strictEqual(requests[0].getStatus(), "approved");
      assert.strictEqual(requests[0].getReason(), "");
      assert.strictEqual(requests[1].getStatus(), "denied");
      assert.strictEqual(requests[1].getReason(), "No.");
      assert.deepEqual(seen, []);
    });

    QUnit.test("mixed approve and deny in one round denies the turn", async function (assert) {
      const {agent, requests, seen} = makeTwoCallSetup((b) => {
        b.setOnToolProposal((turn, request) => {
          if (request.getName() === "a") {
            request.approve();
          } else {
            request.deny("Only a.");
          }
        });
      });
      const turn = agent.send("hi");
      await getRejection(turn.getCompleteLog());
      assert.deepEqual(seen, []);
      assert.ok(turn.isCancelled());
      assert.strictEqual(turn.getResponses().length, 1);
      assert.strictEqual(requests.length, 0);
    });

    QUnit.test("unknown and malformed calls do not prompt", async function (assert) {
      const seen = [];
      const model = makeMockModel([
        makeAsk([["nope", {}], ["a", "{bad"], ["a", {n: 3}]]),
        {content: "Done."},
      ]);
      const {agent, events, requests} = makeEventAgent(
        model,
        [makeRecordingTool("a", seen)],
        (b) => b.setAutoApprove(false),
      );
      const turn = agent.send("hi");
      await tick();
      assert.deepEqual(events.filter((x) => x.startsWith("toolProposal")), ["toolProposal:a"]);
      assert.strictEqual(requests.length, 1);
      assert.deepEqual(requests[0].getArguments(), {n: 3});

      requests[0].approve();
      const log = await turn.getCompleteLog();
      assert.deepEqual(seen, [{n: 3}]);
      assert.deepEqual(
        log.slice(0, 3).map((x) => parse(x).error),
        [true, true, false],
      );
      assert.strictEqual(events.filter((x) => x.startsWith("toolExecuting")).length, 1);
    });

    QUnit.test("a round of only unknown calls never prompts", async function (assert) {
      const model = makeMockModel([makeAsk([["nope", {}]]), {content: "Sorry."}]);
      const {agent, events} = makeEventAgent(model, [], (b) => b.setAutoApprove(false));
      const log = await agent.send("hi").getCompleteLog();
      assert.notOk(events.some((x) => x.startsWith("toolProposal")));
      assert.strictEqual(log.length, 2);
    });

    QUnit.test("a throwing onToolProposal denies the request", async function (assert) {
      const original = console.error;
      const logged = [];
      console.error = (...args) => logged.push(args);
      try {
        const {agent, seen} = makeTwoCallSetup((b) => {
          b.setOnToolProposal((turn, request) => {
            if (request.getName() === "a") {
              throw new Error("handler broke");
            } else {
              request.approve();
            }
          });
        });
        const turn = agent.send("hi");
        await getRejection(turn.getCompleteLog());
        assert.deepEqual(seen, []);
        const entries = turn.getResponses().map(parse);
        assert.strictEqual(entries.length, 1);
        assert.strictEqual(
          JSON.parse(entries[0].result).error,
          "The user denied this tool call. Reason: Approval handler failed.",
        );
        assert.ok(logged.some((x) => x[1] && x[1].message === "handler broke"));
      } finally {
        console.error = original;
      }
    });

    QUnit.test("a rejecting onToolProposal denies the request", async function (assert) {
      const original = console.error;
      console.error = () => {};
      try {
        const {agent, requests} = makeTwoCallSetup((b) => {
          b.setOnToolProposal(async (turn, request) => {
            await sleep(1);
            if (request.getName() === "b") {
              throw new Error("async broke");
            } else {
              request.approve();
            }
          });
        });
        const turn = agent.send("hi");
        await getRejection(turn.getCompleteLog());
        assert.strictEqual(requests.length, 0);
        assert.ok(turn.isCancelled());
        assert.strictEqual(turn.getResponses().length, 1);
      } finally {
        console.error = original;
      }
    });

    QUnit.test("auto-approve never calls onToolProposal", async function (assert) {
      const model = makeMockModel([
        makeAsk([["calculate", {expression: "1 + 1"}]]),
        {content: "2"},
      ]);
      const {agent, events, requests} = makeEventAgent(model, [makeKalkerTool()]);
      await agent.send("hi").getCompleteLog();
      assert.notOk(events.some((x) => x.startsWith("toolProposal")));
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(requests[0].getStatus(), "approved");
      requests[0].deny("Too late.");
      assert.strictEqual(requests[0].getStatus(), "approved");
    });

    QUnit.test("request getters and status before a decision", async function (assert) {
      const {agent, requests} = makeTwoCallSetup();
      const turn = agent.send("hi");
      await tick();
      assert.strictEqual(requests[0].getId(), "call_1");
      assert.strictEqual(requests[0].getName(), "a");
      assert.deepEqual(requests[0].getArguments(), {n: 1});
      assert.ok(Object.isFrozen(requests[0].getArguments()));
      assert.strictEqual(requests[0].getStatus(), "pending");
      assert.strictEqual(requests[0].getReason(), "");
      requests.forEach((x) => x.approve());
      await turn.getCompleteLog();
    });
  });
}

export {buildAgentApprovalTests};
