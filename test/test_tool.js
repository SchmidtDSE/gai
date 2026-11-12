/**
 * Tests for Tool, ToolBuilder and ToolResult.
 *
 * @license BSD, see LICENSE.md.
 */

import {ToolBuilder, ToolResult} from "gai";
import {EXPRESSION_DESCRIPTION, KALKER_DESCRIPTION, makeKalkerTool} from "test_helpers";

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
        assert.strictEqual(builder.getName(), name);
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

    QUnit.test("setters replace prior values", function (assert) {
      const builder = new ToolBuilder();
      builder.setName("one");
      builder.setName("two");
      const onError = () => "x";
      builder.setOnError(onError);
      builder.setOnError(() => "y");
      assert.strictEqual(builder.getName(), "two");
      assert.notStrictEqual(builder.getOnError(), onError);
    });
  });
}

export {buildToolTests};
