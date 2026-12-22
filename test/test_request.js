/**
 * Tests for request building, response parsing and reasoning strategies.
 *
 * @license BSD, see LICENSE.md.
 */

import {ModelBuilder, makeEmpty, makeOptionalOf} from "gai";
import {
  buildRequestBody,
  GAI_VERSION,
  buildRequestHeaders,
  isClientHeaderHost,
  ParsedResponse,
  parseResponse,
  isTransientError,
} from "../js/request.js";
import {
  OpenRouterReasoningStrategy,
  VllmReasoningStrategy,
  findReasoningStrategy,
} from "../js/reasoning.js";
import {makeBody, makeMock, makeModel, makeToolCallBody} from "./test_helpers.js";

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
        "session_id",
        "user",
      ]);
      assert.notOk("temperature" in sent.body);
      assert.notOk("top_p" in sent.body);
      assert.notOk("reasoning" in sent.body);
      assert.notOk("chat_template_kwargs" in sent.body);
      assert.strictEqual(sent.body.max_tokens, 16000);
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

    QUnit.test("temperature and top p are clearable", async function (assert) {
      const cleared = await sendAndCapture((b) => {
        b.setTemperature(0.7);
        b.setTopP(0.5);
        b.clearTemperature();
        b.clearTopP();
      });
      assert.notOk("temperature" in cleared.body);
      assert.notOk("top_p" in cleared.body);
      const reset = await sendAndCapture((b) => {
        b.setTemperature(0.7);
        b.clearTemperature();
        b.setTemperature(1.2);
      });
      assert.strictEqual(reset.body.temperature, 1.2);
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

    QUnit.test("reasoning level", async function (assert) {
      const on = await sendAndCapture((b) => b.setReasoningLevel("high"));
      assert.deepEqual(on.body.reasoning, {effort: "high"});
      const off = await sendAndCapture((b) => b.setReasoningLevel("none"));
      assert.deepEqual(off.body.reasoning, {effort: "none"});
    });

    QUnit.test("reasoning is omitted by default and re-omittable", async function (assert) {
      const on = await sendAndCapture((b) => b.setReasoningLevel("high"));
      assert.deepEqual(on.body.reasoning, {effort: "high"});
      const omitted = await sendAndCapture((b) => {
        b.setReasoningLevel("high");
        b.omitReasoning();
      });
      assert.notOk("reasoning" in omitted.body);
      const vllmDefault = await sendAndCapture((b) => b.setReasoningType("vLLM"));
      assert.notOk("chat_template_kwargs" in vllmDefault.body);
      assert.notOk("enable_thinking" in vllmDefault.body);
    });

    QUnit.test("reasoning type vLLM", async function (assert) {
      const sent = await sendAndCapture((b) => {
        b.setReasoningType("vllm");
        b.setReasoningLevel("none");
      });
      assert.notOk("reasoning" in sent.body);
      assert.deepEqual(sent.body.chat_template_kwargs,
        {enable_thinking: false, reasoning_effort: "none"});
      assert.strictEqual(sent.body.reasoning_effort, "none");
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
      const model = builder.build();
      const headers = buildRequestHeaders(model, "https://example.com");
      assert.deepEqual(headers, {"Content-Type": "application/json"});
      const messages = [{role: "user", content: "x"}];
      assert.ok(buildRequestBody(model, messages, [], makeEmpty()).length > 0);
    });
  });

  QUnit.module("Request tools", function () {
    const messages = [{role: "user", content: "hi"}];
    const tools = [{type: "function", function: {name: "t"}}];

    QUnit.test("tools and tool_choice are omitted when not given", function (assert) {
      const model = makeModel(makeMock("x"));
      const body = JSON.parse(buildRequestBody(model, messages, [], makeEmpty()));
      assert.notOk("tools" in body);
      assert.notOk("tool_choice" in body);
      assert.deepEqual(body.messages, messages);
    });

    QUnit.test("tools and tool_choice are sent when given", function (assert) {
      const model = makeModel(makeMock("x"));
      const body = JSON.parse(buildRequestBody(model, messages, tools, makeOptionalOf("auto")));
      assert.deepEqual(body.tools, tools);
      assert.strictEqual(body.tool_choice, "auto");
    });

    QUnit.test("messages are passed through and cache marks the first user message", function (
      assert,
    ) {
      const model = makeModel(makeMock("x"), (b) => b.setPromptCache(true));
      const conversation = [
        {role: "user", content: "hi"},
        {role: "assistant", content: null, tool_calls: []},
        {role: "tool", tool_call_id: "c", content: "r"},
      ];
      const body = JSON.parse(buildRequestBody(model, conversation, [], makeEmpty()));
      assert.deepEqual(body.messages[0].content, [
        {type: "text", text: "hi", cache_control: {type: "ephemeral"}},
      ]);
      assert.deepEqual(body.messages.slice(1), conversation.slice(1));
    });
  });

  QUnit.module("Reasoning strategies", function () {
    QUnit.test("OpenRouter shape and no mutation", function (assert) {
      const input = {model: "m"};
      const output = new OpenRouterReasoningStrategy().apply(input, "high");
      assert.deepEqual(output, {model: "m", reasoning: {effort: "high"}});
      assert.deepEqual(input, {model: "m"});
    });

    QUnit.test("vLLM shape and no mutation", function (assert) {
      const input = {model: "m"};
      const output = new VllmReasoningStrategy().apply(input, "none");
      assert.deepEqual(output, {
        model: "m",
        chat_template_kwargs: {enable_thinking: false, reasoning_effort: "none"},
        reasoning_effort: "none",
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
      assert.strictEqual(findReasoningStrategy(null).getIsPresent(), false);
    });
  });

  QUnit.module("Response parsing", function () {
    QUnit.test("no reasoning", function (assert) {
      const expected = new ParsedResponse("hi", makeEmpty(), [], makeEmpty());
      assert.deepEqual(parseResponse(makeBody("hi")), expected);
    });

    QUnit.test("reasoning field", function (assert) {
      const parsed = parseResponse(makeBody("hi", {reasoning: "because"}));
      const reasoning = makeOptionalOf("because");
      const expected = new ParsedResponse("hi", reasoning, [], makeEmpty());
      assert.deepEqual(parsed, expected);
    });

    QUnit.test("reasoning_content field", function (assert) {
      const parsed = parseResponse(makeBody("hi", {reasoning: "", reasoning_content: "rc"}));
      assert.strictEqual(parsed.getReasoning().getValue(), "rc");
    });

    QUnit.test("reasoning_details", function (assert) {
      const details = [{text: "one"}, {type: "encrypted"}, {text: "two"}];
      const parsed = parseResponse(makeBody("hi", {reasoning_details: details}));
      assert.strictEqual(parsed.getReasoning().getValue(), "one\n\ntwo");
    });

    QUnit.test("think blocks are stripped", function (assert) {
      const parsed = parseResponse(makeBody("<think>plan\nit</think>\n\nAnswer"));
      const reasoning = makeOptionalOf("plan\nit");
      const expected = new ParsedResponse("Answer", reasoning, [], makeEmpty());
      assert.deepEqual(parsed, expected);
    });

    QUnit.test("structured and think reasoning are joined", function (assert) {
      const parsed = parseResponse(makeBody("<think>b</think>Ans", {reasoning: "a"}));
      const reasoning = makeOptionalOf("a\n\nb");
      const expected = new ParsedResponse("Ans", reasoning, [], makeEmpty());
      assert.deepEqual(parsed, expected);
    });

    QUnit.test("sparse tool calls are kept without failing the response", function (assert) {
      const parsed = parseResponse(makeBody("hi", {tool_calls: [{id: "1"}]}));
      assert.strictEqual(parsed.getContent(), "hi");
      assert.strictEqual(parsed.getToolCalls()[0].getId(), "1");
      assert.strictEqual(parsed.getToolCalls()[0].getName(), "");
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

  QUnit.module("Response tool calls", function () {
    QUnit.test("null content with tool calls", function (assert) {
      const body = makeToolCallBody([{id: "c1", name: "t", arguments: {a: 1}}]);
      const parsed = parseResponse(body);
      assert.strictEqual(parsed.getContent(), "");
      const calls = parsed.getToolCalls();
      assert.ok(Object.isFrozen(calls));
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].getId(), "c1");
      assert.strictEqual(calls[0].getName(), "t");
      assert.strictEqual(calls[0].getArguments(), "{\"a\":1}");
      assert.ok(Object.isFrozen(calls[0]));
    });

    QUnit.test("text next to tool calls is kept", function (assert) {
      const body = makeToolCallBody([{id: "c1", name: "t", arguments: "{}"}], "Checking.");
      assert.strictEqual(parseResponse(body).getContent(), "Checking.");
    });

    QUnit.test("object arguments are written as JSON", function (assert) {
      const body = JSON.stringify({choices: [{message: {content: null, tool_calls: [
        {id: "c", function: {name: "t", arguments: {x: 1}}},
      ]}}]});
      assert.strictEqual(parseResponse(body).getToolCalls()[0].getArguments(), "{\"x\":1}");
    });

    QUnit.test("missing id, name and arguments get defaults", function (assert) {
      const body = JSON.stringify({choices: [{message: {content: null, tool_calls: [
        {function: {name: "a", arguments: "{}"}},
        {id: "keep", function: {}},
        null,
      ]}}]});
      const calls = parseResponse(body).getToolCalls();
      assert.deepEqual(calls.map((x) => x.getId()), ["call_0", "keep", "call_2"]);
      assert.deepEqual(calls.map((x) => x.getName()), ["a", "", ""]);
      assert.deepEqual(calls.map((x) => x.getArguments()), ["{}", "", ""]);
    });

    QUnit.test("no tool calls gives a frozen empty list", function (assert) {
      const calls = parseResponse(makeBody("hi")).getToolCalls();
      assert.deepEqual(calls, []);
      assert.ok(Object.isFrozen(calls));
    });

    QUnit.test("null content without tool calls still throws", function (assert) {
      const none = JSON.stringify({choices: [{message: {content: null}}]});
      assert.throws(() => parseResponse(none), /Malformed response/);
      const empty = JSON.stringify({choices: [{message: {content: null, tool_calls: []}}]});
      assert.throws(() => parseResponse(empty), /Malformed response/);
    });
  });
}

export {buildRequestTests};
