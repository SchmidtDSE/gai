/**
 * Tests for shared validation helpers.
 *
 * @license BSD, see LICENSE.md.
 */

import {isObject} from "validation";

/**
 * Register the validation tests with QUnit.
 */
function buildValidationTests() {
  QUnit.module("Validation", function () {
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
  });
}

export {buildValidationTests};
