/**
 * Tests for seeding a model's history at build time.
 *
 * @license BSD, see LICENSE.md.
 */

import {AgentBuilder, ModelBuilder} from "gai";
import {
  makeMock,
  makeModel,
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
 * A minimal valid seeded conversation.
 *
 * @return {Array<Object>} The seed.
 */
function sampleSeed() {
  return [
    {role: "user", content: "Hello"},
    {role: "assistant", content: "Hi there."},
    {role: "user", content: "How are you?"},
    {role: "assistant", content: "Well, thanks."},
  ];
}

/**
 * Register the history seeding tests with QUnit.
 */
function buildSeedHistoryTests() {
  QUnit.module("Seed history", function () {
    QUnit.test("an unseeded model starts with an empty history", function (assert) {
      const builder = new ModelBuilder();
      assert.deepEqual(builder.getHistory(), []);
      const model = builder.build();
      assert.deepEqual(model.getHistory(), []);
    });

    QUnit.test("the seed becomes the model's history and is sent", async function (assert) {
      const transport = makeMock([async () => replyBody("Continued.")]);
      const builder = new ModelBuilder();
      builder.setTransportStrategy(transport);
      builder.setHistory(sampleSeed());
      const model = builder.build();
      assert.deepEqual(model.getHistory().map((x) => x.content),
        ["Hello", "Hi there.", "How are you?", "Well, thanks."]);
      await model.sendMessage("And you?").getCompleteResponse();
      const sent = JSON.parse(transport.calls[0].message);
      assert.deepEqual(sent.messages.map((x) => x.content),
        ["Hello", "Hi there.", "How are you?", "Well, thanks.", "And you?"]);
      assert.strictEqual(model.getHistory().length, 6);
    });

    QUnit.test("getHistory on the builder returns a copy", function (assert) {
      const builder = new ModelBuilder();
      builder.setHistory(sampleSeed());
      const seed = builder.getHistory();
      seed.push({role: "user", content: "tampered"});
      assert.strictEqual(builder.getHistory().length, 4);
    });

    QUnit.test("the built model does not alias the seed array", function (assert) {
      const builder = new ModelBuilder();
      const seed = sampleSeed();
      builder.setHistory(seed);
      seed[0].content = "tampered";
      const model = builder.build();
      assert.strictEqual(model.getHistory()[0].content, "Hello");
    });

    QUnit.test("mutating the model's history does not touch the builder seed", function (assert) {
      const builder = new ModelBuilder();
      builder.setHistory(sampleSeed());
      const model = builder.build();
      model.clearHistory();
      assert.strictEqual(builder.getHistory().length, 4);
    });

    QUnit.test("clearHistory on the builder removes the seed", function (assert) {
      const builder = new ModelBuilder();
      builder.setHistory(sampleSeed());
      builder.clearHistory();
      assert.deepEqual(builder.getHistory(), []);
      const model = builder.build();
      assert.deepEqual(model.getHistory(), []);
    });

    QUnit.test("a tool-call seed round-trips through build", function (assert) {
      const seed = [
        {role: "user", content: "What is 2 + 2?"},
        {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_1",
            type: "function",
            function: {name: "calculate", arguments: "{\"expression\":\"2+2\"}"},
          }],
        },
        {role: "tool", tool_call_id: "call_1", content: "4"},
        {role: "assistant", content: "It is 4."},
      ];
      const builder = new ModelBuilder();
      builder.setHistory(seed);
      const model = builder.build();
      const history = model.getHistory();
      assert.deepEqual(history, seed);
      assert.deepEqual(history[1].tool_calls[0].function.arguments, "{\"expression\":\"2+2\"}");
    });

    QUnit.test("the seed is trimmed to the builder cap at build time", function (assert) {
      const seed = [];
      for (let i = 0; i < 6; i += 1) {
        seed.push({role: "user", content: `Q${i}`});
        seed.push({role: "assistant", content: `A${i}`});
      }
      const builder = new ModelBuilder();
      builder.setMaxHistoryMessages(4);
      builder.setHistory(seed);
      const model = builder.build();
      assert.deepEqual(
        model.getHistory().map((x) => x.content),
        ["Q4", "A4", "Q5", "A5"]);
    });

    QUnit.test("reasoning on assistant messages survives a round trip", function (assert) {
      const seed = [
        {role: "user", content: "Hi"},
        {role: "assistant", content: "Hello", reasoning: "thinking..."},
      ];
      const builder = new ModelBuilder();
      builder.setHistory(seed);
      const model = builder.build();
      assert.strictEqual(model.getHistory()[1].reasoning, "thinking...");
    });

    QUnit.test("an agent on a seeded model continues the conversation", async function (assert) {
      const transport = makeMock([async () => replyBody("Continued.")]);
      const builder = new ModelBuilder();
      builder.setTransportStrategy(transport);
      builder.setHistory(sampleSeed());
      const model = builder.build();
      const agentBuilder = new AgentBuilder();
      agentBuilder.setModel(model);
      const agent = agentBuilder.build();
      await agent.send("And now?").getCompleteLog();
      const sent = JSON.parse(transport.calls[0].message);
      assert.deepEqual(sent.messages.map((x) => x.role),
        ["user", "assistant", "user", "assistant", "user"]);
    });

    QUnit.test("seed validation rejects bad shapes", function (assert) {
      const builder = new ModelBuilder();
      assert.throws(() => builder.setHistory("not an array"), /array of messages/);
      assert.throws(() => builder.setHistory([42]), /must be an object/);
      assert.throws(() => builder.setHistory([{role: "system", content: "x"}]), /invalid role/);
      assert.throws(() => builder.setHistory([{role: "user", content: ""}]), /non-empty/);
      assert.throws(() => builder.setHistory([{role: "user", content: 42}]), /non-empty string/);
      assert.throws(
        () => builder.setHistory([{role: "assistant", content: 5}]),
        /content must be a string or null/);
    });

    QUnit.test("seed validation rejects bad tool calls", function (assert) {
      const builder = new ModelBuilder();
      const base = [
        {role: "user", content: "Q"},
      ];
      const badArguments = {
        role: "assistant",
        content: null,
        tool_calls: [{id: "c1", type: "function", function: {name: "f", arguments: "{not json"}}],
      };
      assert.throws(
        () => builder.setHistory([...base, badArguments]), /JSON string/);
      const missingAnswer = {
        role: "assistant",
        content: null,
        tool_calls: [{id: "c1", type: "function", function: {name: "f", arguments: "{}"}}],
      };
      assert.throws(
        () => builder.setHistory([...base, missingAnswer]),
        /unanswered tool call/);
      const answered = {role: "tool", tool_call_id: "nope", content: "x"};
      assert.throws(
        () => builder.setHistory([...base, answered]),
        /unknown tool_call_id/);
      const duplicated = [
        {role: "user", content: "Q"},
        {
          role: "assistant",
          content: null,
          tool_calls: [{id: "c1", type: "function", function: {name: "f", arguments: "{}"}}],
        },
        {role: "tool", tool_call_id: "c1", content: "one"},
        {role: "tool", tool_call_id: "c1", content: "two"},
      ];
      assert.throws(() => builder.setHistory(duplicated), /more than once/);
    });
  });
}

export {buildSeedHistoryTests};
