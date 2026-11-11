/**
 * Tests for request building, response parsing and reasoning strategies.
 *
 * @license BSD, see LICENSE.md.
 */

import {ModelBuilder} from "gai";
import {
  buildRequestBody,
  GAI_VERSION,
  buildRequestHeaders,
  isClientHeaderHost,
  parseResponse,
  isTransientError,
} from "../js/request.js";
import {
  OpenRouterReasoningStrategy,
  VllmReasoningStrategy,
  findReasoningStrategy,
} from "../js/reasoning.js";
import {makeBody, makeMock, makeModel} from "./test_helpers.js";

/**
 * Send one message with a configured builder and return the parsed request.
 *
 * @param {function(ModelBuilder): void=} configure Optional builder configuration.
 * @return {Promise<Object>} Object with body, headers, url and signal.
 */
async function sendAndCapture(configure) {
  const mock = makeMock(makeBody("ok"));
  const model = makeModel(mock, configure);
  await model.sendMessage("hello").getCompleteResponse();
  const call = mock.calls[0];
  const body = JSON.parse(call.message);
  return {body: body, headers: call.headers, url: call.url, signal: call.signal};
}

/**
 * Register the request tests with QUnit.
 */
function buildRequestTests() {
  QUnit.module("Request mapping", function () {
    QUnit.test("defaults produce the documented body", async function (assert) {
      const sent = await sendAndCapture();
      assert.deepEqual(Object.keys(sent.body).sort(), [
        "max_tokens",
        "messages",
        "model",
        "reasoning",
        "session_id",
        "temperature",
        "top_p",
        "user",
      ]);
      assert.strictEqual(sent.body.temperature, 0);
      assert.strictEqual(sent.body.top_p, 1);
      assert.strictEqual(sent.body.max_tokens, 16000);
      assert.deepEqual(sent.body.reasoning, {enabled: true});
      assert.deepEqual(sent.body.messages, [{role: "user", content: "hello"}]);
      assert.notOk("tools" in sent.body);
      assert.notOk("tool_choice" in sent.body);
    });

    QUnit.test("signal is passed as fifth argument", async function (assert) {
      const sent = await sendAndCapture();
      assert.ok(sent.signal instanceof AbortSignal);
    });

    QUnit.test("temperature and top p", async function (assert) {
      const sent = await sendAndCapture((b) => {
        b.setTemperature(0.7);
        b.setTopP(0.5);
      });
      assert.strictEqual(sent.body.temperature, 0.7);
      assert.strictEqual(sent.body.top_p, 0.5);
    });

    QUnit.test("seed only when set and clearable", async function (assert) {
      const withSeed = await sendAndCapture((b) => b.setSeed(42));
      assert.strictEqual(withSeed.body.seed, 42);
      const zero = await sendAndCapture((b) => b.setSeed(0));
      assert.strictEqual(zero.body.seed, 0);
      const cleared = await sendAndCapture((b) => {
        b.setSeed(42);
        b.clearSeed();
      });
      assert.notOk("seed" in cleared.body);
    });

    QUnit.test("max tokens set and cleared", async function (assert) {
      const set = await sendAndCapture((b) => b.setMaxTokens(50));
      assert.strictEqual(set.body.max_tokens, 50);
      const cleared = await sendAndCapture((b) => b.clearMaxTokens());
      assert.notOk("max_tokens" in cleared.body);
    });

    QUnit.test("reasoning flag", async function (assert) {
      const off = await sendAndCapture((b) => b.setReasoning(false));
      assert.deepEqual(off.body.reasoning, {enabled: false});
    });

    QUnit.test("reasoning type vLLM", async function (assert) {
      const sent = await sendAndCapture((b) => {
        b.setReasoningType("vllm");
        b.setReasoning(false);
      });
      assert.notOk("reasoning" in sent.body);
      assert.deepEqual(sent.body.chat_template_kwargs, {enable_thinking: false});
      assert.strictEqual(sent.body.enable_thinking, false);
    });

    QUnit.test("prompt cache message shapes", async function (assert) {
      const on = await sendAndCapture((b) => b.setPromptCache(true));
      assert.deepEqual(on.body.messages, [{
        role: "user",
        content: [{type: "text", text: "hello", cache_control: {type: "ephemeral"}}],
      }]);
      const off = await sendAndCapture((b) => b.setPromptCache(false));
      assert.strictEqual(off.body.messages[0].content, "hello");
    });

    QUnit.test("timeout is not sent", async function (assert) {
      const sent = await sendAndCapture((b) => b.setResponseTimeout(5));
      assert.notOk("timeout" in sent.body);
    });

    QUnit.test("X-Client header host matching", async function (assert) {
      const configure = (endpoint, hosts) => (b) => {
        b.setEndpoint(endpoint);
        b.setClientHeaderHosts(hosts);
      };
      const hosts = ["nrp-nautilus.io"];

      const sub = await sendAndCapture(configure("https://api.nrp-nautilus.io/v1", hosts));
      assert.ok(/^gai\//.test(sub.headers["X-Client"]));
      const exact = await sendAndCapture(configure("https://nrp-nautilus.io/v1", hosts));
      assert.ok("X-Client" in exact.headers);
      const evil = await sendAndCapture(configure("https://evilnrp-nautilus.io/v1", hosts));
      assert.notOk("X-Client" in evil.headers);
      const none = await sendAndCapture(configure("https://api.nrp-nautilus.io/v1", []));
      assert.notOk("X-Client" in none.headers);
    });

    QUnit.test("isClientHeaderHost handles bad urls and case", function (assert) {
      assert.false(isClientHeaderHost("not a url", ["a.io"]));
      assert.true(isClientHeaderHost("https://API.A.io/x", ["A.IO"]));
    });

    QUnit.test("session id in body", async function (assert) {
      const sent = await sendAndCapture((b) => b.setSessionId(1234));
      assert.strictEqual(sent.body.session_id, "1234");
      assert.strictEqual(sent.body.user, "1234");
    });

    QUnit.test("buildRequestHeaders without key", function (assert) {
      const builder = new ModelBuilder();
      const settings = builder.build()._settings;
      const headers = buildRequestHeaders(settings, "https://example.com");
      assert.deepEqual(headers, {"Content-Type": "application/json"});
      assert.ok(buildRequestBody(settings, "x").length > 0);
    });
  });

  QUnit.module("Reasoning strategies", function () {
    QUnit.test("OpenRouter shape and no mutation", function (assert) {
      const input = {model: "m"};
      const output = new OpenRouterReasoningStrategy().apply(input, true);
      assert.deepEqual(output, {model: "m", reasoning: {enabled: true}});
      assert.deepEqual(input, {model: "m"});
    });

    QUnit.test("vLLM shape and no mutation", function (assert) {
      const input = {model: "m"};
      const output = new VllmReasoningStrategy().apply(input, false);
      assert.deepEqual(output, {
        model: "m",
        chat_template_kwargs: {enable_thinking: false},
        enable_thinking: false,
      });
      assert.deepEqual(input, {model: "m"});
    });

    QUnit.test("default is OpenRouter and names are case-insensitive", function (assert) {
      const builder = new ModelBuilder();
      assert.strictEqual(builder.build().getReasoningType(), "OpenRouter");
      builder.setReasoningType("VLLM");
      assert.strictEqual(builder.build().getReasoningType(), "vLLM");
      builder.setReasoningType("openrouter");
      assert.strictEqual(builder.build().getReasoningType(), "OpenRouter");
    });

    QUnit.test("unknown names throw", function (assert) {
      const builder = new ModelBuilder();
      assert.throws(() => builder.setReasoningType("anthropic"));
      assert.throws(() => builder.setReasoningType(""));
      assert.throws(() => builder.setReasoningType(5));
      assert.strictEqual(findReasoningStrategy(null), null);
    });
  });

  QUnit.module("Response parsing", function () {
    QUnit.test("no reasoning", function (assert) {
      assert.deepEqual(parseResponse(makeBody("hi")), {content: "hi", reasoning: null});
    });

    QUnit.test("reasoning field", function (assert) {
      const parsed = parseResponse(makeBody("hi", {reasoning: "because"}));
      assert.deepEqual(parsed, {content: "hi", reasoning: "because"});
    });

    QUnit.test("reasoning_content field", function (assert) {
      const parsed = parseResponse(makeBody("hi", {reasoning: "", reasoning_content: "rc"}));
      assert.strictEqual(parsed.reasoning, "rc");
    });

    QUnit.test("reasoning_details", function (assert) {
      const details = [{text: "one"}, {type: "encrypted"}, {text: "two"}];
      const parsed = parseResponse(makeBody("hi", {reasoning_details: details}));
      assert.strictEqual(parsed.reasoning, "one\n\ntwo");
    });

    QUnit.test("think blocks are stripped", function (assert) {
      const parsed = parseResponse(makeBody("<think>plan\nit</think>\n\nAnswer"));
      assert.deepEqual(parsed, {content: "Answer", reasoning: "plan\nit"});
    });

    QUnit.test("structured and think reasoning are joined", function (assert) {
      const parsed = parseResponse(makeBody("<think>b</think>Ans", {reasoning: "a"}));
      assert.deepEqual(parsed, {content: "Ans", reasoning: "a\n\nb"});
    });

    QUnit.test("tool calls are ignored", function (assert) {
      const parsed = parseResponse(makeBody("hi", {tool_calls: [{id: "1"}]}));
      assert.deepEqual(parsed, {content: "hi", reasoning: null});
    });

    QUnit.test("GAI_VERSION matches package.json", async function (assert) {
      const response = await fetch("../package.json");
      const packageInfo = await response.json();
      assert.strictEqual(GAI_VERSION, packageInfo.version);
    });

    QUnit.test("transient error classification", function (assert) {
      const status = (n) => Object.assign(new Error("x"), {status: n});
      assert.true(isTransientError(status(500)));
      assert.true(isTransientError(status(503)));
      assert.true(isTransientError(status(429)));
      assert.false(isTransientError(status(400)));
      assert.false(isTransientError(status(401)));
      assert.true(isTransientError(new TypeError("Failed to fetch")));
      assert.true(isTransientError(Object.assign(new Error("t"), {timedOut: true})));
      assert.false(isTransientError(new Error("Malformed")));
      assert.false(isTransientError(Object.assign(new Error("c"), {name: "AbortError"})));
    });
  });
}

export {buildRequestTests};
