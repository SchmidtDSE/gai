/**
 * Tests confirming that the test harness itself runs.
 *
 * @license BSD, see LICENSE.md.
 */

function buildScaffoldTests() {
  QUnit.module("Scaffold", function () {
    QUnit.test("harness runs", function (assert) {
      assert.ok(true);
    });
  });
}

export {buildScaffoldTests};
