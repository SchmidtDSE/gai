/**
 * Tests for the model's system prompt.
 *
 * @license BSD, see LICENSE.md.
 */

import {AgentBuilder, ModelBuilder} from "gai";
import {
  getRejection,
  makeKalkerTool,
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
 * Register the system prompt tests with QUnit.
 */
function buildSystemPromptTests() {
  QUnit.module("SystemPrompt", function () {
    QUnit.test("no system message is sent by default", async function (assert) {
      const transport = makeMock([async () => replyBody("Hi")]);
      const model = makeModel(transport);
      await model.sendMessage("Hello").getCompleteResponse();
      const sent = JSON.parse(transport.calls[0].message);
      assert.deepEqual(sent.messages.map((x) => x.role), ["user"]);
    });

    QUnit.test("the system prompt is the first message when set", async function (assert) {
      const transport = makeMock([async () => replyBody("Hi")]);
      const model = makeModel(transport, (builder) => {
        builder.setSystemPrompt("You are terse.");
      });
      await model.sendMessage("Hello").getCompleteResponse();
      const sent = JSON.parse(transport.calls[0].message);
      assert.deepEqual(sent.messages.map((x) => x.role), ["system", "user"]);
      assert.strictEqual(sent.messages[0].content, "You are terse.");
      assert.strictEqual(model.getSystemPrompt().getValue(), "You are terse.");
    });

    QUnit.test("the system prompt is sent on every agent round", async function (assert) {
      const transport = makeMock([
        async () => makeToolCallBody([
          {id: "call_1", name: "calculate", arguments: {expression: "1 + 1"}},
        ]),
        async () => replyBody("Done"),
      ]);
      const model = makeModel(transport, (builder) => {
        builder.setSystemPrompt("Stay terse.");
      });
      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(makeKalkerTool());
      const agent = agentBuilder.build();
      await agent.send("One plus one?").getCompleteLog();
      assert.strictEqual(transport.calls.length, 2);
      for (const call of transport.calls) {
        const sent = JSON.parse(call.message);
        assert.deepEqual(sent.messages[0], {role: "system", content: "Stay terse."});
      }
    });

    QUnit.test("the system prompt is not stored in the history", async function (assert) {
      const transport = makeMock([async () => replyBody("Hi")]);
      const model = makeModel(transport, (builder) => {
        builder.setSystemPrompt("Secret sauce.");
      });
      await model.sendMessage("Hello").getCompleteResponse();
      assert.deepEqual(model.getHistory().map((x) => x.role), ["user", "assistant"]);
      assert.ok(model.getHistory().every((x) => x.content !== "Secret sauce."));
    });

    QUnit.test("the system prompt does not count toward the history cap", async function (assert) {
      const transport = makeMock([
        async () => replyBody("First"),
        async () => replyBody("Second"),
      ]);
      const model = makeModel(transport, (builder) => {
        builder.setSystemPrompt("Stay terse.");
        builder.setMaxHistoryMessages(2);
      });
      await model.sendMessage("One").getCompleteResponse();
      await model.sendMessage("Two").getCompleteResponse();
      const sent = JSON.parse(transport.calls[1].message);
      assert.deepEqual(sent.messages.map((x) => x.role), ["system", "user", "assistant", "user"]);
      assert.deepEqual(model.getHistory().map((x) => x.content), ["Two", "Second"]);
    });

    QUnit.test("the builder and model get and clear the system prompt", function (assert) {
      const builder = new ModelBuilder();
      assert.strictEqual(builder.getSystemPrompt().getIsPresent(), false);
      builder.setSystemPrompt("Be brief.");
      assert.strictEqual(builder.getSystemPrompt().getValue(), "Be brief.");
      const model = builder.build();
      assert.strictEqual(model.getSystemPrompt().getValue(), "Be brief.");
      builder.clearSystemPrompt();
      assert.strictEqual(builder.getSystemPrompt().getIsPresent(), false);
      assert.strictEqual(
        model.getSystemPrompt().getValue(),
        "Be brief.",
        "built models keep their own copy",
      );
    });

    QUnit.test("the system prompt is validated", function (assert) {
      const builder = new ModelBuilder();
      assert.throws(() => builder.setSystemPrompt(""), /System prompt/);
      assert.throws(() => builder.setSystemPrompt("   "), /System prompt/);
      assert.throws(() => builder.setSystemPrompt(null), /System prompt/);
      assert.throws(() => builder.setSystemPrompt(42), /System prompt/);
      assert.throws(() => builder.setSystemPrompt({}), /System prompt/);
    });

    QUnit.test("clearSystemPrompt on a fresh builder is a no-op", function (assert) {
      const builder = new ModelBuilder();
      builder.clearSystemPrompt();
      assert.strictEqual(builder.getSystemPrompt().getIsPresent(), false);
    });

    QUnit.test("a cancelled turn does not store the system prompt", async function (assert) {
      const transport = makeMock([() => new Promise(() => {})]);
      const model = makeModel(transport, (builder) => {
        builder.setSystemPrompt("Stay terse.");
      });
      const prompt = model.sendMessage("Hi");
      prompt.cancel();
      await getRejection(prompt.getCompleteResponse());
      assert.deepEqual(model.getHistory(), []);
    });
  });
}

export {buildSystemPromptTests};
