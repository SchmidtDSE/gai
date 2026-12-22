/**
 * Tests for Optional, makeEmpty, makeOptionalOf and assertGiven.
 *
 * @license BSD, see LICENSE.md.
 */

import {Optional, makeEmpty, makeOptionalOf} from "gai";
import {assertGiven} from "../js/support.js";

/**
 * Register the Optional tests with QUnit.
 */
function buildSupportTests() {
  QUnit.module("Optional", function () {
    QUnit.test("makeEmpty is empty", function (assert) {
      const opt = makeEmpty();
      assert.strictEqual(opt.getIsPresent(), false);
      assert.strictEqual(makeEmpty(), makeEmpty(), "shares the empty instance");
    });

    QUnit.test("makeOptionalOf requires a value", function (assert) {
      assert.throws(() => makeOptionalOf(null), /must not be null or undefined/);
      assert.throws(() => makeOptionalOf(undefined), /must not be null or undefined/);
      assert.strictEqual(makeOptionalOf(5).getIsPresent(), true);
    });

    QUnit.test("assertGiven rejects only null and undefined", function (assert) {
      assert.throws(() => assertGiven(null, "Count"), /Count must not be null/);
      assert.throws(() => assertGiven(undefined, "Count"), /Count must not be null/);
      [0, "", false].forEach((x) => assertGiven(x, "Count"));
    });

    QUnit.test("getValue returns the value or throws", function (assert) {
      assert.strictEqual(makeOptionalOf("x").getValue(), "x");
      assert.throws(() => makeEmpty().getValue(), /Optional is empty/);
    });

    QUnit.test("getValueOrDefault returns the value or the default", function (assert) {
      assert.strictEqual(makeOptionalOf("x").getValueOrDefault("fallback"), "x");
      assert.strictEqual(makeEmpty().getValueOrDefault("fallback"), "fallback");
      assert.strictEqual(makeEmpty().getValueOrDefault(null), null);
      assert.strictEqual(makeEmpty().getValueOrDefault(undefined), undefined);
    });

    QUnit.test("getValueOrDo calls the fallback only when empty", function (assert) {
      let calls = 0;
      const fallback = () => {
        calls += 1;
        return "fallback";
      };
      assert.strictEqual(makeOptionalOf("x").getValueOrDo(fallback), "x");
      assert.strictEqual(calls, 0);
      assert.strictEqual(makeEmpty().getValueOrDo(fallback), "fallback");
      assert.strictEqual(calls, 1);
      assert.strictEqual(new Optional(true, null).getValueOrDo(fallback), "fallback");
      assert.strictEqual(calls, 2);
      assert.throws(() => makeEmpty().getValueOrDo(5), /function/);
    });

    QUnit.test("doIfAbsent runs the action only when empty", function (assert) {
      const seen = [];
      const present = makeOptionalOf("x");
      const empty = makeEmpty();
      present.doIfAbsent(() => seen.push("absent"));
      empty.doIfAbsent(() => seen.push("absent"));
      assert.deepEqual(seen, ["absent"]);
      assert.throws(() => makeEmpty().doIfAbsent(5), /function/);
    });

    QUnit.test("doIf runs the present or absent branch and returns its result", function (assert) {
      const onX = (x) => "present:" + x;
      assert.strictEqual(makeOptionalOf("x").doIf(onX, () => "absent"), "present:x");
      assert.strictEqual(makeEmpty().doIf(onX, () => "absent"), "absent");
      assert.throws(() => makeEmpty().doIf(5, () => "absent"), /ifPresent/);
      assert.throws(() => makeEmpty().doIf((x) => x, 5), /ifAbsent/);
    });

    QUnit.test("doIfPresent runs the action only when present", function (assert) {
      const seen = [];
      const present = makeOptionalOf("x");
      const empty = makeEmpty();
      present.doIfPresent((x) => seen.push("present:" + x));
      empty.doIfPresent((x) => seen.push("empty:" + x));
      assert.deepEqual(seen, ["present:x"]);
      assert.throws(() => makeEmpty().doIfPresent(5), /function/);
    });

    QUnit.test("Optionals are frozen", function (assert) {
      assert.ok(Object.isFrozen(makeEmpty()));
      assert.ok(Object.isFrozen(makeOptionalOf("x")));
    });
  });
}

export {buildSupportTests};
