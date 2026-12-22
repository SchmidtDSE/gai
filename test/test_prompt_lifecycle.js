/**
 * Tests for callbacks, retries, timeouts and cancel.
 *
 * @license BSD, see LICENSE.md.
 */

import {FetchTransportStrategy} from "gai";
import {
  getRejection,
  makeBody,
  makeFakeTimer,
  makeHttpError,
  makeMock,
  makeModel,
  tick,
} from "./test_helpers.js";

/**
 * Attach recording callbacks to a builder.
 *
 * @param {ModelBuilder} builder Builder to configure.
 * @param {Array<string>} events Array which receives event names in order.
 * @param {Array<Prompt>} prompts Array which receives the prompt of each event.
 */
function recordEvents(builder, events, prompts) {
  const names = ["ThinkingStart", "ThinkingEnd", "Reasoning", "Response", "Error", "Retry"];
  names.forEach((name) => {
    builder["setOn" + name]((prompt) => {
      events.push(name);
      prompts.push(prompt);
    });
  });
}

/**
 * Create a handler which resolves a body.
 *
 * @param {string} body Raw body.
 * @return {function(): Promise<string>} Handler.
 */
function ok(body) {
  return async () => body;
}

/**
 * Create a handler which rejects.
 *
 * @param {Error} error Error to throw.
 * @return {function(): Promise<string>} Handler.
 */
function fail(error) {
  return async () => {
    throw error;
  };
}

/**
 * Create a handler which never settles.
 *
 * @return {function(): Promise<string>} Handler.
 */
function hang() {
  return () => new Promise(() => {});
}

/**
 * Register the lifecycle tests with QUnit.
 */
