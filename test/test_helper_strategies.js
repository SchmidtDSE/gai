/**
 * Tests for the agent helper strategies: hook wiring, phase order, return values and the built-in
 * strategies in js/helper_strategies.js registered through HelperStore.
 *
 * @license BSD, see LICENSE.md.
 */

import {McpClientBuilder, McpToolDefinition} from "mcp";
import {
  AgentBuilder,
  AnswerValue,
  CheckpointValue,
  HelperStore,
  HookReturnValueBuilder,
  RewriteValue,
  ToolBuilder,
  makeEmpty,
  makeOptionalOf,
} from "gai";
import {
  getRejection,
  makeMock,
  makeMockModel,
  makeModel,
  makeMcpMock,
  makeToolCallBody,
} from "test_helpers";
import {
  AnnouncedCheckHelperStrategyState,
  EmptyReplyHelperStrategyState,
  RepeatedLookupHelperStrategyState,
  SameResultHelperStrategyState,
} from "../js/helper_strategies.js";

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
 * Body for a tool call reply.
 *
 * @param {string} name Tool name to call.
 * @param {number} [id] Call id number.
 * @param {Object|string} [arguments] Arguments, an empty object by default.
 * @return {string} The JSON body.
 */
function toolBody(name, id, args) {
  return makeToolCallBody([
    {id: `call_${id || 1}`, name, arguments: args === undefined ? {} : args},
  ]);
}

/**
 * Make a tool which succeeds with a fixed result.
 *
 * @param {string} name Tool name.
 * @param {string} result Result text on each call.
 * @param {Array<number>} [counter] Optional counter incremented on each execute.
 * @param {boolean} [readOnly] True to mark the tool as read-only.
 * @return {Object} The built tool.
 */
function makeEchoTool(name, result, counter, readOnly) {
  const builder = new ToolBuilder();
  builder.setName(name);
  builder.setDescription("Echoes a fixed result.");
  builder.setExecute(async () => {
    if (counter) {
      counter.push(1);
    }
    return result;
  });
  if (readOnly) {
    builder.setReadOnly(true);
  }
  return builder.build();
}

/**
 * Make a tool which always fails with a long-ish error via onError.
 *
 * @param {string} name Tool name to call.
 * @param {Array<number>} [counter] Optional counter incremented on each execute.
 * @return {Object} The built tool.
 */
function makeFailingTool(name, counter) {
  const builder = new ToolBuilder();
  builder.setName(name);
  builder.setDescription("Always fails.");
  builder.setExecute(async () => {
    if (counter) {
      counter.push(1);
    }
    throw new Error("boom");
  });
  builder.setOnError(() => "it failed");
  return builder.build();
}

/**
 * Make an agent over the given mock model and register helper strategies on it.
 *
 * @param {Object} model The mock model.
 * @param {Array<Object>} tools The tools to add.
 * @param {function(AgentBuilder): void=} configure Optional builder configuration.
 * @return {Object} The built agent.
 */
function makeAgent(model, tools, configure) {
  const builder = new AgentBuilder();
  builder.setModel(model);
  for (const tool of tools) {
    builder.addTool(tool);
  }
  if (configure) {
    configure(builder);
  }
  return builder.build();
}

/**
 * Get the tool-call log entries of a turn, parsed as JSON.
 *
 * @param {Array<Object>} log The complete log.
 * @return {Array<Object>} The parsed tool-call entries.
 */
function toolLogEntries(log) {
  return log.filter((x) => x.getType() === "toolCall").map((x) => JSON.parse(x.getPayload()));
}

/**
 * Register the helper strategy tests with QUnit.
 */
