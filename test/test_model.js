/**
 * Tests for the minimal Model.
 *
 * @license BSD, see LICENSE.md.
 */

import {ModelBuilder, FetchTransportStrategy, TransportResponse} from "gai";
import {makeEmpty, makeOptionalOf} from "gai";
import {makeToolCallBody} from "test_helpers";

/** Content returned by the mocked model. */
const CANNED_CONTENT = "5 + 5 = 10";

/**
 * Create a mock transport strategy which records calls.
 *
 * @param {string} body Raw response body to resolve.
 * @return {Object} Strategy with a calls array.
 */
function makeMock(body) {
  const calls = [];
  return {
    calls: calls,
    send: async (url, message, method, headers) => {
      calls.push({url, message, method, headers});
      return body;
    },
  };
}

/**
 * Create a canned OpenAI style response body.
 *
 * @param {string} content Message content.
 * @return {string} JSON string.
 */
function makeBody(content) {
  return JSON.stringify({choices: [{message: {role: "assistant", content: content}}]});
}

/**
 * Check that a promise rejects.
 *
 * @param {Promise} promise The promise to check.
 * @return {Promise<Error|null>} The error or null if it resolved.
 */
async function getRejection(promise) {
  try {
    await promise;
    return null;
  } catch (e) {
    return e;
  }
}

/**
 * Register the Model tests with QUnit.
 */