function buildPromptLifecycleTests() {
  QUnit.module("Prompt lifecycle", function () {
    QUnit.test("success callback order", async function (assert) {
      const events = [];
      const prompts = [];
      const mock = makeMock([ok(makeBody("done", {reasoning: "why"}))]);
      const model = makeModel(mock, (b) => recordEvents(b, events, prompts));
      const prompt = model.sendMessage("hi");
      assert.deepEqual(events, [], "nothing fires synchronously");
      assert.strictEqual(await prompt.getCompleteResponse(), "done");
      await tick();
      assert.deepEqual(events, ["ThinkingStart", "ThinkingEnd", "Reasoning", "Response"]);
      assert.ok(prompts.every((x) => x === prompt));
      assert.strictEqual(prompt.getReasoning().getValue(), "why");
      assert.strictEqual(prompt.getError().getIsPresent(), false);
      assert.strictEqual(prompt.getRetryCount(), 0);
      assert.false(prompt.isCancelled());
    });

    QUnit.test("no reasoning callback without reasoning", async function (assert) {
      const events = [];
      const model = makeModel(makeMock(makeBody("x")), (b) => recordEvents(b, events, []));
      const prompt = model.sendMessage("hi");
      await prompt.getCompleteResponse();
      await tick();
      assert.deepEqual(events, ["ThinkingStart", "ThinkingEnd", "Response"]);
      assert.strictEqual(prompt.getReasoning().getIsPresent(), false);
    });

    QUnit.test("response promise already resolved in onResponse", async function (assert) {
      let resolved = false;
      const model = makeModel(makeMock(makeBody("x")), (b) => {
        b.setOnResponse((prompt) => {
          prompt.getCompleteResponse().then(() => {
            resolved = true;
          });
        });
      });
      await model.sendMessage("hi").getCompleteResponse();
      await tick();
      assert.true(resolved);
    });

    QUnit.test("error callback order", async function (assert) {
      const events = [];
      const prompts = [];
      const mock = makeMock([fail(makeHttpError(400))]);
      const model = makeModel(mock, (b) => recordEvents(b, events, prompts));
      const prompt = model.sendMessage("hi");
      const error = await getRejection(prompt.getCompleteResponse());
      await tick();
      assert.strictEqual(error.status, 400);
      assert.deepEqual(events, ["ThinkingStart", "ThinkingEnd", "Error"]);
      assert.strictEqual(prompt.getError().getValue(), error);
      assert.strictEqual(mock.calls.length, 1);
    });

    QUnit.test("retry callback order", async function (assert) {
      const events = [];
      const retryInfo = [];
      const mock = makeMock([fail(makeHttpError(503)), ok(makeBody("fine"))]);
      const model = makeModel(mock, (b) => {
        recordEvents(b, events, []);
        b.setOnRetry((prompt) => {
          events.push("Retry");
          retryInfo.push([prompt.getError().getValue().status, prompt.getRetryCount()]);
        });
      });
      const prompt = model.sendMessage("hi");
      assert.strictEqual(await prompt.getCompleteResponse(), "fine");
      await tick();
      assert.deepEqual(events, ["ThinkingStart", "Retry", "ThinkingEnd", "Response"]);
      assert.deepEqual(retryInfo, [[503, 1]]);
      assert.strictEqual(prompt.getError().getIsPresent(), false);
      assert.strictEqual(prompt.getRetryCount(), 1);
      assert.strictEqual(mock.calls.length, 2);
    });

    QUnit.test("throwing callback does not break the request", async function (assert) {
      const original = console.error;
      const logged = [];
      console.error = (...args) => logged.push(args);
      try {
        const model = makeModel(makeMock(makeBody("x")), (b) => {
          b.setOnThinkingStart(() => {
            throw new Error("ui bug");
          });
          b.setOnResponse(() => {
            throw new Error("ui bug");
          });
        });
        assert.strictEqual(await model.sendMessage("hi").getCompleteResponse(), "x");
        await tick();
        assert.strictEqual(logged.length, 2);
      } finally {
        console.error = original;
      }
    });
  });

  QUnit.module("Retry", function () {
    QUnit.test("503 then success", async function (assert) {
      const mock = makeMock([fail(makeHttpError(503)), ok(makeBody("a"))]);
      const prompt = makeModel(mock).sendMessage("hi");
      assert.strictEqual(await prompt.getCompleteResponse(), "a");
      assert.strictEqual(mock.calls.length, 2);
    });

    QUnit.test("429 then success", async function (assert) {
      const mock = makeMock([fail(makeHttpError(429)), ok(makeBody("a"))]);
      const prompt = makeModel(mock).sendMessage("hi");
      assert.strictEqual(await prompt.getCompleteResponse(), "a");
    });

    QUnit.test("503 twice errors after exactly one retry", async function (assert) {
      const events = [];
      const mock = makeMock([fail(makeHttpError(503))]);
      const model = makeModel(mock, (b) => recordEvents(b, events, []));
      const prompt = model.sendMessage("hi");
      const error = await getRejection(prompt.getCompleteResponse());
      await tick();
      assert.strictEqual(error.status, 503);
      assert.strictEqual(mock.calls.length, 2);
      assert.strictEqual(prompt.getRetryCount(), 1);
      assert.deepEqual(events, ["ThinkingStart", "Retry", "ThinkingEnd", "Error"]);
    });

    QUnit.test("400 and malformed bodies do not retry", async function (assert) {
      const bad = makeMock([fail(makeHttpError(400))]);
      await getRejection(makeModel(bad).sendMessage("hi").getCompleteResponse());
      assert.strictEqual(bad.calls.length, 1);

      const malformed = makeMock("not json");
      await getRejection(makeModel(malformed).sendMessage("hi").getCompleteResponse());
      assert.strictEqual(malformed.calls.length, 1);
    });

    QUnit.test("network TypeError retries", async function (assert) {
      const mock = makeMock([fail(new TypeError("Failed to fetch")), ok(makeBody("a"))]);
      const prompt = makeModel(mock).sendMessage("hi");
      assert.strictEqual(await prompt.getCompleteResponse(), "a");
      assert.strictEqual(mock.calls.length, 2);
    });
  });

  QUnit.module("Timeout", function () {
    /**
     * Wait until a fake timer has been armed.
     *
     * @param {Object} timer Fake timer.
     * @param {number} count Timers expected.
     */
    async function waitForTimers(timer, count) {
      for (let i = 0; i < 50 && timer.timers.length < count; i++) {
        await tick();
      }
    }

    QUnit.test("timeout aborts, retries once, then errors", async function (assert) {
      const timer = makeFakeTimer();
      const events = [];
      const mock = makeMock([hang()]);
      const model = makeModel(mock, (b) => {
        b._setTimer(timer);
        b.setResponseTimeout(3);
        recordEvents(b, events, []);
      });
      const prompt = model.sendMessage("hi");

      await waitForTimers(timer, 1);
      assert.strictEqual(timer.timers[0].millis, 3000);
      timer.fireAll();
      assert.true(mock.calls[0].signal.aborted);

      await waitForTimers(timer, 2);
      timer.fireAll();
      assert.true(mock.calls[1].signal.aborted);

      const error = await getRejection(prompt.getCompleteResponse());
      await tick();
      assert.strictEqual(error.message, "Request timed out after 3 seconds");
      assert.true(error.timedOut);
      assert.strictEqual(mock.calls.length, 2);
      assert.deepEqual(events, ["ThinkingStart", "Retry", "ThinkingEnd", "Error"]);
      assert.true(timer.timers.every((x) => x.cleared));
    });

    QUnit.test("timeout then success on retry", async function (assert) {
      const timer = makeFakeTimer();
      const mock = makeMock([hang(), ok(makeBody("late"))]);
      const model = makeModel(mock, (b) => b._setTimer(timer));
      const prompt = model.sendMessage("hi");
      await waitForTimers(timer, 1);
      timer.fireAll();
      assert.strictEqual(await prompt.getCompleteResponse(), "late");
    });

    QUnit.test("cleared timeout arms no timer", async function (assert) {
      const timer = makeFakeTimer();
      const model = makeModel(makeMock(makeBody("x")), (b) => {
        b._setTimer(timer);
        b.clearResponseTimeout();
      });
      await model.sendMessage("hi").getCompleteResponse();
      assert.strictEqual(timer.timers.length, 0);
    });

    QUnit.test("timer is cleared after success", async function (assert) {
      const timer = makeFakeTimer();
      const model = makeModel(makeMock(makeBody("x")), (b) => b._setTimer(timer));
      await model.sendMessage("hi").getCompleteResponse();
      assert.strictEqual(timer.timers.length, 1);
      assert.true(timer.timers[0].cleared);
    });
  });

  QUnit.module("Cancel", function () {
    QUnit.test("cancel in flight", async function (assert) {
      const events = [];
      const mock = makeMock([hang()]);
      const model = makeModel(mock, (b) => recordEvents(b, events, []));
      const prompt = model.sendMessage("hi");
      await tick();
      prompt.cancel();
      prompt.cancel();
      const error = await getRejection(prompt.getCompleteResponse());
      await tick();
      assert.strictEqual(error.name, "AbortError");
      assert.true(mock.calls[0].signal.aborted);
      assert.strictEqual(mock.calls.length, 1);
      assert.true(prompt.isCancelled());
      assert.deepEqual(events, ["ThinkingStart", "ThinkingEnd"]);
    });

    QUnit.test("cancel before the request starts", async function (assert) {
      const mock = makeMock(makeBody("x"));
      const prompt = makeModel(mock).sendMessage("hi");
      prompt.cancel();
      const error = await getRejection(prompt.getCompleteResponse());
      assert.strictEqual(error.name, "AbortError");
      assert.strictEqual(mock.calls.length, 0);
    });

    QUnit.test("cancel after completion is a no-op", async function (assert) {
      const prompt = makeModel(makeMock(makeBody("x"))).sendMessage("hi");
      await prompt.getCompleteResponse();
      prompt.cancel();
      assert.false(prompt.isCancelled());
      assert.strictEqual(await prompt.getCompleteResponse(), "x");
    });

    QUnit.test("cancel during a retry-worthy failure does not retry", async function (assert) {
      const mock = makeMock([hang(), ok(makeBody("x"))]);
      const prompt = makeModel(mock).sendMessage("hi");
      await tick();
      prompt.cancel();
      await getRejection(prompt.getCompleteResponse());
      assert.strictEqual(mock.calls.length, 1);
      assert.strictEqual(prompt.getRetryCount(), 0);
    });
  });

  QUnit.module("FetchTransportStrategy signal", function () {
    QUnit.test("signal is passed to fetch", async function (assert) {
      const original = globalThis.fetch;
      let seen = null;
      globalThis.fetch = async (url, init) => {
        seen = init.signal;
        return new Response("ok", {status: 200});
      };
      try {
        const controller = new AbortController();
        const strategy = new FetchTransportStrategy();
        await strategy.send("https://e.com", "{}", "POST", {}, controller.signal);
        assert.strictEqual(seen, controller.signal);
      } finally {
        globalThis.fetch = original;
      }
    });

    QUnit.test("aborted signal rejects with AbortError", async function (assert) {
      const original = globalThis.fetch;
      globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
      try {
        const controller = new AbortController();
        const promise = new FetchTransportStrategy().send(
          "https://e.com", "{}", "POST", {}, controller.signal,
        );
        controller.abort();
        const error = await getRejection(promise);
        assert.strictEqual(error.name, "AbortError");
      } finally {
        globalThis.fetch = original;
      }
    });
  });
}

export {buildPromptLifecycleTests};
