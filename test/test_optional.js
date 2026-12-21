/**
 * Tests for Optional, makeEmpty and makeOptionalOf.
 *
 * @license BSD, see LICENSE.md.
 */

import {Optional, makeEmpty, makeOptionalOf} from "gai";

/**
 * Register the Optional tests with QUnit.
 */
function buildOptionalTests() {
  QUnit.module("Optional", function () {
    QUnit.test("makeEmpty is empty", function (assert) {
      const opt = makeEmpty();
      assert.strictEqual(opt.isPresent(), false);
      assert.strictEqual(makeEmpty(), makeEmpty(), "shares the empty instance");
    });

    QUnit.test("makeOptionalOf requires a value", function (assert) {
      assert.throws(() => makeOptionalOf(null), /non-null/);
      assert.throws(() => makeOptionalOf(undefined), /non-null/);
      assert.strictEqual(makeOptionalOf(5).isPresent(), true);
    });

    QUnit.test("get returns the value or throws", function (assert) {
      assert.strictEqual(makeOptionalOf("x").get(), "x");
      assert.throws(() => makeEmpty().get(), /Optional is empty/);
    });

    QUnit.test("getOrDefault returns the value or the default", function (assert) {
      assert.strictEqual(makeOptionalOf("x").getOrDefault("fallback"), "x");
      assert.strictEqual(makeEmpty().getOrDefault("fallback"), "fallback");
      assert.strictEqual(makeEmpty().getOrDefault(null), null);
      assert.strictEqual(makeEmpty().getOrDefault(undefined), undefined);
    });

    QUnit.test("getOrDo calls the fallback only when empty", function (assert) {
      let calls = 0;
      const fallback = () => {
        calls += 1;
        return "fallback";
      };
      assert.strictEqual(makeOptionalOf("x").getOrDo(fallback), "x");
      assert.strictEqual(calls, 0);
      assert.strictEqual(makeEmpty().getOrDo(fallback), "fallback");
      assert.strictEqual(calls, 1);
      assert.strictEqual(new Optional(true, null).getOrDo(fallback), "fallback");
      assert.strictEqual(calls, 2);
      assert.throws(() => makeEmpty().getOrDo(5), /function/);
    });

    QUnit.test("Optionals are frozen", function (assert) {
      assert.ok(Object.isFrozen(makeEmpty()));
      assert.ok(Object.isFrozen(makeOptionalOf("x")));
    });
  });
}

export {buildOptionalTests};
