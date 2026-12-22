/**
 * Tests for Tool, ToolBuilder and ToolResult.
 *
 * @license BSD, see LICENSE.md.
 */

import {NoOpAbortSignal, ToolAbortSignal, ToolBuilder, ToolResult} from "gai";
import {
  EXPRESSION_DESCRIPTION,
  KALKER_DESCRIPTION,
  getRejection,
  makeFakeTimer,
  makeKalkerTool,
  tick,
} from "test_helpers";

/**
 * Make a builder with a name, description and execute set.
 *
 * @param {function(Object): *=} execute Optional execute function.
 * @return {ToolBuilder} Builder ready to build.
 */
function makeBuilder(execute) {
  const builder = new ToolBuilder();
  builder.setName("t");
  builder.setDescription("A tool.");
  builder.setExecute(execute || (async () => "ok"));
  return builder;
}

/**
 * Register the Tool tests with QUnit.
 */
function buildToolTests() {
  QUnit.module("Tool", function () {
    QUnit.test("spec example builds a tool", function (assert) {
      const tool = makeKalkerTool();
      assert.strictEqual(tool.getName(), "calculate");
      assert.strictEqual(tool.getDescription(), KALKER_DESCRIPTION);
      assert.deepEqual(tool.getParams(), {
        type: "object",
        properties: {expression: {type: "string", description: EXPRESSION_DESCRIPTION}},
        required: ["expression"],
      });
      assert.strictEqual(typeof tool.getExecute(), "function");
      assert.strictEqual(typeof tool.getOnError(), "function");
      assert.ok(Object.isFrozen(tool));
    });

    QUnit.test("getDefinition is the OpenAI format", function (assert) {
      const definition = makeKalkerTool().getDefinition();
      assert.deepEqual(JSON.parse(JSON.stringify(definition)), {
        type: "function",
        function: {
          name: "calculate",
          description: KALKER_DESCRIPTION,
          parameters: {
            type: "object",
            properties: {expression: {type: "string", description: EXPRESSION_DESCRIPTION}},
            required: ["expression"],
          },
        },
      });
      assert.ok(Object.isFrozen(definition));
    });

    QUnit.test("run returns the execute result", async function (assert) {
      const result = await makeKalkerTool().run({expression: "5 + 5"});
      assert.ok(result instanceof ToolResult);
      assert.ok(Object.isFrozen(result));
      assert.deepEqual(JSON.parse(result.getText()), {
        success: true,
        expression: "5 + 5",
        result: 10,
      });
      assert.strictEqual(result.getIsError(), false);
    });

    QUnit.test("run turns a failure into the onError text", async function (assert) {
      const result = await makeKalkerTool().run({expression: "5 / 0"});
      assert.deepEqual(JSON.parse(result.getText()), {
        success: false,
        error: "Calculation failed: Division by zero",
      });
      assert.strictEqual(result.getIsError(), true);
    });

    QUnit.test("default onError reports the message", async function (assert) {
      const builder = makeBuilder(async () => {
        throw new Error("boom");
      });
      const result = await builder.build().run({});
      assert.deepEqual(JSON.parse(result.getText()), {success: false, error: "boom"});
      assert.strictEqual(result.getIsError(), true);
    });

    QUnit.test("non-string results are coerced", async function (assert) {
      const objectResult = await makeBuilder(async () => ({a: 1})).build().run({});
      assert.strictEqual(objectResult.getText(), "{\"a\":1}");
      const numberResult = await makeBuilder(() => 5).build().run({});
      assert.strictEqual(numberResult.getText(), "5");
      assert.strictEqual(numberResult.getIsError(), false);
    });

    QUnit.test("undefined and null results become empty text", async function (assert) {
      const undefinedResult = await makeBuilder(async () => undefined).build().run({});
      assert.strictEqual(undefinedResult.getText(), "");
      assert.strictEqual(undefinedResult.getIsError(), false);
      const nullResult = await makeBuilder(async () => null).build().run({});
      assert.strictEqual(nullResult.getText(), "");
    });

    QUnit.test("a result which cannot be written as JSON is an error", async function (assert) {
      const circular = {};
      circular.self = circular;
      const result = await makeBuilder(async () => circular).build().run({});
      assert.strictEqual(result.getIsError(), true);
    });

    QUnit.test("a thrown non-Error is wrapped", async function (assert) {
      const builder = makeBuilder(async () => {
        throw "plain text";
      });
      const result = await builder.build().run({});
      assert.deepEqual(JSON.parse(result.getText()), {success: false, error: "plain text"});
    });

    QUnit.test("a synchronous throw is an error result", async function (assert) {
      const builder = makeBuilder(() => {
        throw new Error("sync");
      });
      const result = await builder.build().run({});
      assert.strictEqual(result.getIsError(), true);
    });

    QUnit.test("a throwing onError falls back to the default", async function (assert) {
      const builder = makeBuilder(async () => {
        throw new Error("boom");
      });
      builder.setOnError(() => {
        throw new Error("worse");
      });
      const result = await builder.build().run({});
      assert.deepEqual(JSON.parse(result.getText()), {success: false, error: "boom"});
      assert.strictEqual(result.getIsError(), true);
    });

    QUnit.test("a non-string onError result falls back to the default", async function (assert) {
      const builder = makeBuilder(async () => {
        throw new Error("boom");
      });
      builder.setOnError(() => 5);
      const result = await builder.build().run({});
      assert.deepEqual(JSON.parse(result.getText()), {success: false, error: "boom"});
    });

    QUnit.test("name rules", function (assert) {
      const builder = new ToolBuilder();
      ["calculate", "run_query", "a-b", "A1", "x".repeat(64)].forEach((name) => {
        builder.setName(name);
        assert.strictEqual(builder.getName().getValue(), name);
      });
      ["", " ", "has space", "dot.name", "x".repeat(65), null, 5].forEach((name) => {
        assert.throws(() => builder.setName(name), /Name/, `rejects ${name}`);
      });
    });

    QUnit.test("builder validates its other setters", function (assert) {
      const builder = new ToolBuilder();
      assert.throws(() => builder.setDescription(""), /Description/);
      assert.throws(() => builder.setDescription(null), /Description/);
      assert.throws(() => builder.setExecute("x"), /Execute/);
      assert.throws(() => builder.setOnError(null), /OnError/);
    });

    QUnit.test("build requires name, description and execute", function (assert) {
      const builder = new ToolBuilder();
      assert.throws(() => builder.build(), /Name must be set\./);
      builder.setName("t");
      assert.throws(() => builder.build(), /Description must be set\./);
      builder.setDescription("A tool.");
      assert.throws(() => builder.build(), /Execute must be set\./);
      builder.setExecute(async () => "ok");
      assert.strictEqual(builder.build().getName(), "t");
    });

    QUnit.test("params default to the empty object schema", function (assert) {
      const tool = makeBuilder().build();
      assert.deepEqual(tool.getParams(), {type: "object", properties: {}});
    });

    QUnit.test("params must be an object schema", function (assert) {
      const builder = new ToolBuilder();
      assert.throws(() => builder.setParams(null), /Params/);
      assert.throws(() => builder.setParams("x"), /Params/);
      assert.throws(() => builder.setParams([]), /Params/);
      assert.throws(() => builder.setParams({properties: {}}), /Params/);
      assert.throws(() => builder.setParams({type: "string"}), /Params/);
      const circular = {type: "object"};
      circular.self = circular;
      assert.throws(() => builder.setParams(circular), /JSON/);
    });

    QUnit.test("params are a deep frozen copy", function (assert) {
      const params = {type: "object", properties: {a: {type: "string", description: "d"}}};
      const builder = makeBuilder();
      builder.setParams(params);
      const tool = builder.build();
      params.properties.a.type = "number";
      assert.strictEqual(tool.getParams().properties.a.type, "string");
      assert.ok(Object.isFrozen(tool.getParams()));
      assert.ok(Object.isFrozen(tool.getParams().properties.a));
    });

    QUnit.test("builder changes after build do not affect the tool", async function (assert) {
      const builder = makeBuilder();
      const tool = builder.build();
      builder.setName("other");
      builder.setDescription("Other.");
      builder.setExecute(async () => "changed");
      assert.strictEqual(tool.getName(), "t");
      assert.strictEqual(tool.getDescription(), "A tool.");
      assert.strictEqual((await tool.run({})).getText(), "ok");
    });

    QUnit.test("execute receives an AbortSignal as the second argument", async function (assert) {
      const signals = [];
      const tool = makeBuilder(async (args, signal) => {
        signals.push(signal);
        return "ok";
      }).build();
      await tool.run({}, new AbortController().signal);
      await tool.run({});
      assert.ok(signals[0] instanceof AbortSignal);
      assert.ok(signals[1] instanceof AbortSignal);
      assert.notOk(signals[0].aborted);
    });

    QUnit.test("execute functions taking one argument still work", async function (assert) {
      const tool = makeBuilder((args) => "got " + args.n).build();
      assert.strictEqual((await tool.run({n: 1}, new AbortController().signal)).getText(), "got 1");
    });

    QUnit.test("the signal aborts when the parent signal aborts", async function (assert) {
      const signals = [];
      const releases = [];
      const tool = makeBuilder(async (args, signal) => {
        signals.push(signal);
        await new Promise((resolve) => releases.push(resolve));
        return "late";
      }).build();
      const parent = new AbortController();
      const pending = tool.run({}, parent.signal);
      await tick();
      assert.notOk(signals[0].aborted);

      parent.abort();
      const result = await pending;
      assert.ok(signals[0].aborted);
      assert.ok(result.getIsError());
      assert.strictEqual(JSON.parse(result.getText()).error, "Request was cancelled.");
      releases.forEach((x) => x());
    });

    QUnit.test("an abort goes through onError", async function (assert) {
      const builder = makeBuilder(() => new Promise(() => {}));
      builder.setOnError((error) => `custom ${error.name}`);
      const parent = new AbortController();
      const pending = builder.build().run({}, parent.signal);
      parent.abort();
      const result = await pending;
      assert.strictEqual(result.getText(), "custom AbortError");
      assert.ok(result.getIsError());
    });

    QUnit.test("a tool which ignores the signal still returns promptly", async function (assert) {
      let ran = 0;
      const tool = makeBuilder(() => {
        ran += 1;
        return new Promise(() => {});
      }).build();
      const parent = new AbortController();
      const pending = tool.run({}, parent.signal);
      parent.abort();
      assert.ok((await pending).getIsError());
      assert.strictEqual(ran, 1);
    });

    QUnit.test("an already aborted signal does not run execute", async function (assert) {
      let ran = 0;
      const tool = makeBuilder(async () => {
        ran += 1;
        return "ok";
      }).build();
      const parent = new AbortController();
      parent.abort();
      const result = await tool.run({}, parent.signal);
      assert.ok(result.getIsError());
      assert.strictEqual(ran, 0);
    });

    QUnit.test("run rejects a signal which is not an AbortSignal", async function (assert) {
      const tool = makeBuilder().build();
      const error = await getRejection(tool.run({}, "notasignal"));
      assert.strictEqual(error.message, "Signal must be an abort signal.");
    });

    QUnit.test("run accepts a duck typed signal with accessors", async function (assert) {
      let listener = null;
      let removed = 0;
      const fake = {
        getAborted: () => false,
        getReason: () => undefined,
        addAbortListener: (l) => {
          listener = l;
        },
        removeAbortListener: () => {
          removed += 1;
        },
      };
      const tool = makeBuilder(() => new Promise(() => {})).build();
      const pending = tool.run({}, fake);
      await tick();
      listener();
      const result = await pending;
      assert.ok(result.getIsError());
      assert.deepEqual(JSON.parse(result.getText()), {
        success: false,
        error: "Request was cancelled.",
      });
      assert.strictEqual(removed, 1);
    });

    QUnit.test("run accepts a duck typed native-like signal", async function (assert) {
      const listeners = [];
      const fake = {
        aborted: false,
        addEventListener: (type, l) => listeners.push(l),
        removeEventListener: () => {},
      };
      const tool = makeBuilder(() => new Promise(() => {})).build();
      const pending = tool.run({}, fake);
      await tick();
      listeners[0]();
      assert.ok((await pending).getIsError());
    });

    QUnit.test("ToolAbortSignal reflects the wrapped signal", function (assert) {
      const controller = new AbortController();
      const signal = new ToolAbortSignal(controller.signal);
      let calls = 0;
      const listener = () => {
        calls += 1;
      };
      signal.addAbortListener(listener);
      assert.strictEqual(signal.getAborted(), false);
      assert.strictEqual(signal.getReason(), undefined);
      controller.abort("why");
      assert.strictEqual(signal.getAborted(), true);
      assert.strictEqual(signal.getReason(), "why");
      assert.strictEqual(calls, 1);
      assert.ok(Object.isFrozen(signal));
    });

    QUnit.test("ToolAbortSignal removes listeners", function (assert) {
      const controller = new AbortController();
      const signal = new ToolAbortSignal(controller.signal);
      let calls = 0;
      const listener = () => {
        calls += 1;
      };
      signal.addAbortListener(listener);
      signal.removeAbortListener(listener);
      controller.abort();
      assert.strictEqual(calls, 0);
    });

    QUnit.test("NoOpAbortSignal never aborts and ignores listeners", function (assert) {
      const signal = new NoOpAbortSignal();
      signal.addAbortListener(() => {});
      signal.removeAbortListener(() => {});
      assert.strictEqual(signal.getAborted(), false);
      assert.strictEqual(signal.getReason(), undefined);
      assert.ok(Object.isFrozen(signal));
    });

    QUnit.test("there is no execute timeout by default", function (assert) {
      const builder = makeBuilder();
      assert.strictEqual(builder.getExecuteTimeout().getIsPresent(), false);
      assert.strictEqual(builder.build().getExecuteTimeout().getIsPresent(), false);
    });

    QUnit.test("setExecuteTimeout validates, clear removes it", function (assert) {
      const builder = makeBuilder();
      [0, -1, 1.5, "5", null, NaN].forEach((x) => {
        assert.throws(() => builder.setExecuteTimeout(x), /positive integer/);
      });
      builder.setExecuteTimeout(5);
      assert.strictEqual(builder.getExecuteTimeout().getValue(), 5);
      const tool = builder.build();
      builder.clearExecuteTimeout();
      assert.strictEqual(builder.getExecuteTimeout().getIsPresent(), false);
      assert.strictEqual(tool.getExecuteTimeout().getValue(), 5);
    });

    QUnit.test("a timeout aborts the signal and fails the call", async function (assert) {
      const timer = makeFakeTimer();
      const signals = [];
      const builder = makeBuilder(async (args, signal) => {
        signals.push(signal);
        await new Promise(() => {});
      });
      builder.setName("slowpoke");
      builder.setExecuteTimeout(3);
      builder._setTimer(timer);
      let seenError = null;
      builder.setOnError((error) => {
        seenError = error;
        return "timed out text";
      });
      const pending = builder.build().run({});
      await tick();
      assert.strictEqual(timer.timers.length, 1);
      assert.strictEqual(timer.timers[0].millis, 3000);
      timer.fireAll();
      const result = await pending;

      assert.ok(signals[0].aborted);
      assert.ok(result.getIsError());
      assert.strictEqual(result.getText(), "timed out text");
      assert.strictEqual(seenError.name, "TimeoutError");
      assert.strictEqual(seenError.message, "Tool slowpoke timed out after 3 seconds.");
    });

    QUnit.test("the timer is cleared and not used without a timeout", async function (assert) {
      const timer = makeFakeTimer();
      const withTimeout = makeBuilder();
      withTimeout.setExecuteTimeout(2);
      withTimeout._setTimer(timer);
      await withTimeout.build().run({});
      assert.ok(timer.timers[0].cleared);

      const without = makeBuilder();
      without._setTimer(timer);
      await without.build().run({});
      assert.strictEqual(timer.timers.length, 1);
    });

    QUnit.test("the parent signal listener is removed after a run", async function (assert) {
      const parent = new AbortController();
      const signals = [];
      const tool = makeBuilder(async (args, signal) => {
        signals.push(signal);
        return "ok";
      }).build();
      await tool.run({}, parent.signal);
      parent.abort();
      assert.notOk(signals[0].aborted);
    });

    QUnit.test("a timeout does not affect a call which finished first", async function (assert) {
      const timer = makeFakeTimer();
      const builder = makeBuilder();
      builder.setExecuteTimeout(2);
      builder._setTimer(timer);
      const result = await builder.build().run({});
      timer.fireAll();
      assert.notOk(result.getIsError());
      assert.strictEqual(result.getText(), "ok");
    });

    QUnit.test("getDefinition is unchanged by a timeout", function (assert) {
      const plain = makeBuilder();
      const timed = makeBuilder();
      timed.setExecuteTimeout(10);
      assert.deepEqual(timed.build().getDefinition(), plain.build().getDefinition());
    });

    QUnit.test("setters replace prior values", function (assert) {
      const builder = new ToolBuilder();
      builder.setName("one");
      builder.setName("two");
      const onError = () => "x";
      builder.setOnError(onError);
      builder.setOnError(() => "y");
      assert.strictEqual(builder.getName().getValue(), "two");
      assert.notStrictEqual(builder.getOnError(), onError);
    });
  });
}

export {buildToolTests};
