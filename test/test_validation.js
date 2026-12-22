/**
 * Tests for shared validation helpers.
 *
 * @license BSD, see LICENSE.md.
 */

import {
  getArrayOrDefault,
  getAsString,
  getJsonTextOrDefault,
  getIfNoneOrDefault,
  hasAbortAccessors,
  getStringOrDefault,
  AgentToolChoice,
  TOOL_CHOICES,
  deepFreezeJsonCopy,
  deepJsonCopy,
  isHttpUrl,
  isObject,
  isPlainObject,
  makeTimeoutAbortError,
  isScalar,
  isThenable,
  isValueOfType,
  parseJsonOrDefault,
  requireAbortSignal,
  requireHeaders,
  requireHttpUrl,
  requireResponseStrategy,
  tryParseJson,
} from "validation";

/**
 * Register the validation tests with QUnit.
 */
function buildValidationTests() {
  QUnit.module("Validation", function () {
    QUnit.test("getArrayOrDefault returns arrays and defaults non-arrays", function (assert) {
      const items = [1, 2];
      assert.strictEqual(getArrayOrDefault(items, []), items);
      assert.deepEqual(getArrayOrDefault([], [1]), []);
      assert.deepEqual(getArrayOrDefault("abc", []), []);
      assert.deepEqual(getArrayOrDefault({length: 1}, []), []);
      assert.strictEqual(getArrayOrDefault(undefined, null), null);
      assert.strictEqual(getArrayOrDefault(null, 5), 5);
    });

    QUnit.test("isThenable recognizes promises and thenables only", function (assert) {
      assert.ok(isThenable(Promise.resolve(1)));
      assert.ok(isThenable({then: () => {}}));
      const callable = () => {};
      callable.then = () => {};
      assert.ok(isThenable(callable));
      [null, undefined, 5, "then", {}, {then: 1}, () => {}].forEach((x) => {
        assert.notOk(isThenable(x));
      });
    });

    QUnit.test("TOOL_CHOICES lists the three tool choices and is frozen", function (assert) {
      assert.deepEqual([...TOOL_CHOICES], ["auto", "required", "none"]);
      assert.ok(Object.isFrozen(TOOL_CHOICES));
      assert.deepEqual([...TOOL_CHOICES], Object.values(AgentToolChoice));
    });

    QUnit.test("getIfNoneOrDefault defaults only null and undefined", function (assert) {
      assert.strictEqual(getIfNoneOrDefault(null, "none"), "none");
      assert.strictEqual(getIfNoneOrDefault(undefined, "none"), "none");
      assert.strictEqual(getIfNoneOrDefault("", "none"), "");
      assert.strictEqual(getIfNoneOrDefault(0, "none"), 0);
      assert.strictEqual(getIfNoneOrDefault(false, "none"), false);
      assert.strictEqual(getIfNoneOrDefault("abc", "none"), "abc");
    });

    QUnit.test("getStringOrDefault returns strings and defaults non-strings", function (assert) {
      assert.strictEqual(getStringOrDefault("abc", "none"), "abc");
      assert.strictEqual(getStringOrDefault("", "none"), "");
      assert.strictEqual(getStringOrDefault(5, "none"), "none");
      assert.strictEqual(getStringOrDefault(null, null), null);
      assert.strictEqual(getStringOrDefault(undefined, "none", false), "none");
    });

    QUnit.test("getStringOrDefault handles emptiness", function (assert) {
      assert.strictEqual(getStringOrDefault("  ", "none", false), "none");
      assert.strictEqual(getStringOrDefault("", "none", false), "none");
      assert.strictEqual(getStringOrDefault("  ", "none", true), "  ");
      assert.strictEqual(getStringOrDefault("x", "none", false), "x");
    });

    QUnit.test("getAsString passes strings and serializes objects", function (assert) {
      assert.strictEqual(getAsString("abc"), "abc");
      assert.strictEqual(getAsString(""), "");
      assert.strictEqual(getAsString({a: 1}), "{\"a\":1}");
      assert.strictEqual(getAsString([1, 2]), "[1,2]");
    });

    QUnit.test("getAsString returns empty string for other values", function (assert) {
      assert.strictEqual(getAsString(5), "");
      assert.strictEqual(getAsString(null), "");
      assert.strictEqual(getAsString(undefined), "");
    });

    QUnit.test("isScalar accepts strings, numbers and booleans only", function (assert) {
      ["a", 0, false].forEach((x) => assert.ok(isScalar(x)));
      [null, undefined, {}, [1], () => 1].forEach((x) => assert.notOk(isScalar(x)));
    });

    QUnit.test("isValueOfType checks scalar types and rejects unknown types", function (assert) {
      assert.ok(isValueOfType("a", "string"));
      assert.ok(isValueOfType(1.5, "number"));
      assert.notOk(isValueOfType(Infinity, "number"));
      assert.ok(isValueOfType(2, "integer"));
      assert.notOk(isValueOfType(2.5, "integer"));
      assert.ok(isValueOfType(false, "boolean"));
      assert.notOk(isValueOfType("5", "number"));
      assert.notOk(isValueOfType(true, "array"));
    });

    QUnit.test("isObject accepts non-null objects", function (assert) {
      assert.ok(isObject({}));
      assert.ok(isObject({send: () => {}}));
      assert.ok(isObject([]));
    });

    QUnit.test("isObject rejects null and non-objects", function (assert) {
      assert.notOk(isObject(null));
      assert.notOk(isObject(undefined));
      assert.notOk(isObject("text"));
      assert.notOk(isObject(5));
      assert.notOk(isObject(() => {}));
    });

    QUnit.test("tryParseJson parses valid text", function (assert) {
      const result = tryParseJson("{\"a\": [1, 2]}");
      assert.ok(result.getIsValid());
      assert.deepEqual(result.getValue(), {a: [1, 2]});
      assert.strictEqual(result.getErrorMessage().getIsPresent(), false);
      assert.ok(Object.isFrozen(result));
    });

    QUnit.test("tryParseJson tells valid null from invalid text", function (assert) {
      const valid = tryParseJson("null");
      assert.ok(valid.getIsValid());
      assert.strictEqual(valid.getValue(), null);

      const invalid = tryParseJson("{oops");
      assert.notOk(invalid.getIsValid());
      assert.strictEqual(invalid.getValue(), null);
      assert.ok(invalid.getErrorMessage().getIsPresent());
      assert.strictEqual(typeof invalid.getErrorMessage().getValue(), "string");
      assert.notOk(tryParseJson(undefined).getIsValid());
    });

    QUnit.test("parseJsonOrDefault parses valid text and defaults invalid text", function (assert) {
      assert.deepEqual(parseJsonOrDefault("{\"a\": 1}", null), {a: 1});
      assert.strictEqual(parseJsonOrDefault("null", 5), null);
      assert.strictEqual(parseJsonOrDefault("{oops", 5), 5);
      assert.strictEqual(parseJsonOrDefault(undefined, "none"), "none");
    });

    QUnit.test("getJsonTextOrDefault keeps valid text, defaults invalid", function (assert) {
      assert.strictEqual(getJsonTextOrDefault("{\"a\": 1}", "{}"), "{\"a\": 1}");
      assert.strictEqual(getJsonTextOrDefault("{oops", "{}"), "{}");
      assert.strictEqual(getJsonTextOrDefault(undefined, "{}"), "{}");
    });

    QUnit.test("requireAbortSignal accepts signal-like objects only", function (assert) {
      const accessors = {
        getAborted: () => false,
        getReason: () => undefined,
        addAbortListener: () => {},
        removeAbortListener: () => {},
      };
      const nativeLike = {
        aborted: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      requireAbortSignal(new AbortController().signal, "Signal");
      requireAbortSignal(accessors, "Signal");
      requireAbortSignal(nativeLike, "Signal");
      const noFlag = {addEventListener: () => {}, removeEventListener: () => {}};
      const noAdd = {aborted: false, removeEventListener: () => {}};
      const noRemove = {aborted: false, addEventListener: () => {}};
      const badFlag = {aborted: "no", addEventListener: () => {}, removeEventListener: () => {}};
      const rejected = [
        "signal",
        null,
        undefined,
        {},
        {aborted: false},
        new AbortController(),
        noFlag,
        noAdd,
        noRemove,
        badFlag,
      ];
      rejected.forEach((x) => {
        assert.throws(() => requireAbortSignal(x, "Signal"), /Signal must be an abort signal\./);
      });
      assert.expect(rejected.length);
    });

    QUnit.test("requireResponseStrategy needs a sendWithResponse function", function (assert) {
      requireResponseStrategy({sendWithResponse: () => {}});
      [null, undefined, {}, {send: () => {}}, {sendWithResponse: 5}, "x"].forEach((x) => {
        assert.throws(
          () => requireResponseStrategy(x),
          /Transport strategy must be an object with a sendWithResponse function\./,
        );
      });
      assert.expect(6);
    });

    QUnit.test("requireHeaders accepts plain objects of strings only", function (assert) {
      requireHeaders({}, "Headers");
      requireHeaders({A: "1", B: ""}, "Headers");
      assert.throws(() => requireHeaders(null, "Headers"), /Headers must be an object.*Was not/);
      assert.throws(() => requireHeaders("a", "Headers"), /Was not an object/);
      assert.throws(() => requireHeaders(["a"], "Headers"), /Was an array/);
      assert.throws(() => requireHeaders({A: 1}, "Mine"), /Mine must be.*Value of A was not/);
      assert.throws(() => requireHeaders({A: "1", B: null}, "Headers"), /Value of B was not/);
    });

    QUnit.test("requireHeaders rejects line breaks and bad names", function (assert) {
      requireHeaders({"X-Custom_1": "a\tb c"}, "Headers");
      assert.throws(
        () => requireHeaders({A: "x\r\nB: y"}, "Headers"),
        /Value of A had a line break/,
      );
      assert.throws(() => requireHeaders({A: "x\ny"}, "Headers"), /line break or control/);
      assert.throws(() => requireHeaders({A: "x\u0000"}, "Headers"), /line break or control/);
      assert.throws(() => requireHeaders({"A B": "x"}, "Headers"), /not a valid header name/);
      assert.throws(() => requireHeaders({"A:B": "x"}, "Headers"), /not a valid header name/);
      assert.throws(() => requireHeaders({"": "x"}, "Headers"), /not a valid header name/);
    });

    QUnit.test("isPlainObject excludes null, arrays and primitives", function (assert) {
      assert.true(isPlainObject({}));
      assert.true(isPlainObject({a: 1}));
      [null, undefined, [], [1], "a", 5, () => 1].forEach((x) => {
        assert.false(isPlainObject(x));
      });
    });

    QUnit.test("deepFreezeJsonCopy copies and freezes deeply or throws", function (assert) {
      const source = {a: {b: [1, {c: 2}]}};
      const copy = deepFreezeJsonCopy(source, "Value");
      assert.deepEqual(copy, source);
      assert.notStrictEqual(copy, source);
      assert.true(Object.isFrozen(copy));
      assert.true(Object.isFrozen(copy.a));
      assert.true(Object.isFrozen(copy.a.b));
      assert.true(Object.isFrozen(copy.a.b[1]));
      assert.false(Object.isFrozen(source.a));

      const cyclic = {};
      cyclic.self = cyclic;
      assert.throws(() => deepFreezeJsonCopy(cyclic, "Mine"), /Mine must be JSON serializable\./);
      assert.throws(() => deepFreezeJsonCopy(undefined, "Mine"), /Mine must be JSON/);
    });

    QUnit.test("deepJsonCopy makes an independent mutable copy or throws", function (assert) {
      const source = {a: {b: [1, {c: 2}]}};
      const copy = deepJsonCopy(source, "Value");
      assert.deepEqual(copy, source);
      assert.notStrictEqual(copy.a, source.a);
      assert.notStrictEqual(copy.a.b[1], source.a.b[1]);
      assert.false(Object.isFrozen(copy));
      assert.false(Object.isFrozen(copy.a.b));

      copy.a.b[1].c = 3;
      assert.strictEqual(source.a.b[1].c, 2);

      const cyclic = {};
      cyclic.self = cyclic;
      assert.throws(() => deepJsonCopy(cyclic, "Mine"), /Mine must be JSON serializable\./);
      assert.throws(() => deepJsonCopy(undefined, "Mine"), /Mine must be JSON/);
    });

    QUnit.test("makeTimeoutAbortError names the error TimeoutError", function (assert) {
      const error = makeTimeoutAbortError("Too slow.");
      assert.ok(error instanceof Error);
      assert.strictEqual(error.name, "TimeoutError");
      assert.strictEqual(error.message, "Too slow.");
    });

    QUnit.test("isHttpUrl and requireHttpUrl accept http and https only", function (assert) {
      assert.true(isHttpUrl("http://localhost:8000/mcp"));
      assert.true(isHttpUrl("https://example.com"));
      ["ftp://example.com", "example.com", "", "javascript:alert(1)", null, 5].forEach((x) => {
        assert.false(isHttpUrl(x));
        assert.throws(() => requireHttpUrl(x, "Url"), /Url must be an http or https URL\./);
      });
      requireHttpUrl("https://example.com", "Url");
    });

    QUnit.test("hasAbortAccessors detects the accessor style only", function (assert) {
      const accessors = {
        getAborted: () => false,
        getReason: () => undefined,
        addAbortListener: () => {},
        removeAbortListener: () => {},
      };
      assert.ok(hasAbortAccessors(accessors));
      assert.notOk(hasAbortAccessors(new AbortController().signal));
      assert.notOk(hasAbortAccessors(null));
      assert.notOk(hasAbortAccessors({getAborted: () => false}));
    });
  });
}

export {buildValidationTests};
