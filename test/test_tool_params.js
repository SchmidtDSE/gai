/**
 * Tests for ToolObjectParamsBuilder.
 *
 * @license BSD, see LICENSE.md.
 */

import {ToolBuilder, ToolObjectParamsBuilder, ToolProperty} from "gai";
import {EXPRESSION_DESCRIPTION} from "test_helpers";

/**
 * Register the ToolObjectParamsBuilder tests with QUnit.
 */
function buildToolParamsTests() {
  QUnit.module("ToolObjectParamsBuilder", function () {
    QUnit.test("spec example", function (assert) {
      const paramsBuilder = new ToolObjectParamsBuilder();
      paramsBuilder.addProperty(
        true, // Required
        "expression", // Name
        "string", // Type
        EXPRESSION_DESCRIPTION, // Full description
      );
      const kalkerParams = paramsBuilder.build();

      assert.deepEqual(kalkerParams, {
        type: "object",
        properties: {expression: {type: "string", description: EXPRESSION_DESCRIPTION}},
        required: ["expression"],
      });
    });

    QUnit.test("mixed required order and types", function (assert) {
      const builder = new ToolObjectParamsBuilder();
      builder.addProperty(false, "limit", "number", "Limit.");
      builder.addProperty(true, "sql", "string", "Query.");
      builder.addProperty(true, "count", "integer", "Count.");
      builder.addProperty(false, "verbose", "boolean", "Verbose.");
      const params = builder.build();
      assert.deepEqual(params.required, ["sql", "count"]);
      assert.deepEqual(Object.keys(params.properties), ["limit", "sql", "count", "verbose"]);
      assert.strictEqual(params.properties.verbose.type, "boolean");
    });

    QUnit.test("required is omitted when empty", function (assert) {
      const builder = new ToolObjectParamsBuilder();
      builder.addProperty(false, "limit", "number", "Limit.");
      assert.notOk("required" in builder.build());
    });

    QUnit.test("zero properties gives the no argument schema", function (assert) {
      assert.deepEqual(new ToolObjectParamsBuilder().build(), {type: "object", properties: {}});
    });

    QUnit.test("addProperty validates", function (assert) {
      const builder = new ToolObjectParamsBuilder();
      assert.throws(() => builder.addProperty("yes", "a", "string", "d"), /Required/);
      assert.throws(() => builder.addProperty(true, "", "string", "d"), /Name/);
      assert.throws(() => builder.addProperty(true, 5, "string", "d"), /Name/);
      assert.throws(() => builder.addProperty(true, "a", "array", "d"), /Type/);
      assert.throws(() => builder.addProperty(true, "a", "object", "d"), /Type/);
      assert.throws(() => builder.addProperty(true, "a", "string", " "), /Description/);
      builder.addProperty(true, "a", "string", "d");
      assert.throws(() => builder.addProperty(false, "a", "number", "d"), /already added/);
      assert.strictEqual(builder.getProperties().length, 1);
    });

    QUnit.test("properties are immutable views", function (assert) {
      const builder = new ToolObjectParamsBuilder();
      builder.addProperty(true, "a", "string", "d");
      const properties = builder.getProperties();
      assert.ok(Object.isFrozen(properties));
      assert.ok(properties[0] instanceof ToolProperty);
      assert.ok(Object.isFrozen(properties[0]));
      assert.strictEqual(properties[0].getName(), "a");
      assert.strictEqual(properties[0].getType(), "string");
      assert.strictEqual(properties[0].getDescription(), "d");
      assert.strictEqual(properties[0].getRequired(), true);
    });

    QUnit.test("output is frozen and later changes do not affect it", function (assert) {
      const builder = new ToolObjectParamsBuilder();
      builder.addProperty(true, "a", "string", "d");
      const params = builder.build();
      builder.addProperty(true, "b", "string", "d");
      assert.ok(Object.isFrozen(params));
      assert.ok(Object.isFrozen(params.properties));
      assert.ok(Object.isFrozen(params.required));
      assert.deepEqual(Object.keys(params.properties), ["a"]);
    });

    QUnit.test("output is accepted by ToolBuilder.setParams", function (assert) {
      const builder = new ToolObjectParamsBuilder();
      builder.addProperty(true, "a", "string", "d");
      const toolBuilder = new ToolBuilder();
      toolBuilder.setParams(builder.build());
      assert.deepEqual(toolBuilder.getParams(), builder.build());
    });
  });
}

export {buildToolParamsTests};
