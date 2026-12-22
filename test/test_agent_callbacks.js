/**
 * Tests for the Agent callbacks: their order, arguments and robustness.
 *
 * @license BSD, see LICENSE.md.
 */

import {AGENT_CALLBACK_NAMES, makeAbortError, makeAsk, makeBody, makeEventAgent, makeHttpError,
  makeKalkerTool, makeMock, makeMockModel, makeModel, makeRecordingTool, makeToolCallBody,
  getRejection, tick} from "test_helpers";

/** Reply asking for the calculate tool with 5 + 5. */
const ASK_CALCULATE = makeAsk([["calculate", {expression: "5 + 5"}]]);

/**
 * Run a function with console.error silenced.
 *
 * @param {function(): Promise<void>} run Function to run.
 * @return {Promise<void>} Resolves once the function finishes and console.error is restored.
 */
async function withSilencedErrors(run) {
  const original = console.error;
  console.error = () => {};
  try {
    await run();
  } finally {
    console.error = original;
  }
}

/**
 * Register the Agent callback tests with QUnit.
 */
function buildAgentCallbackTests() {
  QUnit.module("Agent callbacks", function () {
    QUnit.test("single answer", async function (assert) {
      const {agent, events} = makeEventAgent(makeMockModel([{content: "10"}]), []);
      await agent.send("hi").getCompleteLog();
      assert.deepEqual(events, ["thinkingStart", "thinkingEnd", "response"]);
    });

    QUnit.test("single answer with reasoning", async function (assert) {
      const model = makeMockModel([{content: "10", reasoning: "Add."}]);
      const {agent, events} = makeEventAgent(model, []);
      await agent.send("hi").getCompleteLog();
      assert.deepEqual(
        events,
        ["thinkingStart", "thinkingEnd", "reasoning", "response"],
      );
    });

    QUnit.test("one round of tools with auto-approve", async function (assert) {
      const model = makeMockModel([ASK_CALCULATE, {content: "10"}]);
      const {agent, events} = makeEventAgent(model, [makeKalkerTool()]);
      await agent.send("hi").getCompleteLog();
      assert.deepEqual(events, [
        "thinkingStart", "thinkingEnd", "toolExecuting:calculate", "toolResults",
        "thinkingStart", "thinkingEnd", "response",
      ]);
    });

    QUnit.test("reasoning fires before tools run", async function (assert) {
      const model = makeMockModel([{reasoning: "Need math.", ...ASK_CALCULATE}, {content: "10"}]);
      const {agent, events} = makeEventAgent(model, [makeKalkerTool()]);
      await agent.send("hi").getCompleteLog();
      assert.deepEqual(events.slice(0, 4), [
        "thinkingStart", "thinkingEnd", "reasoning", "toolExecuting:calculate",
      ]);
    });

    QUnit.test("two calls with manual approval", async function (assert) {
      const seen = [];
      const model = makeMockModel([
        makeAsk([["a", {n: 1}], ["b", {n: 2}]]),
        {content: "Both."},
      ]);
      const tools = [makeRecordingTool("a", seen), makeRecordingTool("b", seen)];
      const {agent, events, requests} = makeEventAgent(model, tools, (b) => {
        b.setAutoApprove(false);
      });
      const turn = agent.send("hi");
      await tick();
      assert.deepEqual(
        events,
        ["thinkingStart", "thinkingEnd", "toolProposal:a", "toolProposal:b"],
      );

      requests[1].approve();
      requests[0].approve();
      await turn.getCompleteLog();
      assert.deepEqual(events.slice(2), [
        "toolProposal:a", "toolProposal:b", "toolExecuting:a", "toolExecuting:b", "toolResults",
        "thinkingStart", "thinkingEnd", "response",
      ]);
    });

    QUnit.test("transient failure then success", async function (assert) {
      const model = makeMockModel([{retries: 1, content: "ok"}]);
      const {agent, events} = makeEventAgent(model, []);
      const turn = agent.send("hi");
      await turn.getCompleteLog();
      assert.deepEqual(
        events,
        ["thinkingStart", "retry", "thinkingEnd", "response"],
      );
      assert.strictEqual(turn.getRetryCount(), 1);
      assert.strictEqual(turn.getError().getIsPresent(), false);
    });

    QUnit.test("retries add up over rounds", async function (assert) {
      const model = makeMockModel([
        {retries: 1, ...ASK_CALCULATE},
        {retries: 1, content: "10"},
      ]);
      const {agent} = makeEventAgent(model, [makeKalkerTool()]);
      const turn = agent.send("hi");
      await turn.getCompleteLog();
      assert.strictEqual(turn.getRetryCount(), 2);
    });

    QUnit.test("model failure fires onError once", async function (assert) {
      const error = new Error("down");
      const {agent, events} = makeEventAgent(makeMockModel([error]), []);
      const turn = agent.send("hi");
      assert.strictEqual(await getRejection(turn.getCompleteLog()), error);
      await tick();
      assert.deepEqual(events, ["thinkingStart", "thinkingEnd", "error"]);
      assert.strictEqual(turn.getError().getValue(), error);
      assert.notOk(turn.isCancelled());
    });

    QUnit.test("model failure after a retry", async function (assert) {
      const error = Object.assign(new Error("down"), {retries: 1});
      const {agent, events} = makeEventAgent(makeMockModel([error]), []);
      const turn = agent.send("hi");
      await getRejection(turn.getCompleteLog());
      assert.deepEqual(events, ["thinkingStart", "retry", "thinkingEnd", "error"]);
      assert.strictEqual(turn.getRetryCount(), 1);
    });

    QUnit.test("cancel in the model call", async function (assert) {
      const model = makeMockModel([{hold: true}]);
      const {agent, events} = makeEventAgent(model, []);
      const turn = agent.send("hi");
      await tick();
      turn.cancel();
      const error = await getRejection(turn.getCompleteLog());
      assert.strictEqual(error.name, "AbortError");
      await tick();
      assert.deepEqual(events, ["thinkingStart", "thinkingEnd"]);
      assert.strictEqual(turn.getError().getIsPresent(), false);
    });

    QUnit.test("cancel while awaiting approval", async function (assert) {
      const model = makeMockModel([ASK_CALCULATE, {content: "10"}]);
      const {agent, events} = makeEventAgent(model, [makeKalkerTool()], (b) => {
        b.setAutoApprove(false);
      });
      const turn = agent.send("hi");
      await tick();
      turn.cancel();
      await getRejection(turn.getCompleteLog());
      await tick();
      assert.deepEqual(events, ["thinkingStart", "thinkingEnd", "toolProposal:calculate"]);
    });

    QUnit.test("denial", async function (assert) {
      const model = makeMockModel([ASK_CALCULATE, {content: "10"}]);
      const {agent, events, requests} = makeEventAgent(model, [makeKalkerTool()], (b) => {
        b.setAutoApprove(false);
      });
      const turn = agent.send("hi");
      await tick();
      requests[0].deny();
      await getRejection(turn.getCompleteLog());
      await tick();
      assert.deepEqual(events, ["thinkingStart", "thinkingEnd", "toolProposal:calculate"]);
    });

    QUnit.test("every callback receives the same Turn", async function (assert) {
      const model = makeMockModel([ASK_CALCULATE, {content: "10"}]);
      const {agent, turns} = makeEventAgent(model, [makeKalkerTool()]);
      const turn = agent.send("hi");
      await turn.getCompleteLog();
      assert.ok(turns.length > 0);
      assert.ok(turns.every((x) => x === turn));
    });

    QUnit.test("onToolExecuting receives a pre-approved request", async function (assert) {
      const model = makeMockModel([ASK_CALCULATE, {content: "10"}]);
      const {agent, requests} = makeEventAgent(model, [makeKalkerTool()]);
      await agent.send("hi").getCompleteLog();
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(requests[0].getId(), "call_1");
      assert.strictEqual(requests[0].getName(), "calculate");
      assert.deepEqual(requests[0].getArguments(), {expression: "5 + 5"});
      assert.strictEqual(requests[0].getStatus(), "approved");
      assert.strictEqual(requests[0].getReason(), "");
    });

    QUnit.test("checkpoint fires once, at the limit, with the summary", async function (assert) {
      const model = makeMockModel([ASK_CALCULATE, {content: "Summary."}]);
      const seen = [];
      const {agent} = makeEventAgent(model, [makeKalkerTool()], (b) => {
        b.setTurnMaxTools(1);
        b.setOnCheckpoint((turn) => seen.push([
          turn.getResponses().map((x) => x.getType()),
          turn.isCheckpoint(),
        ]));
      });
      const turn = agent.send("hi");
      await turn.getCompleteLog();
      assert.deepEqual(seen, [[["toolCall", "chat"], true]]);
    });

    QUnit.test("checkpoint does not fire for a normal answer", async function (assert) {
      const model = makeMockModel([ASK_CALCULATE, {content: "10"}]);
      const {agent, events} = makeEventAgent(model, [makeKalkerTool()]);
      await agent.send("hi").getCompleteLog();
      assert.notOk(events.includes("checkpoint"));
    });

    QUnit.test("throwing callbacks do not break the turn", async function (assert) {
      await withSilencedErrors(async () => {
        const model = makeMockModel([{reasoning: "r", ...ASK_CALCULATE}, {content: "10"}]);
        const {agent} = makeEventAgent(model, [makeKalkerTool()], (b) => {
          AGENT_CALLBACK_NAMES.forEach((name) => b["setOn" + name](() => {
            throw new Error("callback " + name);
          }));
        });
        const log = await agent.send("hi").getCompleteLog();
        assert.deepEqual(log.map((x) => x.getType()), ["reasoning", "toolCall", "chat"]);
      });
    });

    QUnit.test("a throwing error callback still rejects with the model error", async function (
      assert,
    ) {
      await withSilencedErrors(async () => {
        const error = new Error("down");
        const {agent} = makeEventAgent(makeMockModel([error]), [], (b) => {
          b.setOnError(() => {
            throw new Error("callback");
          });
        });
        assert.strictEqual(await getRejection(agent.send("hi").getCompleteLog()), error);
      });
    });

    QUnit.test("an async rejecting callback does not become unhandled", async function (assert) {
      let unhandled = false;
      const handler = () => {
        unhandled = true;
      };
      window.addEventListener("unhandledrejection", handler);
      await withSilencedErrors(async () => {
        const {agent} = makeEventAgent(makeMockModel([{content: "x"}]), [], (b) => {
          b.setOnResponse(async () => {
            throw new Error("late");
          });
        });
        await agent.send("hi").getCompleteLog();
        await tick();
        await tick();
      });
      window.removeEventListener("unhandledrejection", handler);
      assert.notOk(unhandled);
    });

    QUnit.test("thinking events fire once per round", async function (assert) {
      const model = makeMockModel([ASK_CALCULATE, ASK_CALCULATE, {content: "10"}]);
      const {agent, events} = makeEventAgent(model, [makeKalkerTool()]);
      await agent.send("hi").getCompleteLog();
      assert.strictEqual(events.filter((x) => x === "thinkingStart").length, 3);
      assert.strictEqual(events.filter((x) => x === "thinkingEnd").length, 3);
      assert.strictEqual(events.filter((x) => x === "checkpoint").length, 0);
      assert.strictEqual(events.filter((x) => x === "toolResults").length, 2);
      assert.strictEqual(events.filter((x) => x === "response").length, 1);
    });

    QUnit.test("agent callbacks are independent of model callbacks", async function (assert) {
      const modelEvents = [];
      const transport = makeMock(makeBody("10"));
      const model = makeModel(transport, (b) => {
        b.setOnThinkingStart(() => modelEvents.push("modelStart"));
        b.setOnResponse(() => modelEvents.push("modelResponse"));
      });
      const {agent, events} = makeEventAgent(model, []);
      await agent.send("hi").getCompleteLog();
      assert.deepEqual(modelEvents, ["modelStart", "modelResponse"]);
      assert.deepEqual(events, ["thinkingStart", "thinkingEnd", "response"]);
    });
  });

  QUnit.module("Agent callbacks end to end", function () {
    QUnit.test("spec example with every callback and a tool round trip", async function (assert) {
      const kalkerTool = makeKalkerTool();
      const transport = makeMock([
        async () => makeToolCallBody([
          {id: "call_1", name: "calculate", arguments: {expression: "5 + 5"}},
        ], null, {reasoning: "Add."}),
        async () => makeBody("5 + 5 = 10"),
      ]);
      const {agent, events} = makeEventAgent(makeModel(transport), [kalkerTool]);
      const log = await agent.send("What is 5 + 5?").getCompleteLog();

      assert.deepEqual(events, [
        "thinkingStart", "thinkingEnd", "reasoning", "toolExecuting:calculate", "toolResults",
        "thinkingStart", "thinkingEnd", "response",
      ]);
      assert.deepEqual(log.map((x) => x.getType()), ["reasoning", "toolCall", "chat"]);
      const second = JSON.parse(transport.calls[1].message);
      assert.deepEqual(second.messages.map((x) => x.role), ["user", "assistant", "tool"]);
      assert.strictEqual(JSON.parse(second.messages[2].content).result, 10);
    });

    QUnit.test("a 503 then success fires onRetry through the seam", async function (assert) {
      const transport = makeMock([
        async () => {
          throw makeHttpError(503);
        },
        async () => makeBody("ok"),
      ]);
      const {agent, events} = makeEventAgent(makeModel(transport), []);
      const turn = agent.send("hi");
      const log = await turn.getCompleteLog();
      assert.deepEqual(
        events,
        ["thinkingStart", "retry", "thinkingEnd", "response"],
      );
      assert.strictEqual(turn.getRetryCount(), 1);
      assert.strictEqual(log[0].getPayload(), "ok");
      assert.strictEqual(transport.calls.length, 2);
    });

    QUnit.test("cancel in a request aborts the transport signal", async function (assert) {
      const transport = makeMock([(call) => new Promise((resolve, reject) => {
        call.signal.addEventListener("abort", () => reject(makeAbortError()));
      })]);
      const {agent, events} = makeEventAgent(makeModel(transport), []);
      const turn = agent.send("hi");
      await tick();
      assert.strictEqual(transport.calls.length, 1);
      assert.notOk(transport.calls[0].signal.aborted);
      turn.cancel();
      const error = await getRejection(turn.getCompleteLog());
      assert.strictEqual(error.name, "AbortError");
      assert.ok(transport.calls[0].signal.aborted);
      await tick();
      assert.deepEqual(events, ["thinkingStart", "thinkingEnd"]);
    });

    QUnit.test("manual approval with a real model", async function (assert) {
      const seen = [];
      const transport = makeMock([
        async () => makeToolCallBody([{id: "call_1", name: "a", arguments: {n: 1}}]),
        async () => makeBody("done"),
      ]);
      const {agent, events, requests} = makeEventAgent(
        makeModel(transport),
        [makeRecordingTool("a", seen)],
        (b) => b.setAutoApprove(false),
      );
      const turn = agent.send("hi");
      await tick();
      assert.deepEqual(events, ["thinkingStart", "thinkingEnd", "toolProposal:a"]);
      assert.strictEqual(requests[0].getStatus(), "pending");
      assert.deepEqual(seen, []);

      requests[0].approve();
      const log = await turn.getCompleteLog();
      assert.deepEqual(seen, [{n: 1}]);
      assert.deepEqual(log.map((x) => x.getType()), ["toolCall", "chat"]);
      assert.strictEqual(transport.calls.length, 2);
    });
  });
}

export {buildAgentCallbackTests};
