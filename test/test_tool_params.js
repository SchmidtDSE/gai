/**
 * Tests for ToolObjectParamsBuilder.
 *
 * @license BSD, see LICENSE.md.
 */

import {ToolBuilder, ToolObjectParamsBuilder, ToolProperty, ToolPropertyBuilder} from "gai";
import {EXPRESSION_DESCRIPTION} from "test_helpers";

/**
 * Build a property with the given type and optional configuration.
 *
 * @param {string} type Property type.
 * @param {function(ToolPropertyBuilder): void=} configure Optional extra configuration.
 * @return {ToolProperty} The property.
 */
function makeProperty(type, configure) {
  const builder = new ToolPropertyBuilder();
  builder.setName("p");
  builder.setType(type);
  builder.setDescription("Desc.");
  if (configure) {
    configure(builder);
  }
  return builder.build();
}

/**
 * Build the schema of a single property.
 *
 * @param {ToolProperty} property The property.
 * @return {Object} Schema of the params which hold only that property.
 */
function schemaOf(property) {
  const builder = new ToolObjectParamsBuilder();
  builder.addToolProperty(property);
  return builder.build();
}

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

    QUnit.test("enum and default", function (assert) {
      const property = makeProperty("string", (b) => {
        b.setEnumValues(["meters", "feet"]);
        b.setDefaultValue("meters");
        b.setRequired(true);
      });
      assert.deepEqual(schemaOf(property), {
        type: "object",
        properties: {
          p: {type: "string", description: "Desc.", enum: ["meters", "feet"], default: "meters"},
        },
        required: ["p"],
      });
      assert.deepEqual(property.getEnumValues().getValue(), ["meters", "feet"]);
      assert.strictEqual(property.getDefaultValue().getValue(), "meters");
    });

    QUnit.test("numeric and boolean enums and defaults", function (assert) {
      const number = makeProperty("integer", (b) => {
        b.setEnumValues([1, 2, 3]);
        b.setDefaultValue(2);
      });
      assert.deepEqual(schemaOf(number).properties.p.enum, [1, 2, 3]);
      const flag = makeProperty("boolean", (b) => b.setDefaultValue(false));
      assert.strictEqual(schemaOf(flag).properties.p.default, false);
      assert.notOk("enum" in schemaOf(flag).properties.p);
    });

    QUnit.test("array of scalars", function (assert) {
      const property = makeProperty("array", (b) => b.setItemsType("string"));
      assert.deepEqual(schemaOf(property).properties.p, {
        type: "array",
        description: "Desc.",
        items: {type: "string"},
      });
      assert.strictEqual(property.getItemsType().getValue(), "string");
      assert.strictEqual(property.getItemsParams().getIsPresent(), false);
    });

    QUnit.test("array of objects", function (assert) {
      const item = new ToolObjectParamsBuilder();
      item.addProperty(true, "name", "string", "Name.");
      const property = makeProperty("array", (b) => b.setItemsParams(item.build()));
      assert.deepEqual(schemaOf(property).properties.p, {
        type: "array",
        description: "Desc.",
        items: {
          type: "object",
          properties: {name: {type: "string", description: "Name."}},
          required: ["name"],
        },
      });
      assert.strictEqual(property.getItemsType().getIsPresent(), false);
    });

    QUnit.test("setting items params replaces the items type and back", function (assert) {
      const item = new ToolObjectParamsBuilder();
      const builder = new ToolPropertyBuilder();
      builder.setItemsType("string");
      builder.setItemsParams(item.build());
      assert.strictEqual(builder.getItemsType().getIsPresent(), false);
      builder.setItemsType("number");
      assert.strictEqual(builder.getItemsParams().getIsPresent(), false);
    });

    QUnit.test("nested object", function (assert) {
      const inner = new ToolObjectParamsBuilder();
      inner.addProperty(true, "lat", "number", "Latitude.");
      inner.addProperty(false, "lon", "number", "Longitude.");
      const property = makeProperty("object", (b) => b.setObjectParams(inner.build()));
      assert.deepEqual(schemaOf(property).properties.p, {
        type: "object",
        description: "Desc.",
        properties: {
          lat: {type: "number", description: "Latitude."},
          lon: {type: "number", description: "Longitude."},
        },
        required: ["lat"],
      });
      assert.ok(Object.isFrozen(property.getObjectParams().getIsPresent()));
    });

    QUnit.test("nested object without required omits it", function (assert) {
      const inner = new ToolObjectParamsBuilder();
      inner.addProperty(false, "lon", "number", "Longitude.");
      const property = makeProperty("object", (b) => b.setObjectParams(inner.build()));
      assert.notOk("required" in schemaOf(property).properties.p);
    });

    QUnit.test("property builder validates its setters", function (assert) {
      const builder = new ToolPropertyBuilder();
      assert.throws(() => builder.setName(""), /Name/);
      assert.throws(() => builder.setType("date"), /Type must be one of/);
      assert.throws(() => builder.setDescription(" "), /Description/);
      assert.throws(() => builder.setRequired("yes"), /Required must be a boolean/);
      assert.throws(() => builder.setEnumValues("a"), /Enum values must be an array/);
      assert.throws(() => builder.setEnumValues([]), /must not be empty/);
      assert.throws(() => builder.setEnumValues([{}]), /strings, numbers or booleans/);
      assert.throws(() => builder.setEnumValues(["a", "a"]), /duplicates/);
      assert.throws(() => builder.setDefaultValue(null), /Default value must be/);
      assert.throws(() => builder.setItemsType("array"), /Items type must be one of/);
      assert.throws(() => builder.setItemsParams({type: "string"}), /Items params/);
      assert.throws(() => builder.setObjectParams([]), /Object params/);
    });

    QUnit.test("property builder build validates the combination", function (assert) {
      const fail = (type, configure, pattern) => {
        assert.throws(() => makeProperty(type, configure), pattern);
      };
      const object = new ToolObjectParamsBuilder().build();
      fail("array", (b) => b.setEnumValues(["a"]), /Enum values are only allowed for scalar/);
      fail("string", (b) => b.setEnumValues([1]), /Enum values must all be of type string/);
      fail("integer", (b) => b.setEnumValues([1.5]), /Enum values must all be of type integer/);
      fail("object", (b) => b.setDefaultValue("a"), /default value is only allowed for scalar/);
      fail("string", (b) => b.setDefaultValue(1), /Default value must be of type string/);
      fail("string", (b) => {
        b.setEnumValues(["a", "b"]);
        b.setDefaultValue("c");
      }, /one of the enum values/);
      fail("array", null, /needs an items type or items params/);
      fail("string", (b) => b.setItemsType("string"), /Items are only allowed for arrays/);
      fail("string", (b) => b.setItemsParams(object), /Items are only allowed for arrays/);
      fail("object", null, /needs object params/);
      fail("string", (b) => b.setObjectParams(object), /Object params are only allowed/);
    });

    QUnit.test("property builder requires name, type and description", function (assert) {
      const builder = new ToolPropertyBuilder();
      assert.throws(() => builder.build(), /Name must be set/);
      builder.setName("p");
      assert.throws(() => builder.build(), /Type must be set/);
      builder.setType("string");
      assert.throws(() => builder.build(), /Description must be set/);
      builder.setDescription("d");
      assert.strictEqual(builder.build().getRequired(), false);
    });

    QUnit.test("clearEnumValues and clearDefaultValue", function (assert) {
      const builder = new ToolPropertyBuilder();
      builder.setName("p");
      builder.setType("string");
      builder.setDescription("d");
      builder.setEnumValues(["a"]);
      builder.setDefaultValue("a");
      builder.clearEnumValues();
      builder.clearDefaultValue();
      assert.strictEqual(builder.getEnumValues().getIsPresent(), false);
      assert.strictEqual(builder.getDefaultValue().getIsPresent(), false);
      const schema = schemaOf(builder.build()).properties.p;
      assert.deepEqual(schema, {type: "string", description: "d"});
    });

    QUnit.test("properties and schemas are immutable", function (assert) {
      const property = makeProperty("string", (b) => b.setEnumValues(["a", "b"]));
      assert.ok(Object.isFrozen(property));
      assert.ok(Object.isFrozen(property.getEnumValues().getIsPresent()));
      const schema = schemaOf(property);
      assert.ok(Object.isFrozen(schema.properties.p));
      assert.ok(Object.isFrozen(schema.properties.p.enum));

      const values = ["x"];
      const builder = new ToolPropertyBuilder();
      builder.setEnumValues(values);
      values.push("y");
      assert.deepEqual(builder.getEnumValues().getValue(), ["x"]);
    });

    QUnit.test("duplicate names across addProperty and addToolProperty", function (assert) {
      const builder = new ToolObjectParamsBuilder();
      builder.addProperty(true, "p", "string", "d");
      assert.throws(() => builder.addToolProperty(makeProperty("string")), /already added/);
      const other = new ToolObjectParamsBuilder();
      other.addToolProperty(makeProperty("string"));
      assert.throws(() => other.addProperty(true, "p", "string", "d"), /already added/);
      assert.throws(() => other.addToolProperty("p"), /must be a ToolProperty/);
    });

    QUnit.test("addProperty creates a ToolProperty from the builder", function (assert) {
      const builder = new ToolObjectParamsBuilder();
      builder.addProperty(true, "a", "string", "d");
      const property = builder.getProperties()[0];
      assert.ok(property instanceof ToolProperty);
      assert.strictEqual(property.getEnumValues().getIsPresent(), false);
      assert.strictEqual(property.getDefaultValue().getIsPresent(), false);
      assert.strictEqual(property.getObjectParams().getIsPresent(), false);
      assert.throws(() => builder.addProperty(true, "b", "array", "d"), /Type must be one of/);
    });

    QUnit.test("a combined schema is accepted by ToolBuilder and sent as JSON", function (assert) {
      const inner = new ToolObjectParamsBuilder();
      inner.addProperty(true, "city", "string", "City.");
      const builder = new ToolObjectParamsBuilder();
      builder.addProperty(true, "query", "string", "Query.");
      builder.addToolProperty(makeProperty("string", (b) => {
        b.setName("unit");
        b.setEnumValues(["m", "ft"]);
        b.setDefaultValue("m");
      }));
      builder.addToolProperty(makeProperty("array", (b) => {
        b.setName("tags");
        b.setItemsType("string");
      }));
      builder.addToolProperty(makeProperty("object", (b) => {
        b.setName("place");
        b.setObjectParams(inner.build());
      }));

      const toolBuilder = new ToolBuilder();
      toolBuilder.setName("t");
      toolBuilder.setDescription("d");
      toolBuilder.setExecute(async () => "ok");
      toolBuilder.setParams(builder.build());
      const parameters = JSON.parse(JSON.stringify(toolBuilder.build().getDefinition()))
        .function.parameters;
      assert.deepEqual(parameters, {
        type: "object",
        properties: {
          query: {type: "string", description: "Query."},
          unit: {type: "string", description: "Desc.", enum: ["m", "ft"], default: "m"},
          tags: {type: "array", description: "Desc.", items: {type: "string"}},
          place: {
            type: "object",
            description: "Desc.",
            properties: {city: {type: "string", description: "City."}},
            required: ["city"],
          },
        },
        required: ["query"],
      });
    });
  });
}

export {buildToolParamsTests};
