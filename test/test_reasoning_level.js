/**
 * Tests for the reasoning level setting.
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
 * Register the reasoning level tests with QUnit.
 */
function buildReasoningLevelTests() {
  QUnit.module("Reasoning level", function () {
    QUnit.test("defaults to omitted and omits reasoning from the body", async function (assert) {
      const {model, transport} = makeConfigured(() => {});
      assert.strictEqual(model.getReasoningSettings().getIsOmitted(), true);
      assert.strictEqual(model.getReasoningSettings().getValue().getIsPresent(), false);
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.notOk("reasoning" in body);
    });

    QUnit.test("the level is sent as effort for OpenRouter", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.setReasoningLevel("high");
      });
      assert.strictEqual(model.getReasoningSettings().getValue().getValue(), "high");
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.reasoning, {effort: "high"});
    });

    QUnit.test("level 'none' disables reasoning for OpenRouter", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.setReasoningLevel("none");
      });
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.reasoning, {effort: "none"});
    });

    QUnit.test("the vLLM strategy sends reasoning_effort too", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.setReasoningType("vLLM");
        builder.setReasoningLevel("low");
      });
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.chat_template_kwargs,
        {enable_thinking: true, reasoning_effort: "low"});
      assert.strictEqual(body.reasoning_effort, "low");
    });

    QUnit.test("the vLLM strategy maps level none to disabled", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.setReasoningType("vLLM");
        builder.setReasoningLevel("none");
      });
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.chat_template_kwargs,
        {enable_thinking: false, reasoning_effort: "none"});
      assert.strictEqual(body.reasoning_effort, "none");
    });

    QUnit.test("omitReasoning restores the default body", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.setReasoningLevel("max");
        builder.omitReasoning();
      });
      assert.strictEqual(model.getReasoningSettings().getIsOmitted(), true);
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.notOk("reasoning" in body);
    });

    QUnit.test("setReasoningLevel after omitReasoning sends again", async function (assert) {
      const {model, transport} = makeConfigured((builder) => {
        builder.omitReasoning();
        builder.setReasoningLevel("high");
      });
      assert.strictEqual(model.getReasoningSettings().getIsOmitted(), false);
      await model.sendMessage("Hi").getCompleteResponse();
      const body = JSON.parse(transport.calls[0].message);
      assert.deepEqual(body.reasoning, {effort: "high"});
    });

    QUnit.test("every documented level is accepted", function (assert) {
      const builder = new ModelBuilder();
      ["none", "minimal", "low", "medium", "high", "xhigh", "max"].forEach((level) => {
        builder.setReasoningLevel(level);
        assert.strictEqual(builder.getReasoningSettings().getValue().getValue(), level);
      });
    });

    QUnit.test("invalid levels are rejected", function (assert) {
      const builder = new ModelBuilder();
      assert.throws(() => builder.setReasoningLevel("HIGH"), /Reasoning level/);
      assert.throws(() => builder.setReasoningLevel("medium-ish"), /Reasoning level/);
      assert.throws(() => builder.setReasoningLevel(""), /Reasoning level/);
      assert.throws(() => builder.setReasoningLevel(3), /Reasoning level/);
      assert.throws(() => builder.setReasoningLevel(null), /Reasoning level/);
    });

    QUnit.test("the level reaches agent rounds", async function (assert) {
      const transport = makeMock([
        async () => makeToolCallBody([{id: "call_1", name: "t", arguments: {}}]),
        async () => replyBody("done"),
      ]);
      const builder = new ModelBuilder();
      builder.setTransportStrategy(transport);
      builder.setReasoningLevel("low");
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

export {buildReasoningLevelTests};