function buildHelperStrategyTests() {
  QUnit.module("Helper strategies", function () {
    QUnit.test("the onModelResponse hook runs before tools run", async function (assert) {
      const seen = [];
      const executions = [];
      const blocker = {
        onModelResponse(context) {
          seen.push(context.getPlan().isFinal());
          if (context.getToolCalls().length === 0) {
            return [];
          }
          return [new AnswerValue(
            context.getToolCalls()[0].getId(),
            "answered by helper",
          )];
        },
        onToolRound() {
          return [];
        },
      };
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "echo", arguments: {}}]},
        {content: "done"},
      ]);
      const agent = makeAgent(model, [makeEchoTool("echo", "real", executions)],
        (builder) => builder.getHooks().addAnswerStrategy(blocker));
      const log = await agent.send("go").getCompleteLog();
      assert.strictEqual(executions.length, 0, "the tool never ran");
      assert.strictEqual(seen.length, 2, "hook ran in both rounds");
      const entries = toolLogEntries(log);
      assert.strictEqual(entries[0].result, "answered by helper");
      assert.true(entries[0].fromHelper, "log entry is marked fromHelper");
      assert.deepEqual(model.conversations[1].messages.at(-1),
        {role: "tool", tool_call_id: "call_1", content: "answered by helper"});
    });

    QUnit.test("the onToolRound hook sees the entries and fires per answered round",
      async function (assert) {
        const seen = [];
        const observer = {
          onModelResponse() {
            return [];
          },
          onToolRound(context) {
            seen.push(context.getEntries().map((x) => x.result));
            return [];
          },
        };
        const model = makeMockModel([
          {toolCalls: [{id: "call_1", name: "echo", arguments: {}}]},
          {content: "done"},
        ]);
        const agent = makeAgent(model, [makeEchoTool("echo", "real")],
          (builder) => builder.getHooks().addAdditionStrategy(observer));
        await agent.send("go").getCompleteLog();
        assert.deepEqual(seen, [["real"]]);
      });

    QUnit.test("rewrite values compose in registration order", async function (assert) {
      const first = {
        onModelResponse: () => [new RewriteValue(makeOptionalOf("first"))],
        onToolRound: () => [],
      };
      const second = {
        onModelResponse: (context) => {
          assert.strictEqual(context.getContent().getValue(), "first",
            "second strategy sees the first rewrite");
          return [new RewriteValue(makeOptionalOf("second"))];
        },
        onToolRound: () => [],
      };
      const model = makeMockModel([{content: "original"}]);
      const agent = makeAgent(model, [], (builder) => {
        builder.getHooks().addRewriteStrategy(first);
        builder.getHooks().addRewriteStrategy(second);
      });
      const log = await agent.send("go").getCompleteLog();
      assert.strictEqual(log[0].getPayload(), "second");
    });

    QUnit.test("an invalid rewrite value fails the turn with a descriptive error",
      async function (assert) {
        const bad = {onModelResponse: () => [42], onToolRound: () => []};
        const model = makeMockModel([{content: "hi"}]);
        const agent = makeAgent(model, [],
          (builder) => builder.getHooks().addRewriteStrategy(bad));
        const error = await getRejection(agent.send("go").getCompleteLog());
        assert.true(/failed: value\.getContent is not a function/.test(error.message));
      });

    QUnit.test("a non-array hook return fails the turn with a descriptive error",
      async function (assert) {
        const bad = {onModelResponse: () => "nope", onToolRound: () => []};
        const model = makeMockModel([{content: "hi"}]);
        const agent = makeAgent(model, [],
          (builder) => builder.getHooks().addRewriteStrategy(bad));
        const error = await getRejection(agent.send("go").getCompleteLog());
        assert.true(/must return an array/.test(error.message));
      });

    QUnit.test("HookSet adders register strategies without inspecting them", function (assert) {
      const builder = new AgentBuilder();
      const hooks = builder.getHooks();
      hooks.addRewriteStrategy(null);
      hooks.addRewriteStrategy([]);
      hooks.addRewriteStrategy({});
      hooks.addAdditionStrategy({onModelResponse: 42});
      assert.strictEqual(hooks.getStrategies().length, 4);
      hooks.clear();
      assert.strictEqual(hooks.getStrategies().length, 0);
    });

    QUnit.test("a strategy missing the hook fails the turn with a descriptive error",
      async function (assert) {
        const bad = {notAHook: () => []};
        const model = makeMockModel([{content: "hi"}]);
        const agent = makeAgent(model, [],
          (builder) => builder.getHooks().addRewriteStrategy(bad));
        const error = await getRejection(agent.send("go").getCompleteLog());
        assert.true(/addRewriteStrategy strategy 1 \(onModelResponse\) failed/
          .test(error.message));
      });

    QUnit.test("HelperStore stacks the pre-provided helpers in call order and chains",
      function (assert) {
        const builder = new AgentBuilder();
        const store = new HelperStore(builder);
        assert.strictEqual(store.addArgumentRepair(), store, "chaining returns the store");
        store.addTextToolCall().addEmptyReply().addAnnouncedCheck()
          .addRepeatedLookup().addSameResult().addAllToolFailsNudge("x")
          .addStopOnFailedTurns(3, true);
        // addRepeatedLookup registers two strategies: the answer which answers, the stop
        assert.strictEqual(builder.getHelperStrategies().length, 9);
      });

    QUnit.test("HelperStore.addAll stacks the pre-provided helpers",
      function (assert) {
        const builder = new AgentBuilder();
        const store = new HelperStore(builder);
        assert.strictEqual(store.addAll(), store, "chaining returns the store");
        const names = builder.getHelperStrategies().map((x) => x.constructor.name);
        assert.deepEqual(names, [
        // getHelperStrategies reports the fixed phase order: repair -> answer -> reprompt ->
        // addition -> checkpoint.
          "ArgumentRepairHelperStrategy",
          "TextToolCallHelperStrategy",
          "RepeatedLookupHelperStrategy",
          "EmptyReplyHelperStrategy",
          "AnnouncedCheckHelperStrategy",
          "AllToolFailsNudgeHelperStrategy",
          "RepeatedLookupCheckpointStrategy",
          "SameResultHelperStrategy",
          "StopOnFailedTurnsHelperStrategy",
        ]);
        assert.strictEqual(builder.getHelperStrategies().length, 9);
      });

    QUnit.test("the scratchpad state classes accumulate per turn", function (assert) {
      const lookup = new RepeatedLookupHelperStrategyState();
      assert.strictEqual(lookup.getNumSkips(), 0);
      assert.strictEqual(lookup.getSucceeded("k"), false);
      lookup.setSucceeded("k");
      lookup.addNumSkips(1);
      lookup.addNumSkips(1);
      assert.strictEqual(lookup.getSucceeded("k"), true);
      assert.strictEqual(lookup.getNumSkips(), 2);

      const same = new SameResultHelperStrategyState();
      assert.strictEqual(same.getKey(), undefined);
      assert.strictEqual(same.getCount(), 0);
      same.setKey("k");
      same.setCount(3);
      assert.strictEqual(same.getKey(), "k");
      assert.strictEqual(same.getCount(), 3);
      same.reset();
      assert.strictEqual(same.getKey(), undefined);
      assert.strictEqual(same.getCount(), 0);

      const empty = new EmptyReplyHelperStrategyState();
      assert.strictEqual(empty.getReprompted(), false);
      empty.setReprompted(true);
      assert.strictEqual(empty.getReprompted(), true);

      const announced = new AnnouncedCheckHelperStrategyState();
      assert.strictEqual(announced.getReprompted(), false);
      announced.setReprompted(true);
      assert.strictEqual(announced.getReprompted(), true);
    });

    QUnit.test("HelperStore.addAll takes optional count and autoCheckpoint overrides",
      function (assert) {
        const builder = new AgentBuilder();
        const store = new HelperStore(builder);
        assert.throws(() => store.addAll(0, true), /Count must be a positive integer/);
        assert.throws(() => store.addAll(1.5, true), /Count must be a positive integer/);
        assert.throws(() => store.addAll("2", true), /Count must be a positive integer/);
        assert.throws(() => store.addAll(2, "yes"), /Auto checkpoint must be a boolean/);
        assert.strictEqual(builder.getHelperStrategies().length, 0);
        store.addAll(3, false);
        const stop = builder.getHelperStrategies()
          .find((x) => x.constructor.name === "StopOnFailedTurnsHelperStrategy");
        assert.strictEqual(stop._count, 3);
        assert.strictEqual(stop._autoCheckpoint, false);
      });

    QUnit.test("HelperStore needs an agent builder", function (assert) {
      assert.throws(() => new HelperStore(null), /HelperStore needs an AgentBuilder/);
      assert.throws(() => new HelperStore({}), /HelperStore needs an AgentBuilder/);
    });

    QUnit.test("per-turn state is fresh for each turn", async function (assert) {
      const oncePerTurn = {
        onModelResponse(context) {
          if (context.getPlan().isFinal()) {
            return [];
          }
          const scratchpad = context.getClientScratchpad();
          if (scratchpad.get("oncePerTurnUsed") === true) {
            return [];
          }
          scratchpad.set("oncePerTurnUsed", true);
          return ["please try again"];
        },
        onToolRound() {
          return [];
        },
      };
      const model = makeMockModel([
        {content: ""},
        {content: "first done"},
        {content: ""},
        {content: "second done"},
      ]);
      const agent = makeAgent(model, [],
        (builder) => builder.getHooks().addRepromptStrategy(oncePerTurn));
      const first = await agent.send("one").getCompleteLog();
      const second = await agent.send("two").getCompleteLog();
      const firstChat = first.filter((x) => x.getType() === "chat").map((x) => x.getPayload());
      const secondChat = second.filter((x) => x.getType() === "chat").map((x) => x.getPayload());
      assert.deepEqual(firstChat, ["first done"]);
      assert.deepEqual(secondChat, ["second done"], "the re-prompt fires again on a new turn");
    });

    QUnit.test("a reprompt round stays out of the history", async function (assert) {
      const repromptOnce = {
        onModelResponse(context) {
          const scratchpad = context.getClientScratchpad();
          if (scratchpad.get("repromptOnceUsed") === true || context.getPlan().isFinal()) {
            return [];
          }
          scratchpad.set("repromptOnceUsed", true);
          return ["transient please"];
        },
        onToolRound() {
          return [];
        },
      };
      const transport = makeMock([
        async () => replyBody("first answer"),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [],
        (builder) => builder.getHooks().addRepromptStrategy(repromptOnce));
      await agent.send("go").getCompleteLog();
      const history = model.getHistory();
      assert.notOk(history.some((x) => x.content === "transient please"));
    });

    QUnit.test("an addition value appends a transient user message", async function (assert) {
      const addOnce = {
        onToolRound(context) {
          if (context.getEntries().length === 0) {
            return [];
          }
          const scratchpad = context.getClientScratchpad();
          if (scratchpad.get("addOnceUsed") === true) {
            return [];
          }
          scratchpad.set("addOnceUsed", true);
          return ["nudge from helper"];
        },
        onModelResponse() {
          return [];
        },
      };
      const transport = makeMock([
        async () => toolBody("echo", 1),
        async () => replyBody("done"),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [makeEchoTool("echo", "real")],
        (builder) => builder.getHooks().addAdditionStrategy(addOnce));
      await agent.send("go").getCompleteLog();
      const secondRound = JSON.parse(transport.calls[1].message);
      assert.ok(secondRound.messages.some(
        (x) => x.role === "user" && x.content === "nudge from helper"));
      assert.notOk(model.getHistory().some((x) => x.content === "nudge from helper"));
    });

    QUnit.test("a checkpoint directive ends the turn as a resumable checkpoint",
      async function (assert) {
        const stop = {onModelResponse: () => [], onToolRound: () => [new CheckpointValue()]};
        const model = makeMockModel([
          {toolCalls: [{id: "call_1", name: "echo", arguments: {}}]},
          {content: "Wrapped up."},
        ]);
        const agent = makeAgent(model, [makeEchoTool("echo", "real")],
          (builder) => builder.getHooks().addCheckpointStrategy(stop));
        const turn = agent.send("go");
        await turn.getCompleteLog();
        assert.ok(turn.isCheckpoint(), "turn ended as a checkpoint");
        const resumed = agent.resume(turn, "continue");
        await resumed.getCompleteLog();
      });

    QUnit.test("a checkpoint directive with an error rejects without another model call",
      async function (assert) {
        const stop = {
          onModelResponse: () => [],
          onToolRound: () => [new CheckpointValue(makeOptionalOf("stop right there"))],
        };
        const model = makeMockModel([
          {toolCalls: [{id: "call_1", name: "echo", arguments: {}}]},
          {content: "never reached"},
        ]);
        const agent = makeAgent(model, [makeEchoTool("echo", "real")],
          (builder) => builder.getHooks().addCheckpointStrategy(stop));
        const error = await getRejection(agent.send("go").getCompleteLog());
        assert.strictEqual(error.message, "stop right there");
        assert.strictEqual(model.conversations.length, 1, "no wrap-up round was made");
      });

    QUnit.test("helper strategies are ignored on the wrap-up round", async function (assert) {
      const noFinal = {
        onModelResponse(context) {
          if (context.getPlan().isFinal()) {
            return ["must not be asked"];
          }
          return [];
        },
        onToolRound() {
          return [];
        },
      };
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "echo", arguments: {}}]},
        {content: "summary"},
      ]);
      const agent = makeAgent(model, [makeEchoTool("echo", "real")], (builder) => {
        builder.setTurnMaxTools(1);
        builder.getHooks().addRepromptStrategy(noFinal);
      });
      const turn = agent.send("go");
      await turn.getCompleteLog();
      assert.ok(turn.isCheckpoint(), "the turn resolved as a checkpoint");
      assert.strictEqual(model.conversations.length, 2, "no third round was made");
    });

    QUnit.test("the lookup marking keeps polls repeatable but skips lookups",
      async function (assert) {
        const executions = [];
        const lookup = makeEchoTool("read", "value", executions, true);
        const model = makeMockModel([
          {toolCalls: [{id: "call_1", name: "read", arguments: {q: "a"}}]},
          {toolCalls: [{id: "call_2", name: "read", arguments: {q: "a"}}]},
          {content: "done"},
        ]);
        const agent = makeAgent(model, [lookup],
          (builder) => new HelperStore(builder).addRepeatedLookup());
        await agent.send("go").getCompleteLog();
        assert.strictEqual(executions.length, 1, "the repeated lookup never ran");
      });

    QUnit.test("different lookup arguments run again", async function (assert) {
      const executions = [];
      const lookup = makeEchoTool("read", "value", executions, true);
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "read", arguments: {q: "a"}}]},
        {toolCalls: [{id: "call_2", name: "read", arguments: {q: "b"}}]},
        {content: "done"},
      ]);
      const agent = makeAgent(model, [lookup],
        (builder) => new HelperStore(builder).addRepeatedLookup());
      await agent.send("go").getCompleteLog();
      assert.strictEqual(executions.length, 2);
    });

    QUnit.test("repeated lookup ends the turn after two skips", async function (assert) {
      const executions = [];
      const lookup = makeEchoTool("read", "value", executions, true);
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "read", arguments: {q: "a"}}]},
        {toolCalls: [{id: "call_2", name: "read", arguments: {q: "a"}}]},
        {toolCalls: [{id: "call_3", name: "read", arguments: {q: "a"}}]},
        {content: "summary"},
      ]);
      const agent = makeAgent(model, [lookup],
        (builder) => new HelperStore(builder).addRepeatedLookup());
      const turn = agent.send("go");
      const log = await turn.getCompleteLog();
      assert.strictEqual(executions.length, 1);
      assert.ok(turn.isCheckpoint(), "two skips checkpointed the turn");
      const skips = toolLogEntries(log).filter((x) => x.fromHelper);
      assert.strictEqual(skips.length, 2);
    });

    QUnit.test("a repeated failing lookup is not skipped but fails the turn",
      async function (assert) {
        const failing = new ToolBuilder();
        failing.setName("lookup");
        failing.setDescription("Lookup which fails.");
        failing.setExecute(async () => {
          throw new Error("boom");
        });
        failing.setOnError(() => "it failed");
        failing.setReadOnly(true);
        const model = makeMockModel([
          {toolCalls: [{id: "call_1", name: "lookup", arguments: {}}]},
          {toolCalls: [{id: "call_2", name: "lookup", arguments: {}}]},
          {content: "summary"},
        ]);
        const agent = makeAgent(model, [failing.build()], (builder) => {
          const store = new HelperStore(builder).addRepeatedLookup();
          store.addStopOnFailedTurns(2, true);
        });
        const turn = agent.send("go");
        await turn.getCompleteLog();
        assert.ok(turn.isCheckpoint(), "failed lookups do not count as successes to skip");
      });

    QUnit.test("same result ends the turn after eight identical rounds", async function (assert) {
      const body = toolBody("poll", 1);
      const transport = makeMock([
        async () => body, async () => body, async () => body, async () => body,
        async () => body, async () => body, async () => body, async () => body,
        async () => replyBody("summary"),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [makeEchoTool("poll", "same result")],
        (builder) => new HelperStore(builder).addSameResult());
      const turn = agent.send("go");
      await turn.getCompleteLog();
      assert.ok(turn.isCheckpoint(), "eight identical rounds checkpointed the turn");
      const polls = toolLogEntries(await turn.getCompleteLog());
      assert.strictEqual(polls.length, 8);
    });

    QUnit.test("a changed result resets the same-result streak", async function (assert) {
      let call = 0;
      const tool = new ToolBuilder();
      tool.setName("poll");
      tool.setDescription("Returns varying results.");
      tool.setExecute(async () => {
        call += 1;
        return call === 5 ? "changed" : "same result";
      });
      const body = toolBody("poll", 1);
      const transport = makeMock([
        async () => body, async () => body, async () => body, async () => body, async () => body,
        async () => body, async () => body, async () => body, async () => body, async () => body,
        async () => body, async () => body,
        async () => replyBody("summary"),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [tool.build()], (builder) => {
        builder.setTurnMaxTools(12);
        new HelperStore(builder).addSameResult();
      });
      const turn = agent.send("go");
      await turn.getCompleteLog();
      assert.ok(turn.isCheckpoint(), "wrapped up at the tool limit, not by repetition");
      assert.strictEqual(call, 12, "the tool ran every round; the changed result reset the streak");
    });

    QUnit.test("an empty reply is re-asked once", async function (assert) {
      const transport = makeMock([
        async () => replyBody(""),
        async () => replyBody("recovered"),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [],
        (builder) => new HelperStore(builder).addEmptyReply());
      await agent.send("go").getCompleteLog();
      assert.strictEqual(transport.calls.length, 2);
      const second = JSON.parse(transport.calls[1].message);
      assert.ok(second.messages.some((x) => x.role === "user" && /empty/i.test(x.content)));
      assert.notOk(model.getHistory().some((x) => /Your reply was empty/.test(x.content || "")));
    });

    QUnit.test("two empty replies resolve with the second one", async function (assert) {
      const transport = makeMock([
        async () => replyBody(""),
        async () => replyBody(""),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [],
        (builder) => new HelperStore(builder).addEmptyReply());
      const log = await agent.send("go").getCompleteLog();
      assert.strictEqual(transport.calls.length, 2, "the model was re-asked exactly once");
      const chat = log.find((x) => x.getType() === "chat");
      assert.strictEqual(chat, undefined, "an empty reply logs no chat entry");
    });

    QUnit.test("tool calls written into the text are recovered", async function (assert) {
      const body = JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: "<tool_call>{\"name\":\"calculate\",\"arguments\":{\"expression\":\"5+5\"}}" +
              "</tool_call>",
          },
        }],
      });
      const executions = [];
      const tool = makeEchoTool("calculate", "10", executions);
      const transport = makeMock([
        async () => body,
        async () => replyBody("the answer is 10"),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [tool],
        (builder) => new HelperStore(builder).addTextToolCall());
      const log = await agent.send("go").getCompleteLog();
      assert.strictEqual(executions.length, 1, "the recovered call ran");
      const chat = log.find((x) => x.getType() === "chat");
      assert.notOk(chat.getPayload().includes("<tool_call>"),
        "the markup was stripped from the logged content");
    });

    QUnit.test("unrecoverable text passes through untouched", async function (assert) {
      const transport = makeMock([
        async () => replyBody("try <tool_call>{\"name\": \"x\" garbage}</tool_call> literally"),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [],
        (builder) => new HelperStore(builder).addTextToolCall());
      const log = await agent.send("go").getCompleteLog();
      const chat = log.find((x) => x.getType() === "chat");
      assert.ok(chat.getPayload().includes("garbage"), "an unparseable block is left alone");
    });

    QUnit.test("malformed arguments are repaired before they run", async function (assert) {
      const executions = [];
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "echo", arguments: "{expression: \"5 + 5\""}]},
        {content: "done"},
      ]);
      const agent = makeAgent(model, [makeEchoTool("echo", "ok", executions)],
        (builder) => new HelperStore(builder).addArgumentRepair());
      await agent.send("go").getCompleteLog();
      assert.strictEqual(executions.length, 1, "the call ran after repair");
    });

    QUnit.test("unrepairable arguments become an empty object", async function (assert) {
      const received = [];
      const tool = new ToolBuilder();
      tool.setName("echo");
      tool.setDescription("Records arguments.");
      tool.setExecute(async (args) => {
        received.push(args);
        return "ok";
      });
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "echo", arguments: "not json at all"}]},
        {content: "done"},
      ]);
      const agent = makeAgent(model, [tool.build()],
        (builder) => new HelperStore(builder).addArgumentRepair());
      await agent.send("go").getCompleteLog();
      assert.deepEqual(received, [{}]);
    });

    QUnit.test("an announced check is re-asked once", async function (assert) {
      const executions = [];
      const transport = makeMock([
        async () => replyBody("Let me also verify the result."),
        async () => toolBody("echo", 2),
        async () => replyBody("Verified."),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [makeEchoTool("echo", "10", executions)],
        (builder) => new HelperStore(builder).addAnnouncedCheck());
      await agent.send("go").getCompleteLog();
      assert.strictEqual(transport.calls.length, 3);
      const second = JSON.parse(transport.calls[1].message);
      assert.ok(second.messages.some((x) =>
        x.role === "user" && /announced a check/i.test(x.content)));
    });

    QUnit.test("consecutive failed rounds reject when autoCheckpoint is false",
      async function (assert) {
        const executions = [];
        const model = makeMockModel([
          {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
          {toolCalls: [{id: "call_2", name: "boom", arguments: {}}]},
          {content: "never reached"},
        ]);
        const errors = [];
        const agent = makeAgent(model, [makeFailingTool("boom", executions)], (builder) => {
          new HelperStore(builder).addStopOnFailedTurns(2, false);
          builder.setOnError((turn) => errors.push(turn.getError()));
        });
        const error = await getRejection(agent.send("go").getCompleteLog());
        assert.strictEqual(executions.length, 2);
        assert.true(/stopped after 2 consecutive rounds/.test(error.message));
        assert.strictEqual(errors.length, 1);
      });

    QUnit.test("consecutive failed rounds checkpoint when autoCheckpoint is true",
      async function (assert) {
        const model = makeMockModel([
          {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
          {toolCalls: [{id: "call_2", name: "boom", arguments: {}}]},
          {content: "Summary of attempts."},
        ]);
        const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
          new HelperStore(builder).addStopOnFailedTurns(2, true);
        });
        const turn = agent.send("go");
        const log = await turn.getCompleteLog();
        assert.ok(turn.isCheckpoint());
        const last = log[log.length - 1];
        assert.strictEqual(last.getType(), "chat");
        assert.strictEqual(last.getPayload(), "Summary of attempts.");
      });

    QUnit.test("the all-fails nudge fires once per streak", async function (assert) {
      const transport = makeMock([
        async () => toolBody("boom", 1),
        async () => toolBody("boom", 2),
        async () => replyBody("gave up"),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
        new HelperStore(builder).addAllToolFailsNudge("Try something completely different.");
      });
      await agent.send("go").getCompleteLog();
      const second = JSON.parse(transport.calls[1].message);
      const nudges = second.messages.filter(
        (x) => x.role === "user" && x.content === "Try something completely different.");
      assert.strictEqual(nudges.length, 1, "nudge added on the next round");
      const third = JSON.parse(transport.calls[2].message);
      const nudgesThird = third.messages.filter(
        (x) => x.role === "user" && x.content === "Try something completely different.");
      assert.strictEqual(nudgesThird.length, 1, "nudge not duplicated on later rounds");
      assert.notOk(model.getHistory().some(
        (x) => x.content === "Try something completely different."));
    });

    QUnit.test("MCP readOnlyHint marks tools as lookups", function (assert) {
      const SCHEMA = {
        type: "object",
        properties: {sql: {type: "string", description: "The SQL."}},
        required: ["sql"],
      };
      const annotated = new McpToolDefinition("query", "Run SQL.", SCHEMA, {readOnlyHint: true});
      const plain = new McpToolDefinition("mutate", "Run SQL.", SCHEMA, {readOnlyHint: false});
      const bare = new McpToolDefinition("copy", "Run SQL.", SCHEMA);
      assert.true(annotated.getIsReadOnlyHint());
      assert.false(plain.getIsReadOnlyHint());
      assert.false(bare.getIsReadOnlyHint());
      assert.deepEqual(annotated.getAnnotations().getValue(), {readOnlyHint: true});
      const builder = new McpClientBuilder();
      builder.setEndpoint("https://example.com/mcp");
      builder.setTransportStrategy(makeMcpMock({}));
      const client = builder.build();
      assert.true(client.buildTool(annotated).getIsReadOnly(),
        "readOnlyHint sets the lookup flag");
      assert.false(client.buildTool(plain).getIsReadOnly());
      assert.false(client.buildTool(bare).getIsReadOnly());
    });

    QUnit.test("the value classes validate their arguments", function (assert) {
      assert.throws(() => new AnswerValue("", "text"), /Call id must be a non-empty string/);
      assert.throws(() => new AnswerValue("call_1", ""), /Text must be a non-empty string/);
      assert.throws(() => new AnswerValue("", ""), /Call id must be a non-empty string/);
      assert.strictEqual(new AnswerValue("call_1", "text").getText(), "text");

      assert.throws(() => new CheckpointValue(makeOptionalOf("")),
        /Error must be a non-empty string when present/);
      assert.strictEqual(new CheckpointValue().getError().getIsPresent(), false);
      assert.strictEqual(new CheckpointValue(makeOptionalOf("stop")).getError().getValue(),
        "stop");

      assert.throws(() => new RewriteValue("content"), TypeError);
      assert.throws(() => new RewriteValue(makeOptionalOf(42)),
        /Content must be an Optional of string/);
      assert.throws(() => new RewriteValue(makeEmpty(), [1, 2]), TypeError);
      assert.throws(() => new RewriteValue(makeEmpty(), makeOptionalOf("nope")),
        /Tool calls must be an Optional of an array/);
      assert.strictEqual(new RewriteValue().getContent().getIsPresent(), false);
      assert.strictEqual(new RewriteValue(makeEmpty(), makeOptionalOf([]))
        .getToolCalls().getIsPresent(), true);
    });

    QUnit.test("HookReturnValueBuilder builds frozen arrays for each common case",
      function (assert) {
        assert.deepEqual(new HookReturnValueBuilder().build(), []);
        assert.deepEqual(new HookReturnValueBuilder().setNoReturn().build(), []);
        assert.deepEqual(new HookReturnValueBuilder().setReturnValue("one").build(), ["one"]);
        assert.deepEqual(new HookReturnValueBuilder().setReturnValues(["a", "b"]).build(),
          ["a", "b"]);
        assert.throws(() => new HookReturnValueBuilder().setReturnValues("nope"),
          /Values must be an array/);
        const built = new HookReturnValueBuilder().setReturnValues([new AnswerValue("c", "t")])
          .build();
        assert.ok(Object.isFrozen(built), "build returns a frozen array");
        assert.strictEqual(built.length, 1);
      });

    QUnit.test("a successful round resets the failure streak", async function (assert) {
      const ok = new ToolBuilder();
      ok.setName("ok");
      ok.setDescription("Succeeds.");
      ok.setExecute(async () => "fine");
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
        {toolCalls: [{id: "call_2", name: "ok", arguments: {}}]},
        {toolCalls: [{id: "call_3", name: "boom", arguments: {}}]},
        {content: "done"},
      ]);
      const agent = makeAgent(model, [makeFailingTool("boom"), ok.build()], (builder) => {
        new HelperStore(builder).addStopOnFailedTurns(2, false);
      });
      const log = await agent.send("go").getCompleteLog();
      const chat = log[log.length - 1];
      assert.strictEqual(chat.getPayload(), "done");
    });

    QUnit.test("stop on failed turns does not fire below the threshold", async function (assert) {
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
        {content: "recovered"},
      ]);
      const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
        new HelperStore(builder).addStopOnFailedTurns(2, false);
      });
      const log = await agent.send("go").getCompleteLog();
      const chat = log[log.length - 1];
      assert.strictEqual(chat.getPayload(), "recovered");
    });

    QUnit.test("turn max tools wins over stop in the same round", async function (assert) {
      const model = makeMockModel([
        {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
        {toolCalls: [{id: "call_2", name: "boom", arguments: {}}]},
        {content: "wrapped up"},
      ]);
      const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
        builder.setTurnMaxTools(2);
        new HelperStore(builder).addStopOnFailedTurns(2, false);
      });
      const turn = agent.send("go");
      const log = await turn.getCompleteLog();
      assert.ok(turn.isCheckpoint(), "turn checkpointed via the tool limit, not the stop policy");
      const chat = log[log.length - 1];
      assert.strictEqual(chat.getPayload(), "wrapped up");
    });

    QUnit.test("the nudge resets with the streak", async function (assert) {
      const ok = new ToolBuilder();
      ok.setName("ok");
      ok.setDescription("Succeeds.");
      ok.setExecute(async () => "fine");
      const transport = makeMock([
        async () => toolBody("boom", 1),
        async () => toolBody("ok", 2),
        async () => toolBody("boom", 3),
        async () => replyBody("done"),
      ]);
      const model = makeModel(transport);
      const agent = makeAgent(model, [makeFailingTool("boom"), ok.build()], (builder) => {
        new HelperStore(builder).addAllToolFailsNudge("Try something completely different.");
      });
      await agent.send("go").getCompleteLog();
      const thirdRound = JSON.parse(transport.calls[2].message);
      const nudges = thirdRound.messages.filter(
        (x) => x.role === "user" && x.content === "Try something completely different.");
      assert.strictEqual(nudges.length, 1, "nudge re-added on the new streak");
    });

    QUnit.test("the nudge is present in a checkpoint resume but not the history",
      async function (assert) {
        const model = makeMockModel([
          {toolCalls: [{id: "call_1", name: "boom", arguments: {}}]},
          {toolCalls: [{id: "call_2", name: "boom", arguments: {}}]},
          {content: "Summary."},
          {content: "Continued."},
        ]);
        const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
          new HelperStore(builder)
            .addAllToolFailsNudge("Try something completely different.")
            .addStopOnFailedTurns(2, true);
        });
        const turn = agent.send("go");
        await turn.getCompleteLog();
        assert.ok(turn.isCheckpoint());
        const resumed = agent.resume(turn, "keep going");
        await resumed.getCompleteLog();
        const resumeCall = model.conversations[model.conversations.length - 1];
        const nudges = resumeCall.messages.filter(
          (x) => x.role === "user" && x.content === "Try something completely different.");
        assert.strictEqual(nudges.length, 1, "resume context carries the nudge");
      });

    QUnit.test("stop on failed turns settings are validated", function (assert) {
      const builder = new AgentBuilder();
      const store = new HelperStore(builder);
      const badArgs = /Count must be a positive integer/;
      assert.throws(() => store.addStopOnFailedTurns(0, false), badArgs);
      assert.throws(() => store.addStopOnFailedTurns(1.5, false), badArgs);
      assert.throws(() => store.addStopOnFailedTurns("2", false), badArgs);
      assert.throws(() => store.addStopOnFailedTurns(2, "yes"),
        /Auto checkpoint must be a boolean/);
      assert.strictEqual(builder.getHelperStrategies().length, 0);
      store.addStopOnFailedTurns(2, true);
      assert.strictEqual(builder.getHelperStrategies().length, 1);
      builder.getHooks().clear();
      assert.strictEqual(builder.getHelperStrategies().length, 0);
    });

    QUnit.test("the nudge message is validated", function (assert) {
      const builder = new AgentBuilder();
      const store = new HelperStore(builder);
      assert.throws(() => store.addAllToolFailsNudge(""), /Message must be a non-empty string/);
      assert.throws(() => store.addAllToolFailsNudge("   "), /Message must be a non-empty string/);
      assert.throws(() => store.addAllToolFailsNudge(42), /Message must be a non-empty string/);
      assert.strictEqual(builder.getHelperStrategies().length, 0);
      store.addAllToolFailsNudge("Try something else.");
      assert.strictEqual(builder.getHelperStrategies().length, 1);
      builder.getHooks().clear();
      assert.strictEqual(builder.getHelperStrategies().length, 0);
    });

    QUnit.test("the failed turn is not recorded by default but is with the flag",
      async function (assert) {
        const transport = makeMock([
          async () => toolBody("boom", 1),
          async () => toolBody("boom", 2),
        ]);
        const model = makeModel(transport, (builder) => {
          builder.setHistoryIncludeFailedTurns(true);
        });
        const agent = makeAgent(model, [makeFailingTool("boom")], (builder) => {
          new HelperStore(builder).addStopOnFailedTurns(2, false);
        });
        await getRejection(agent.send("go").getCompleteLog());
        const roles = model.getHistory().map((x) => x.role);
        assert.deepEqual(roles, ["user", "assistant", "tool", "assistant", "tool"]);
      });
  });
}

export {buildHelperStrategyTests};
