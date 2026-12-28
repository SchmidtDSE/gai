# Gai
Globally embeddable AI harness.

[Demo / documentation](https://schmidtdse.github.io/gai/) · [Quickstart](https://github.com/SchmidtDSE/gai/blob/main/quickstart.md) · [API details](https://schmidtdse.github.io/gai/jsdoc/)

<br>

## Purpose
Based on [GLEN](https://schmidtdse.github.io/glen/), this JS microlibrary offers a generalized AI harness running fully in browser. Gai lets you add a large language model (LLM) behind an OpenAI API compatible endpoint to any webpage, letting the user's browser connect to AI directly without any other software install or involving your own servers.

Supporting tool calls and MCP, here are some things you can build with Gai:

 - Embedded chatbot helping users navigate and understand documentation.
 - AI assistant for using browser-based tools.
 - LLM user support to fill out forms or complete online workflows.
 - Intelligent processing of user files while keeping those files on the user's machine.

<br>

## Setup
Gai can be added a few different ways. The snippets below import from `./gai.min.js`; adjust the path to wherever you host the bundle (or use the ES module build).

As an ES module (minified), for example with `<script type="module">`:

```html
<script type="module">
  import {ModelBuilder} from "./gai.min.js";
  const modelBuilder = new ModelBuilder();
</script>
```

As a classic script, which defines the global `gai` (works from `file://` too):

```html
<script src="gai.iife.min.js"></script>
<script>
  const modelBuilder = new gai.ModelBuilder();
</script>
```

Or as plain ES modules with no build step at all: import the files in [js/](js/) directly.

We recommend downloading these from our GitHub Pages at the following URLs instead of using a CDN:

 - [gai.min.js](https://schmidtdse.github.io/gai/gai.min.js) (ES module)
 - [gai.iife.min.js](https://schmidtdse.github.io/gai/gai.iife.min.js) (classic script, defines the global `gai`)

Each is published with a source map alongside it.

<br>

## Usage
This is a full sequenced guide to getting Gai working for you. If you would rather try it in the browser first, the [landing page](https://schmidtdse.github.io/gai/) has interactive demos that run against your own endpoint and API key (the key stays in your browser and is only sent to the endpoint you configure).

### Adding chat
We can start by creating a Model which can only talk but can't use tools.

```javascript
import {ModelBuilder} from "./gai.min.js";

const modelBuilder = new ModelBuilder();
modelBuilder.setEndpoint("https://openrouter.ai/api/v1");
modelBuilder.setApiKey("sk-or-...");
modelBuilder.setModelName("thinkingmachines/inkling-2-small");

const model = modelBuilder.build();

const response = await model.sendMessage("Howdy!").getCompleteResponse();
console.log(response);
```

Quite a few options are available for configuring how the model works, which can be carried over to tool use later as well. By default gai sends no sampling or reasoning parameters at all — `temperature`, `top_p` and the reasoning field are omitted from the request unless you set them, so the provider's own defaults (for example the model's `generation_config.json` on vLLM) apply.

<details>
<summary>More info about model and model builder</summary>

`ModelBuilder` methods (all optional, all must be called before `build()`):

| Method | Default | Description |
| --- | --- | --- |
| `setEndpoint(url)` | `https://openrouter.ai/api/v1` | Base URL of an OpenAI API compatible endpoint. `/chat/completions` is appended. |
| `setApiKey(key)` | `""` | API key sent as a bearer token. A blank key omits the `Authorization` header. |
| `setModelName(name)` | `thinkingmachines/inkling-2-small` | Model to request. |
| `setTemperature(t)` / `clearTemperature()` | unset | Sampling temperature, between 0 and 2. Unset sends nothing; the provider default applies. |
| `setTopP(p)` / `clearTopP()` | unset | Nucleus sampling parameter, between 0 and 1. Unset sends nothing; the provider default applies. |
| `setSeed(seed)` / `clearSeed()` | unset | Seed for reproducible sampling. |
| `setMaxTokens(n)` / `clearMaxTokens()` | `16000` | Maximum tokens to generate; a positive integer. |
| `setReasoningLevel(level)` / `omitReasoning()` | unset | Reasoning level to request: `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"` or `"max"` (`"none"` disables reasoning). Unset sends no reasoning field; the provider default applies. `omitReasoning()` restores the default. |
| `setPromptCache(flag)` | `false` | Ask the provider to cache the prompt prefix. |
| `setResponseTimeout(seconds)` / `clearResponseTimeout()` | `300` | Per-request timeout; a positive integer. |
| `setClientHeaderHosts(hosts)` | `[]` | Host suffixes (e.g. `["nrp-nautilus.io"]`) that receive the `X-Client` attribution header. |
| `setReasoningType(name)` | `"OpenRouter"` | How the reasoning level is expressed: `"OpenRouter"` or `"vLLM"` (case-insensitive). |
| `setSystemPrompt(text)` / `clearSystemPrompt()` | unset | System prompt sent as the first message on every request; never stored in the history. |
| `setSessionId(id)` / `useRandomSessionId()` | random | Positive integer session id sent with requests. |
| `setTransportStrategy(strategy)` | `FetchTransportStrategy` | Custom transport, mainly for testing. |
| `setHistoryEnabled(flag)` | `true` | Keep a conversation history across sends; `sendMessage` sends prior turns. |
| `setHistoryIncludeReasoning(flag)` | `false` | Store reasoning text on assistant messages in the history. |
| `setHistoryIncludeFailedTurns(flag)` | `false` | Record turns that fail or are cancelled in the history. |
| `setMaxHistoryMessages(n)` / `clearMaxHistoryMessages()` | unlimited | Cap the history; whole oldest rounds are dropped first. |
| `setHistory(messages)` / `getHistory()` / `clearHistory()` | unset | Seed the conversation the model starts with; validated (roles, tool-call pairing) and trimmed to the cap at build time. |

**Note:** By default gai sends no sampling or reasoning parameters at all — `temperature`, `top_p` and the reasoning field are omitted unless you set them. Why: hard-coding e.g. greedy decoding (temperature 0) overrides what model cards recommend and can trap thinking models in repetition loops, so the only portable default is to defer to the provider's (or the model's `generation_config.json` on vLLM). Set them explicitly to override.

Callbacks can also be added for UI. Each takes a callback whose argument is the `Prompt`: `setOnThinkingStart`, `setOnThinkingEnd`, `setOnReasoning`, `setOnResponse`, `setOnError` and `setOnRetry`.

The model keeps a conversation history by default: each `sendMessage` sends the prior turns along and stores the reply, so a page can hold a multi-turn conversation without threading messages by hand. `getHistory()` returns a copy of the stored messages and `clearHistory()` empties them. Cancelled and failed turns are not recorded (a cancel at the tool-call limit counts as completed); reasoning is not stored unless `setHistoryIncludeReasoning(true)`. The agent shares the same history, so an agent's sends remember earlier turns too; `agent.getHistory()` and `agent.clearHistory()` delegate to the model.

The built `Model` is immutable and has a getter for every setting above. `sendMessage(message)` returns a `Prompt` immediately and never sends tools or a tool choice; use the Agent layer for tool use. Getters for values which may be unset return an [`Optional`](https://schmidtdse.github.io/gai/jsdoc/Optional.html) instead of null: check `getIsPresent()` and read the value with `getValue()`. Setters take plain values. A `Prompt` has `cancel()`, `getCompleteResponse(): Promise<string>`, `getReasoning(): Optional<string>`, `getError(): Optional<Error>`, `getRetryCount(): number`, `isCancelled(): boolean`, `getChatId(): number`, `getUserMessage(): string`, `getFinishReason(): Optional<string>` and `getToolCalls(): [ToolCall]` (empty unless the model requested tools through an Agent). Transient failures (timeouts, network errors, 5xx and 429) are retried once automatically.
</details>

### Creating a tool
In addition to chatting, we can build tools for our AI to use. We will use [Kalker](https://kalker.xyz) which helps our LLM perform calculations. We will do this by building upon our prior model that we created in the prior step.

First, we specify how the tool can be used. In this case there is just a single property in the parameters passed to Kalker. It contains the expression to be evaluated.

```javascript
import {ToolObjectParamsBuilder} from "./gai.min.js";

const EXPRESSION_DESCRIPTION =
  "A mathematical expression to evaluate, for example '2 + 2' or 'sin(pi / 2)'. " +
  "Supports variables, functions, derivatives and integrals.";

const paramsBuilder = new ToolObjectParamsBuilder();
paramsBuilder.addProperty(
  true,  // Required
  "expression",  // Name
  "string",  // Type
  EXPRESSION_DESCRIPTION  // Full description
);
const kalkerParams = paramsBuilder.build();
```

Next, we can register the tool using that set of parameters.

```javascript
import {ToolBuilder} from "./gai.min.js";

const KALKER_DESCRIPTION =
  "Evaluate a mathematical expression using the Kalker calculator and return the result.";

const kalkerBuilder = new ToolBuilder();
kalkerBuilder.setName("calculate");
kalkerBuilder.setDescription(KALKER_DESCRIPTION);
kalkerBuilder.setParams(kalkerParams);

kalkerBuilder.setExecute(async (args) => {
  const expression = args.expression;
  const out = await kalker.evaluate(expression);
  return JSON.stringify({
    success: true,
    expression: expression,
    result: out,
  });
});

kalkerBuilder.setOnError((err) => JSON.stringify({
  success: false,
  error: `Calculation failed: ${err.message}`,
}));

const kalkerTool = kalkerBuilder.build();
```

Note that this callback could execute any JS function. `execute` is called as `execute(args, signal)` where `signal` is an `AbortSignal` that aborts when the turn is cancelled or the tool times out, so it can be passed on to `fetch` or similar. `setExecuteTimeout(seconds)` limits how long a call may take; a timeout fails only that call and the turn continues.

### Creating an agent
Finally, giving our model access to tools makes it into an agent.

```javascript
import {AgentBuilder} from "./gai.min.js";

const agentBuilder = new AgentBuilder();
agentBuilder.setModel(model);
agentBuilder.addTool(kalkerTool);

const agent = agentBuilder.build();
const turn = agent.send("What is 5 + 5? Please use Kalker.");
const log = await turn.getCompleteLog();
```

<details>
<summary>More details about approval</summary>

By default, tool calls are auto-approved. To have the user confirm each call before it runs, pass `false` to `setAutoApprove` and register `setOnToolProposal`. The callback receives the `Turn` and a `ToolRequest`:

```javascript
agentBuilder.setAutoApprove(false);
agentBuilder.setOnToolProposal((turn, request) => {
  const ok = window.confirm(`Allow ${request.getName()}(${request.getArguments()})?`);
  if (ok) {
    request.approve();
  } else {
    request.deny("User declined");
  }
});
```

A `ToolRequest` has `getId()`, `getName()`, `getArguments()` (raw JSON string), `getStatus()` (`"pending"`, `"approved"` or `"denied"`), `getReason()`, `approve()` and `deny(reason)`. The first decision wins and later calls are no-ops. `onToolProposal` is not called when auto-approve is on; if the callback throws, the call is denied. Denying a call stops the turn, exactly like cancelling it: the call is logged with `error: true`, no tool runs, and `getCompleteLog()` rejects with an `AbortError`.
</details>

Like with the model, there are lots of options to customize how an agent works. These are largely done through the builder.

<details>
<summary>More info about agent and agent builder</summary>

`AgentBuilder` methods:

| Method | Default | Description |
| --- | --- | --- |
| `setModel(model)` | required | The `Model` to use. `build()` throws if unset. |
| `addTool(tool)` | none | Register a built `Tool`. Throws on duplicate names. |
| `getTools()` | `[]` | The tools, in the order added. |
| `setTurnMaxTools(n)` / `clearTurnMaxTools()` | unset | Positive integer cap on tool calls per turn. At the limit the turn wraps up with a summary and `Turn.isCheckpoint()` is true. |
| `setToolChoice(choice)` | `"auto"` | `"auto"`, `"required"` (first round only) or `"none"`. Sent only when tools exist; never sent by the Model layer. |
| `setAutoApprove(flag)` | `true` | `false` routes every call through `onToolProposal`. |
| `setMaxToolResultChars(n)` / `clearMaxToolResultChars()` | unset | Cap a tool result to `n` Unicode characters; longer results are truncated with an omitted-characters marker. Applies to the tool message, the turn log and the stored history. |
| `getHooks()` | none | Get the agent's `HookSet`: stack helper strategies via typed adders (`addRewriteStrategy`, `addAnswerStrategy`, `addRepromptStrategy`, `addAdditionStrategy`, `addCheckpointStrategy`). A strategy observes the turn at two seams (after the model responds, before tools run; and after each round of tool results) and may rewrite the reply, answer a call without running it, ask the model again, add a transient message or end the turn as a resumable checkpoint. The pre-provided strategies are registered with `HelperStore` — see [Optional and helper strategies](#optional-and-helper-strategies). |

Callbacks (each takes the `Turn`, except where noted): `setOnThinkingStart`, `setOnThinkingEnd`, `setOnReasoning`, `setOnToolProposal(turn, request)`, `setOnToolExecuting(turn, request)`, `setOnToolResults`, `setOnResponse`, `setOnError`, `setOnRetry`, and `setOnCheckpoint` (fires once, after `onResponse`, when the turn resolves at the tool-call limit).

The built `Agent` is immutable and has getters for these values. `agent.send(message)` returns a `Turn` immediately. A `Turn` has `cancel()`, `isCancelled()`, `isCheckpoint()`, `isResumable()`, `getConversation()`, `getChatId()`, `getUserMessage()`, `getResponses()`, `getError()`, `getRetryCount()` and `getCompleteLog(): Promise<TurnResponse[]>`. Each `TurnResponse` has `getType()` (`"reasoning"`, `"chat"` or `"toolCall"`) and `getPayload()` (for `"toolCall"`, a JSON string `{id, name, arguments, result, error, fromHelper}` where `fromHelper` marks a result a helper strategy answered without running the tool). A turn that resolved at the tool limit can be continued with `agent.resume(turn, "message")`.
</details>

### Optional and helper strategies

<details>
<summary>Optional: how unsettable values are represented</summary>

Getters for values which may be unset return an [`Optional`](https://schmidtdse.github.io/gai/jsdoc/Optional.html) instead of null. Check `getIsPresent()` and read the value with `getValue()` (throws when empty), or fall back with `getValueOrDefault(defaultValue)` / `getValueOrDo(callback)`. Setters take plain values, and there is no `null`/`undefined` ambiguity to guess at: an absent value is an absent `Optional`. `Optional`, `makeEmpty()` and `makeOptionalOf(value)` are exported from the entry point like everything else.

```javascript
const turnMax = agent.getTurnMaxTools();
if (turnMax.getIsPresent()) {
  console.log("capped at", turnMax.getValue());
}
const includeReasoning = model.getHistoryIncludeReasoning();  // boolean, not optional
```
</details>

<details>
<summary>Helper strategies: guards for weak models and experimental hosts</summary>

Weak or self-hosted models can fall into loops a capable model would not: re-sending the same lookup over and over, answering with empty replies, or announcing a check they never run. Helper strategies are stackable, opt-in guards that observe the turn at two seams and correct it.

```javascript
import {AgentBuilder, HelperStore} from "./gai.min.js";

const agentBuilder = new AgentBuilder();
agentBuilder.setModel(model);
agentBuilder.addTool(readLookupTool);

const helpers = new HelperStore(agentBuilder);
helpers
  .addArgumentRepair()     // broken JSON tool arguments are repaired before they enter history
  .addTextToolCall()       // <tool_call>...</tool_call> in the reply text is recovered and run
  .addEmptyReply()         // an empty reply is re-asked once
  .addAnnouncedCheck()     // "Let me verify..." with no tool call is re-asked once
  .addRepeatedLookup()     // an identical lookup is answered with the earlier result
  .addSameResult()         // 8 identical (args, result) rounds end the turn
  .addAllToolFailsNudge("Try something completely different.")  // once per failing streak
  .addStopOnFailedTurns(3, true);                              // 3 failing rounds end the turn

const agent = agentBuilder.build();
```

Call order is stacking order — the recommended order is repair -> detect -> stop as shown (`addAll()` stacks the full set in that order, with GLEN's nudge and stop defaults; pass `addAll(count, autoCheckpoint)` to override the stop). The built-in strategies:

| Strategy (HelperStore method) | What it does |
| --- | --- |
| `addArgumentRepair()` | Rewrites arguments that are not valid JSON before they enter history; unrepairable arguments become `"{}"`. |
| `addTextToolCall()` | Recovers `<tool_call>{...}</tool_call>` written into the reply text and runs it. |
| `addEmptyReply()` | Re-asks a reply with no text and no tool calls, once per turn. |
| `addAnnouncedCheck()` | Re-asks a final answer that announces a check it never ran, once per turn. |
| `addRepeatedLookup()` | Answers a lookup called with the same arguments as an earlier success in the turn, instead of running it; marks entries `fromHelper: true`; two such skips end the turn as a resumable checkpoint. Lookups are marked with `ToolBuilder.setReadOnly(true)` or MCP's `readOnlyHint`. |
| `addSameResult()` | Ends the turn as a checkpoint after 8 unbroken rounds with the same call and the same result. Applies to all tools, including lookups. |
| `addAllToolFailsNudge(message)` | Adds `message` as a transient user message once per streak of all-failing rounds; never recorded in history. |
| `addStopOnFailedTurns(count, autoCheckpoint)` | Stops the turn after `count` consecutive all-failed rounds; `true` ends as a resumable checkpoint, `false` rejects with an error. |
| `addAll(count = 2, autoCheckpoint = true)` | Stacks the built-in helpers in the recommended order, including the all-fails nudge and the stop after two consecutive all-failed rounds with a resumable checkpoint (GLEN's defaults); pass `count` and `autoCheckpoint` to override the stop. |

Custom strategies are plain objects which implement both `onModelResponse(context)` and `onToolRound(context)` (return an empty array to stay silent at a seam), registered on the `HookSet` from `agentBuilder.getHooks()` with the phase's adder; `onModelResponse` runs after the reply is parsed and before any tool runs, `onToolRound` after each round of results. Hook methods must return an array of the phase's narrow values (possibly empty); `HookReturnValueBuilder` (exported from the entry point) builds it fluently. See [DEVELOPING.md](DEVELOPING.md) for the full contract, and the tool-call log entries (`getCompleteLog()`) carry `fromHelper: true` for calls a helper answered without running.
</details>

<br>

## Building
Convinced? Interested in contributing to Gai or putting Gai into your own projects?

### Developing
Gai is pure JS in the [js directory](https://github.com/SchmidtDSE/gai/tree/main/js). See [DEVELOPING.md](DEVELOPING.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

### Open Source
Uses open source:

 - [esbuild](https://esbuild.github.io/) under [MIT](https://github.com/evanw/esbuild/blob/main/LICENSE.md).
 - [ESLint](https://eslint.org/) under [MIT](https://github.com/eslint/eslint/blob/main/LICENSE).
 - [Grunt](https://gruntjs.com/) under [MIT](https://github.com/gruntjs/grunt/blob/main/LICENSE).
 - [grunt-contrib-connect](https://github.com/gruntjs/grunt-contrib-connect) under [MIT](https://github.com/gruntjs/grunt-contrib-connect/blob/main/LICENSE-MIT).
 - [grunt-contrib-qunit](https://github.com/gruntjs/grunt-contrib-qunit) under [MIT](https://github.com/gruntjs/grunt-contrib-qunit/blob/main/LICENSE-MIT).
 - [QUnit](https://qunitjs.com/) under [MIT](https://github.com/qunitjs/qunit/blob/main/LICENSE.txt).
 - [JSDoc](https://jsdoc.app/) under [Apache-2.0](https://github.com/jsdoc/jsdoc/blob/main/LICENSE).
 - [Puppeteer](https://pptr.dev/) under [Apache-2.0](https://github.com/puppeteer/puppeteer/blob/main/LICENSE).
 - [pnpm](https://pnpm.io/) under [MIT](https://github.com/pnpm/pnpm/blob/main/LICENSE).
 - [Comrak](https://comrak.ee/) under [BSD-2-Clause](https://github.com/kivikakk/comrak/blob/main/COPYING) (documentation build only).
 - [Prism](https://prismjs.com/) under [MIT](https://github.com/PrismJS/prism/blob/v2/LICENSE) (landing page only).
 - [kalk (`@paddim8/kalk`)](https://github.com/PaddiM8/kalker) under [MIT](https://github.com/PaddiM8/kalker/blob/master/LICENSE) (landing page demo only).
 - [Bricolage Grotesque](https://github.com/ateliertriay/bricolage), [Crimson Pro](https://github.com/googlefonts/crimsonpro) and [DM Mono](https://github.com/googlefonts/dm-mono) under the [SIL Open Font License 1.1](https://openfontlicense.org/) (landing page only).

Some build scripts use pnpm. Third-party copies of the landing page assets live in `landing/third_party/` (downloaded by `support/install_site_deps.sh`, hashes in `support/dep_hashes.json`) with their licenses in `landing/third_party/licenses/`.

<br>

## License
This project's code is available under the [BSD-3-Clause license](LICENSE.md). All documentation is available under the [Creative Commons CC-BY 4.0 International License](https://creativecommons.org/licenses/by/4.0/deed.en).
