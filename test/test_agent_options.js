/**
 * Tests for the options, validation and getters of the Agent and its builder.
 *
 * @license BSD, see LICENSE.md.
 */

import {Agent, AgentBuilder, AgentToolChoice} from "gai";
import {AgentCallbacks} from "../js/agent.js";
import {fireCallback} from "../js/request.js";
import {AGENT_CALLBACK_NAMES, makeKalkerTool, makeMockModel, tick} from "test_helpers";

/**
 * Build a builder with a mock model set.
 *
 * @return {AgentBuilder} Builder ready to build.
 */
function makeBuilder() {
  const builder = new AgentBuilder();
  builder.setModel(makeMockModel([{content: "x"}]));
  return builder;
}

/**
 * Run a function with console.error replaced by a recorder.
 *
 * @param {function(Array<Array<*>>): Promise<void>|void} run Function given the recorded calls.
 * @return {Promise<void>} Resolves once the function finishes and console.error is restored.
 */
async function withLoggedErrors(run) {
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  try {
    await run(logged);
  } finally {
    console.error = original;
  }
}

/**
 * Register the Agent option tests with QUnit.
 */
function buildAgentOptionsTests() {
  QUnit.module("Agent options", function () {
    QUnit.test("defaults", function (assert) {
      const builder = makeBuilder();
      assert.strictEqual(builder.getTurnMaxTools().getIsPresent(), false);
      assert.strictEqual(builder.getToolChoice(), "auto");
      assert.strictEqual(builder.getAutoApprove(), true);
      const agent = builder.build();
      assert.strictEqual(agent.getTurnMaxTools().getIsPresent(), false);
      assert.strictEqual(agent.getToolChoice(), "auto");
      assert.strictEqual(agent.getAutoApprove(), true);
    });

    QUnit.test("setTurnMaxTools validates and clearTurnMaxTools removes it", function (assert) {
      const builder = makeBuilder();
      assert.throws(() => builder.setTurnMaxTools(1.5), /Turn max tools/);
      assert.throws(() => builder.setTurnMaxTools(0), /positive integer/);
      assert.throws(() => builder.setTurnMaxTools(-1), /positive integer/);
      assert.throws(() => builder.setTurnMaxTools("3"), /positive integer/);
      assert.throws(() => builder.setTurnMaxTools(null), /positive integer/);
      assert.strictEqual(builder.getTurnMaxTools().getIsPresent(), false);

      builder.setTurnMaxTools(3);
      assert.strictEqual(builder.getTurnMaxTools().getValue(), 3);
      assert.strictEqual(builder.build().getTurnMaxTools().getValue(), 3);
      builder.clearTurnMaxTools();
      assert.strictEqual(builder.getTurnMaxTools().getIsPresent(), false);
      assert.strictEqual(builder.build().getTurnMaxTools().getIsPresent(), false);
    });

    QUnit.test("setToolChoice validates exact lowercase values", function (assert) {
      const builder = makeBuilder();
      ["AUTO", "", null, 5, undefined, "any"].forEach((x) => {
        assert.throws(() => builder.setToolChoice(x), /Tool choice must be one of/);
      });
      assert.strictEqual(builder.getToolChoice(), "auto");

      ["auto", "required", "none"].forEach((x) => {
        builder.setToolChoice(x);
        assert.strictEqual(builder.getToolChoice(), x);
        assert.strictEqual(builder.build().getToolChoice(), x);
      });
    });

    QUnit.test("AgentToolChoice holds the three choices and is frozen", function (assert) {
      assert.deepEqual({...AgentToolChoice}, {AUTO: "auto", REQUIRED: "required", NONE: "none"});
      assert.ok(Object.isFrozen(AgentToolChoice));
      const builder = makeBuilder();
      Object.values(AgentToolChoice).forEach((x) => builder.setToolChoice(x));
    });

    QUnit.test("setAutoApprove validates", function (assert) {
      const builder = makeBuilder();
      ["true", 1, null, undefined].forEach((x) => {
        assert.throws(() => builder.setAutoApprove(x), /Auto approve must be a boolean/);
      });
      builder.setOnToolProposal(() => {});
      builder.setAutoApprove(false);
      assert.strictEqual(builder.getAutoApprove(), false);
      assert.strictEqual(builder.build().getAutoApprove(), false);
    });

    QUnit.test("every callback validates its argument", function (assert) {
      const builder = makeBuilder();
      AGENT_CALLBACK_NAMES.forEach((name) => {
        ["x", 5, null, undefined, {}].forEach((bad) => {
          assert.throws(() => builder["setOn" + name](bad), new RegExp(`on${name} must be`));
        });
      });
    });

    QUnit.test("every callback defaults to a no-op and round trips", function (assert) {
      const builder = makeBuilder();
      const agentBefore = builder.build();
      const turn = {};
      AGENT_CALLBACK_NAMES.forEach((name) => {
        const getter = "getOn" + name;
        assert.strictEqual(typeof builder[getter](), "function", name);
        assert.strictEqual(builder[getter]()(turn, {}), undefined, name);
        assert.strictEqual(typeof agentBefore[getter](), "function", name);

        const callback = () => {};
        builder["setOn" + name](callback);
        assert.strictEqual(builder[getter](), callback, name);
        assert.strictEqual(builder.build()[getter](), callback, name);
      });
    });

    QUnit.test("a later setter replaces the earlier callback", function (assert) {
      const builder = makeBuilder();
      const first = () => {};
      const second = () => {};
      builder.setOnCheckpoint(first);
      builder.setOnCheckpoint(second);
      assert.strictEqual(builder.build().getOnCheckpoint(), second);
    });

    QUnit.test("agent is frozen and so are its callbacks", function (assert) {
      const agent = makeBuilder().build();
      assert.ok(agent instanceof Agent);
      assert.ok(Object.isFrozen(agent));
      assert.ok(Object.isFrozen(new AgentCallbacks(makeBuilder())));
    });

    QUnit.test("later builder changes do not affect a built agent", async function (assert) {
      const builder = makeBuilder();
      const original = () => {};
      builder.setOnResponse(original);
      builder.setTurnMaxTools(2);
      builder.setToolChoice("none");
      builder.setOnToolProposal(() => {});
      builder.setAutoApprove(false);
      const agent = builder.build();

      builder.setOnResponse(() => {});
      builder.setTurnMaxTools(9);
      builder.setToolChoice("required");
      builder.setAutoApprove(true);
      builder.addTool(makeKalkerTool());

      assert.strictEqual(agent.getOnResponse(), original);
      assert.strictEqual(agent.getTurnMaxTools().getValue(), 2);
      assert.strictEqual(agent.getToolChoice(), "none");
      assert.strictEqual(agent.getAutoApprove(), false);
      assert.deepEqual(agent.getTools(), []);
    });

    QUnit.test("build throws for manual approval without onToolProposal", function (assert) {
      const builder = makeBuilder();
      builder.setAutoApprove(false);
      assert.throws(
        () => builder.build(),
        /onToolProposal must be set when autoApprove is false\./,
      );
      builder.setOnToolProposal(() => {});
      assert.ok(builder.build() instanceof Agent);
    });

    QUnit.test("setter order does not matter for the approval check", function (assert) {
      const builder = makeBuilder();
      builder.setOnToolProposal(() => {});
      builder.setAutoApprove(false);
      assert.ok(builder.build() instanceof Agent);
    });

    QUnit.test("fireCallback passes arguments", function (assert) {
      const seen = [];
      fireCallback((a, b) => seen.push([a, b]), 1, 2);
      assert.deepEqual(seen, [[1, 2]]);
    });

    QUnit.test("fireCallback swallows a throw and logs it", async function (assert) {
      await withLoggedErrors((logged) => {
        fireCallback(() => {
          throw new Error("boom");
        });
        assert.strictEqual(logged.length, 1);
        assert.strictEqual(logged[0][0], "Gai callback threw an exception");
        assert.strictEqual(logged[0][1].message, "boom");
      });
    });

    QUnit.test("fireCallback logs an async rejection without an unhandled one", async function (
      assert,
    ) {
      let unhandled = false;
      const handler = () => {
        unhandled = true;
      };
      window.addEventListener("unhandledrejection", handler);
      await withLoggedErrors(async (logged) => {
        fireCallback(async () => {
          throw new Error("late");
        });
        await tick();
        await tick();
        assert.strictEqual(logged.length, 1);
        assert.strictEqual(logged[0][1].message, "late");
      });
      window.removeEventListener("unhandledrejection", handler);
      assert.notOk(unhandled);
    });
  });
}

export {buildAgentOptionsTests};
