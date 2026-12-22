/**
 * Tests for ModelBuilder validation, getters and immutability.
 *
 * @license BSD, see LICENSE.md.
 */

import {ModelBuilder} from "gai";

/** Values which are never valid numbers, booleans or functions. */
const JUNK = [null, undefined, "x", {}, []];

/**
 * Assert that a setter throws for each value.
 *
 * @param {Object} assert QUnit assert.
 * @param {function(*): void} setter Function applying the value.
 * @param {Array<*>} values Invalid values.
 */
function assertAllThrow(assert, setter, values) {
  values.forEach((value) => {
    assert.throws(() => setter(value), "rejects " + JSON.stringify(value));
  });
}

/**
 * Register the option tests with QUnit.
 */
function buildModelOptionsTests() {
  QUnit.module("Model options", function () {
    QUnit.test("defaults", function (assert) {
      const model = new ModelBuilder().build();
      assert.strictEqual(model.getTemperature().getIsPresent(), false);
      assert.strictEqual(model.getTopP().getIsPresent(), false);
      assert.strictEqual(model.getSeed().getIsPresent(), false);
      assert.strictEqual(model.getMaxTokens().getValue(), 16000);
      assert.strictEqual(model.getReasoningSettings().getIsOmitted(), true);
      assert.strictEqual(model.getReasoningSettings().getValue().getIsPresent(), false);
      assert.strictEqual(model.getPromptCache(), false);
      assert.strictEqual(model.getResponseTimeout().getValue(), 300);
      assert.deepEqual(model.getClientHeaderHosts(), []);
      assert.strictEqual(model.getReasoningType(), "OpenRouter");
      assert.ok(Number.isInteger(model.getSessionId()) && model.getSessionId() > 0);
      assert.strictEqual(typeof model.getOnResponse(), "function");
    });

    QUnit.test("getters return set values", function (assert) {
      const builder = new ModelBuilder();
      builder.setTemperature(1.5);
      builder.setTopP(0.25);
      builder.setSeed(-3);
      builder.setMaxTokens(10);
      builder.setReasoningLevel("high");
      builder.setPromptCache(true);
      builder.setResponseTimeout(7);
      builder.setClientHeaderHosts(["a.io"]);
      builder.setReasoningType("vLLM");
      builder.setSessionId(99);
      const callback = () => {};
      builder.setOnThinkingStart(callback);
      builder.setOnThinkingEnd(callback);
      builder.setOnReasoning(callback);
      builder.setOnResponse(callback);
      builder.setOnError(callback);
      builder.setOnRetry(callback);
      const model = builder.build();
      assert.strictEqual(model.getTemperature().getValue(), 1.5);
      assert.strictEqual(model.getTopP().getValue(), 0.25);
      assert.strictEqual(model.getSeed().getValue(), -3);
      assert.strictEqual(model.getMaxTokens().getValue(), 10);
      assert.strictEqual(model.getReasoningSettings().getValue().getValue(), "high");
      assert.strictEqual(model.getReasoningSettings().getIsOmitted(), false);
      assert.strictEqual(model.getPromptCache(), true);
      assert.strictEqual(model.getResponseTimeout().getValue(), 7);
      assert.deepEqual(model.getClientHeaderHosts(), ["a.io"]);
      assert.strictEqual(model.getReasoningType(), "vLLM");
      assert.strictEqual(model.getSessionId(), 99);
      assert.strictEqual(model.getOnThinkingStart(), callback);
      assert.strictEqual(model.getOnThinkingEnd(), callback);
      assert.strictEqual(model.getOnReasoning(), callback);
      assert.strictEqual(model.getOnResponse(), callback);
      assert.strictEqual(model.getOnError(), callback);
      assert.strictEqual(model.getOnRetry(), callback);
    });

    QUnit.test("temperature and top p are clearable", function (assert) {
      const builder = new ModelBuilder();
      builder.setTemperature(0.7);
      builder.setTopP(0.5);
      builder.clearTemperature();
      builder.clearTopP();
      const model = builder.build();
      assert.strictEqual(model.getTemperature().getIsPresent(), false);
      assert.strictEqual(model.getTopP().getIsPresent(), false);
    });

    QUnit.test("reasoning level round trip", function (assert) {
      const builder = new ModelBuilder();
      assert.strictEqual(builder.getReasoningSettings().getIsOmitted(), true);
      builder.setReasoningLevel("high");
      assert.strictEqual(builder.getReasoningSettings().getIsOmitted(), false);
      assert.strictEqual(builder.getReasoningSettings().getValue().getValue(), "high");
      builder.omitReasoning();
      assert.strictEqual(builder.getReasoningSettings().getIsOmitted(), true);
      assert.strictEqual(builder.getReasoningSettings().getValue().getIsPresent(), false);
      builder.setReasoningLevel("none");
      assert.strictEqual(builder.getReasoningSettings().getIsOmitted(), false);
      assert.strictEqual(builder.getReasoningSettings().getValue().getValue(), "none");
      assert.strictEqual(builder.build().getReasoningSettings().getValue().getValue(), "none");
    });

    QUnit.test("reasoning level validation", function (assert) {
      const builder = new ModelBuilder();
      assertAllThrow(assert, (x) => builder.setReasoningLevel(x),
        [...JUNK, "HIGH", "medium-ish", "", 3]);
      ["none", "minimal", "low", "medium", "high", "xhigh", "max"].forEach((level) => {
        builder.setReasoningLevel(level);
        assert.strictEqual(builder.getReasoningSettings().getValue().getValue(), level);
      });
    });

    QUnit.test("temperature validation", function (assert) {
      const builder = new ModelBuilder();
      assertAllThrow(assert, (x) => builder.setTemperature(x), [...JUNK, -0.1, 2.1, NaN, Infinity]);
      builder.setTemperature(0);
      builder.setTemperature(2);
      assert.ok(true);
    });

    QUnit.test("top p validation", function (assert) {
      const builder = new ModelBuilder();
      assertAllThrow(assert, (x) => builder.setTopP(x), [...JUNK, 0, -1, 1.1, NaN]);
      builder.setTopP(1);
      builder.setTopP(0.01);
      assert.ok(true);
    });

    QUnit.test("seed validation and clear", function (assert) {
      const builder = new ModelBuilder();
      assertAllThrow(assert, (x) => builder.setSeed(x), [...JUNK, 1.5, NaN]);
      builder.setSeed(5);
      builder.clearSeed();
      assert.strictEqual(builder.build().getSeed().getIsPresent(), false);
    });

    QUnit.test("max tokens validation and clear", function (assert) {
      const builder = new ModelBuilder();
      assertAllThrow(assert, (x) => builder.setMaxTokens(x), [...JUNK, 0, -1, 1.5, NaN]);
      builder.clearMaxTokens();
      assert.strictEqual(builder.build().getMaxTokens().getIsPresent(), false);
    });

    QUnit.test("boolean flags validation", function (assert) {
      const builder = new ModelBuilder();
      assertAllThrow(assert, (x) => builder.setPromptCache(x), [...JUNK, 0, 1]);
    });

    QUnit.test("response timeout validation and clear", function (assert) {
      const builder = new ModelBuilder();
      assertAllThrow(assert, (x) => builder.setResponseTimeout(x), [...JUNK, 0, -5, 2.5, NaN]);
      builder.clearResponseTimeout();
      assert.strictEqual(builder.build().getResponseTimeout().getIsPresent(), false);
    });

    QUnit.test("client header hosts validation", function (assert) {
      const builder = new ModelBuilder();
      assertAllThrow(assert, (x) => builder.setClientHeaderHosts(x), [
        ...JUNK.filter((x) => !Array.isArray(x)),
        [1],
        [""],
        ["a.io", null],
      ]);
      builder.setClientHeaderHosts([]);
      assert.ok(true);
    });

    QUnit.test("session id validation and random", function (assert) {
      const builder = new ModelBuilder();
      assertAllThrow(assert, (x) => builder.setSessionId(x), [...JUNK, 0, -1, 1.5, NaN]);
      builder.setSessionId(5);
      builder.useRandomSessionId();
      const id = builder.build().getSessionId();
      assert.ok(Number.isInteger(id) && id >= 1 && id <= 2147483647);
      assert.notStrictEqual(id, 5);
    });

    QUnit.test("callbacks must be functions", function (assert) {
      const builder = new ModelBuilder();
      const setters = [
        "setOnThinkingStart",
        "setOnThinkingEnd",
        "setOnReasoning",
        "setOnResponse",
        "setOnError",
        "setOnRetry",
      ];
      setters.forEach((name) => {
        assertAllThrow(assert, (x) => builder[name](x), JUNK);
      });
    });

    QUnit.test("built models are immutable", function (assert) {
      const hosts = ["a.io"];
      const builder = new ModelBuilder();
      builder.setClientHeaderHosts(hosts);
      builder.setTemperature(0.5);
      const model = builder.build();

      builder.setTemperature(1);
      builder.clearMaxTokens();
      hosts.push("b.io");

      assert.strictEqual(model.getTemperature().getValue(), 0.5);
      assert.strictEqual(model.getMaxTokens().getValue(), 16000);
      assert.deepEqual(model.getClientHeaderHosts(), ["a.io"]);
      assert.ok(Object.isFrozen(model));
      assert.ok(Object.isFrozen(model.getClientHeaderHosts()));
      assert.throws(() => model.getClientHeaderHosts().push("c.io"));
    });
  });
}

export {buildModelOptionsTests};
