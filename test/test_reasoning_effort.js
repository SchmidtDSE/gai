/**
 * Tests for the reasoning effort setting.
 *
 * @license BSD, see LICENSE.md.
 */

import {AgentBuilder, ModelBuilder} from "gai";
import {
  makeMock,
  makeModel,
  makeToolCallBody,
} from "test_helpers";

/**
 * Body for a plain assistant reply.
 *
 * @param {string} content The reply text.
 * @return {string} The JSON body.
 */
function replyBody(content) {
  return JSON.stringify({choices: [{message: {role: "assistant", content}}]});
}

/**
 * Build a mocked-transport model with the given builder configuration.
 *
 * @param {function(ModelBuilder): void} configure Builder configuration.
 * @param {Array<function(): Promise<string>>} [replies] Scripted replies.
 * @return {{model: Object, transport: Object}} The model and its transport.
 */
function makeConfigured(configure, replies) {
  const transport = makeMock(replies || [async () => replyBody("ok")]);
  const builder = new ModelBuilder();
  builder.setTransportStrategy(transport);
  configure(builder);
  return {model: builder.build(), transport};
}

/**
 * Register the reasoning effort tests with QUnit.
 */
function buildReasoningEffortTests() {
  QUnit.module("Reasoning effort", function () {
    QUnit.test("defaults to unset and omits reasoning from the body", async function (assert) {
      const {model, transport} = makeConfigured(() => {});
      assert.strictEqual(model.getReasoningEffort(), null);
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.notOk("reasoning" in body);
    });

    QUnit.test("the effort is sent instead of enabled for OpenRouter", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.setReasoningEffort("high");
      });
      assert.strictEqual(model.getReasoningEffort(), "high");
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.reasoning, {effort: "high"});
    });

    QUnit.test("effort 'none' disables reasoning for OpenRouter", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.setReasoningEffort("none");
      });
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.reasoning, {effort: "none"});
    });

    QUnit.test("the vLLM strategy sends reasoning_effort too", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.setReasoningType("vLLM");
        builder.setReasoningEffort("low");
      });
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.chat_template_kwargs,
        {enable_thinking: true, reasoning_effort: "low"});
      assert.strictEqual(body.reasoning_effort, "low");
    });

    QUnit.test("the vLLM strategy maps effort none to disabled", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.setReasoningType("vLLM");
        builder.setReasoningEffort("none");
      });
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.chat_template_kwargs,
        {enable_thinking: false, reasoning_effort: "none"});
      assert.strictEqual(body.reasoning_effort, "none");
    });

    QUnit.test("clearReasoningEffort keeps reasoning enabled", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.setReasoningEffort("max");
        builder.clearReasoningEffort();
      });
      assert.strictEqual(model.getReasoningEffort(), null);
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.reasoning, {enabled: true});
    });

    QUnit.test("omitReasoning restores the default body", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.setReasoningEffort("max");
        builder.clearReasoningEffort();
        builder.omitReasoning();
      });
      assert.strictEqual(model.getReasoningOmitted(), true);
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.notOk("reasoning" in body);
    });

    QUnit.test("invalid levels are rejected", function (assert) {
      const builder = new ModelBuilder();
      assert.throws(() => builder.setReasoningEffort("HIGH"), /Reasoning effort/);
      assert.throws(() => builder.setReasoningEffort("medium-ish"), /Reasoning effort/);
      assert.throws(() => builder.setReasoningEffort(""), /Reasoning effort/);
      assert.throws(() => builder.setReasoningEffort(3), /Reasoning effort/);
      assert.throws(() => builder.setReasoningEffort(null), /Reasoning effort/);
    });

    QUnit.test("every documented level is accepted", function (assert) {
      const builder = new ModelBuilder();
      ["none", "minimal", "low", "medium", "high", "xhigh", "max"].forEach((level) => {
        builder.setReasoningEffort(level);
        assert.strictEqual(builder.getReasoningEffort(), level);
      });
    });

    QUnit.test("setReasoning(false) plus an effort throws at build time", function (assert) {
      const builder = new ModelBuilder();
      builder.setReasoning(false);
      builder.setReasoningEffort("high");
      assert.throws(() => builder.build(), /Reasoning effort/);
    });

    QUnit.test("omitReasoning after an effort throws at build time", function (assert) {
      const builder = new ModelBuilder();
      builder.setReasoningEffort("high");
      builder.omitReasoning();
      assert.throws(() => builder.build(), /Reasoning effort/);
    });

    QUnit.test("setReasoningEffort undoes an earlier omitReasoning", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.omitReasoning();
        builder.setReasoningEffort("high");
      });
      assert.strictEqual(model.getReasoningOmitted(), false);
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.reasoning, {effort: "high"});
    });

    QUnit.test("setReasoning(true) with an effort sends the effort", async function (assert) {
      const configured = makeConfigured((builder) => {
        builder.setReasoning(true);
        builder.setReasoningEffort("xhigh");
      });
      const {model, transport} = configured;
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.reasoning, {effort: "xhigh"});
    });

    QUnit.test("the effort reaches agent rounds", async function (assert) {
      const transport = makeMock([
        async () => makeToolCallBody([{id: "call_1", name: "t", arguments: {}}]),
        async () => replyBody("done"),
      ]);
      const builder = new ModelBuilder();
      builder.setTransportStrategy(transport);
      builder.setReasoningEffort("low");
      const model = builder.build();
      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      const agent = agentBuilder.build();
      await agent.send("Hi").getCompleteLog();
      for (const call of transport.calls) {
        const body = JSON.parse(call.message);
        assert.deepEqual(body.reasoning, {effort: "low"});
      }
    });
  });
}

export {buildReasoningEffortTests};