function buildModelTests() {
  QUnit.module("Model", function () {
    QUnit.test("spec example runs with mocked transport", async function (assert) {
      const mock = makeMock(makeBody(CANNED_CONTENT));

      const modelBuilder = new ModelBuilder();
      modelBuilder.setEndpoint("https://openrouter.ai/api/v1");
      modelBuilder.setApiKey("sk-or-test");
      modelBuilder.setModelName("thinkingmachines/inkling-2-small");
      modelBuilder.setTransportStrategy(mock);

      const model = modelBuilder.build();

      const responsePromise = model.sendMessage("What is 5 + 5?");

      assert.strictEqual(await responsePromise.getCompleteResponse(), CANNED_CONTENT);
      assert.strictEqual(responsePromise.getUserMessage(), "What is 5 + 5?");
      assert.ok(Number.isInteger(responsePromise.getChatId()));

      assert.strictEqual(mock.calls.length, 1);
      const call = mock.calls[0];
      assert.strictEqual(call.url, "https://openrouter.ai/api/v1/chat/completions");
      assert.strictEqual(call.method, "POST");
      assert.strictEqual(call.headers["Authorization"], "Bearer sk-or-test");
      assert.strictEqual(call.headers["Content-Type"], "application/json");
      const sent = JSON.parse(call.message);
      assert.strictEqual(sent.model, "thinkingmachines/inkling-2-small");
      assert.deepEqual(sent.messages, [{role: "user", content: "What is 5 + 5?"}]);
    });

    QUnit.test("defaults", function (assert) {
      const builder = new ModelBuilder();
      builder.setTransportStrategy(makeMock(makeBody("x")));
      const model = builder.build();
      assert.strictEqual(model.getEndpoint(), "https://openrouter.ai/api/v1");
      assert.strictEqual(model.getModelName(), "thinkingmachines/inkling-2-small");
      assert.strictEqual(model.getApiKey(), "");
    });

    QUnit.test("blank key omits authorization and does not throw", async function (assert) {
      const mock = makeMock(makeBody("x"));
      const builder = new ModelBuilder();
      builder.setTransportStrategy(mock);
      await builder.build().sendMessage("hi").getCompleteResponse();
      assert.notOk("Authorization" in mock.calls[0].headers);
    });

    QUnit.test("endpoint already ending in chat completions", async function (assert) {
      const mock = makeMock(makeBody("x"));
      const builder = new ModelBuilder();
      builder.setEndpoint("https://example.com/v1/chat/completions/");
      builder.setTransportStrategy(mock);
      await builder.build().sendMessage("hi").getCompleteResponse();
      assert.strictEqual(mock.calls[0].url, "https://example.com/v1/chat/completions");
    });

    QUnit.test("invalid setter input throws", function (assert) {
      const builder = new ModelBuilder();
      assert.throws(() => builder.setEndpoint(""));
      assert.throws(() => builder.setEndpoint(5));
      assert.throws(() => builder.setApiKey(5));
      assert.throws(() => builder.setModelName(" "));
      assert.throws(() => builder.setTransportStrategy({}));
      assert.throws(() => builder.setTransportStrategy(null));
    });

    QUnit.test("empty message throws", function (assert) {
      const builder = new ModelBuilder();
      builder.setTransportStrategy(makeMock(makeBody("x")));
      const model = builder.build();
      assert.throws(() => model.sendMessage(""));
      assert.throws(() => model.sendMessage(null));
    });

    QUnit.test("transport failure rejects", async function (assert) {
      const builder = new ModelBuilder();
      builder.setTransportStrategy({send: async () => {
        throw new Error("boom");
      }});
      const prompt = builder.build().sendMessage("hi");
      const error = await getRejection(prompt.getCompleteResponse());
      assert.strictEqual(error.message, "boom");
    });

    QUnit.test("malformed response rejects", async function (assert) {
      const bodies = [
        "not json",
        "{}",
        "null",
        "5",
        JSON.stringify({choices: []}),
        JSON.stringify({choices: [null]}),
        JSON.stringify({choices: [{}]}),
        JSON.stringify({choices: [{message: {content: 5}}]}),
      ];
      for (const body of bodies) {
        const builder = new ModelBuilder();
        builder.setTransportStrategy(makeMock(body));
        const prompt = builder.build().sendMessage("hi");
        const error = await getRejection(prompt.getCompleteResponse());
        assert.ok(error !== null && error.message.includes("Malformed"), body);
      }
    });

    QUnit.test("built models are immutable and independent", function (assert) {
      const builder = new ModelBuilder();
      builder.setTransportStrategy(makeMock(makeBody("x")));
      builder.setModelName("first");
      const model = builder.build();
      builder.setModelName("second");

      assert.strictEqual(model.getModelName(), "first");
      assert.ok(Object.isFrozen(model));
    });

    QUnit.test("chat ids increase", function (assert) {
      const builder = new ModelBuilder();
      builder.setTransportStrategy(makeMock(makeBody("x")));
      const model = builder.build();
      const first = model.sendMessage("a");
      const second = model.sendMessage("b");
      assert.ok(second.getChatId() > first.getChatId());
      assert.ok(Object.isFrozen(first));
    });

    QUnit.test("fetch strategy sends request", async function (assert) {
      const original = globalThis.fetch;
      const seen = [];
      globalThis.fetch = async (url, init) => {
        seen.push({url, init});
        return new Response("ok body", {status: 200});
      };
      try {
        const strategy = new FetchTransportStrategy();
        const headers = {"X-Test": "1"};
        const result = await strategy.send("https://example.com/x", "{}", "POST", headers);
        assert.strictEqual(result, "ok body");
        assert.strictEqual(seen[0].url, "https://example.com/x");
        assert.strictEqual(seen[0].init.method, "POST");
        assert.strictEqual(seen[0].init.body, "{}");
        assert.deepEqual(seen[0].init.headers, headers);
      } finally {
        globalThis.fetch = original;
      }
    });

    QUnit.test("fetch strategy rejects on http error", async function (assert) {
      const original = globalThis.fetch;
      globalThis.fetch = async () => new Response("nope", {status: 401});
      try {
        const strategy = new FetchTransportStrategy();
        const error = await getRejection(strategy.send("https://example.com", "{}", "POST"));
        assert.strictEqual(error.status, 401);
        assert.strictEqual(error.message, "LLM API error (401): nope");
        assert.strictEqual(error.body, "nope");
      } finally {
        globalThis.fetch = original;
      }
    });

    QUnit.test("fetch strategy sendWithResponse returns status, headers and body", async function (
      assert,
    ) {
      const original = globalThis.fetch;
      globalThis.fetch = async () => new Response("ok body", {
        status: 200,
        headers: {"Mcp-Session-Id": "abc", "Content-Type": "text/plain"},
      });
      try {
        const strategy = new FetchTransportStrategy();
        const response = await strategy.sendWithResponse("https://example.com", "{}", "POST", {});
        assert.ok(response instanceof TransportResponse);
        assert.strictEqual(response.getStatus(), 200);
        assert.strictEqual(response.getHeader("mcp-session-id").getValue(), "abc");
        assert.strictEqual(response.getHeader("MCP-SESSION-ID").getValue(), "abc");
        assert.strictEqual(response.getHeader("missing").getIsPresent(), false);
        assert.strictEqual(response.getBody(), "ok body");
      } finally {
        globalThis.fetch = original;
      }
    });

    QUnit.test("fetch strategy sendWithResponse rejects with status on http error", async function (
      assert,
    ) {
      const original = globalThis.fetch;
      globalThis.fetch = async () => new Response("gone", {status: 404});
      try {
        const strategy = new FetchTransportStrategy();
        const error = await getRejection(
          strategy.sendWithResponse("https://example.com", "{}", "POST"),
        );
        assert.strictEqual(error.status, 404);
        assert.strictEqual(error.message, "LLM API error (404): gone");
        assert.strictEqual(error.body, "gone");
      } finally {
        globalThis.fetch = original;
      }
    });

    QUnit.test("fetch strategy error keeps the whole body beyond the preview", async function (
      assert,
    ) {
      const original = globalThis.fetch;
      const longBody = JSON.stringify({error: {code: -32022, message: "x".repeat(500)}});
      globalThis.fetch = async () => new Response(longBody, {status: 400});
      try {
        const strategy = new FetchTransportStrategy();
        const error = await getRejection(
          strategy.sendWithResponse("https://example.com", "{}", "POST"),
        );
        assert.strictEqual(error.status, 400);
        assert.strictEqual(error.message, "LLM API error (400): " + longBody.substring(0, 200));
        assert.strictEqual(error.body, longBody);
        const sendError = await getRejection(strategy.send("https://example.com", "{}", "POST"));
        assert.strictEqual(sendError.body, longBody);
      } finally {
        globalThis.fetch = original;
      }
    });

    QUnit.test("fetch strategy sendWithResponse passes signal and skips GET body", async function (
      assert,
    ) {
      const original = globalThis.fetch;
      const seen = [];
      globalThis.fetch = async (url, init) => {
        seen.push(init);
        return new Response("", {status: 200});
      };
      try {
        const strategy = new FetchTransportStrategy();
        const controller = new AbortController();
        await strategy.sendWithResponse("https://example.com", "x", "GET", {}, controller.signal);
        assert.strictEqual(seen[0].signal, controller.signal);
        assert.notOk("body" in seen[0]);
      } finally {
        globalThis.fetch = original;
      }
    });

    QUnit.test("TransportResponse is immutable and copies its headers", function (assert) {
      const headers = {"X-A": "1"};
      const response = new TransportResponse(201, headers, "b");
      headers["X-A"] = "2";
      headers["X-B"] = "3";
      assert.strictEqual(response.getHeader("x-a").getValue(), "1");
      assert.strictEqual(response.getHeader("x-b").getIsPresent(), false);
      assert.strictEqual(response.getHeader("constructor").getIsPresent(), false);
      assert.strictEqual(response.getStatus(), 201);
      assert.ok(Object.isFrozen(response));
    });

    QUnit.test("sendMessage prompt has no tool calls", async function (assert) {
      const builder = new ModelBuilder();
      builder.setTransportStrategy(makeMock(makeBody(CANNED_CONTENT)));
      const prompt = builder.build().sendMessage("hi");
      assert.deepEqual(prompt.getToolCalls(), []);
      await prompt.getCompleteResponse();
      assert.deepEqual(prompt.getToolCalls(), []);
    });

    QUnit.test("_sendConversation returns tool calls and sends tools", async function (assert) {
      const mock = makeMock(makeToolCallBody([{id: "c1", name: "t", arguments: {a: 1}}]));
      const builder = new ModelBuilder();
      builder.setTransportStrategy(mock);
      const tools = [{type: "function", function: {name: "t"}}];
      const messages = [
        {role: "user", content: "first"},
        {role: "assistant", content: "ok"},
        {role: "user", content: "last"},
      ];
      const prompt = builder.build()._sendConversation(messages, tools, makeEmpty());
      assert.deepEqual(prompt.getToolCalls(), []);
      assert.strictEqual(await prompt.getCompleteResponse(), "");

      const calls = prompt.getToolCalls();
      assert.ok(Object.isFrozen(calls));
      assert.deepEqual(calls.map((x) => x.getName()), ["t"]);
      assert.strictEqual(prompt.getUserMessage(), "last");

      const body = JSON.parse(mock.calls[0].message);
      assert.deepEqual(body.messages, messages);
      assert.deepEqual(body.tools, tools);
      assert.notOk("tool_choice" in body);
    });

    QUnit.test("_sendConversation validates its input", function (assert) {
      const model = new ModelBuilder().build();
      assert.throws(() => model._sendConversation([], [], makeEmpty()), /Messages/);
      assert.throws(() => model._sendConversation("x", [], makeEmpty()), /Messages/);
      const messages = [{role: "user", content: "x"}];
      assert.throws(() => model._sendConversation(messages, null, makeEmpty()));
    });

    QUnit.test("_sendConversation validates the tool choice", function (assert) {
      const model = new ModelBuilder().build();
      const messages = [{role: "user", content: "x"}];
      const tools = [{type: "function", function: {name: "t"}}];
      ["AUTO", "any", "", 5].forEach((x) => {
        assert.throws(
          () => model._sendConversation(messages, tools, makeOptionalOf(x)),
          /Tool choice must be one of: auto, required, none\./,
        );
      });
      ["auto", "required", "none"].forEach((x) => {
        assert.throws(
          () => model._sendConversation(messages, [], makeOptionalOf(x)),
          /Tool choice must be empty when there are no tools\./,
          x,
        );
      });
    });

    QUnit.test("_sendConversation sends each tool choice with tools", async function (assert) {
      const tools = [{type: "function", function: {name: "t"}}];
      for (const choice of ["auto", "required", "none"]) {
        const mock = makeMock(makeBody(CANNED_CONTENT));
        const builder = new ModelBuilder();
        builder.setTransportStrategy(mock);
        const prompt = builder.build()._sendConversation(
          [{role: "user", content: "x"}],
          tools,
          makeOptionalOf(choice),
        );
        await prompt.getCompleteResponse();
        const body = JSON.parse(mock.calls[0].message);
        assert.strictEqual(body.tool_choice, choice);
        assert.deepEqual(body.tools, tools);
      }
    });

    QUnit.test("_sendConversation omits tools and tool choice without tools", async function (
      assert,
    ) {
      const mock = makeMock(makeBody(CANNED_CONTENT));
      const builder = new ModelBuilder();
      builder.setTransportStrategy(mock);
      await builder.build()._sendConversation([{role: "user", content: "x"}], [], makeEmpty())
        .getCompleteResponse();
      const body = JSON.parse(mock.calls[0].message);
      assert.notOk("tools" in body);
      assert.notOk("tool_choice" in body);
    });

    QUnit.test("_sendConversation validates onRetry", function (assert) {
      const model = new ModelBuilder().build();
      const messages = [{role: "user", content: "x"}];
      const notFunction = makeOptionalOf("x");
      assert.throws(
        () => model._sendConversation(messages, [], makeEmpty(), notFunction),
        /onRetry/,
      );
      assert.ok(model._sendConversation(messages, [], makeEmpty()) !== null);
      const onRetry = makeOptionalOf(() => {});
      assert.ok(model._sendConversation(messages, [], makeEmpty(), onRetry) !== null);
    });
  });
}

export {buildModelTests};
