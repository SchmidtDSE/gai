# Gai
A tiny JS harness for an OpenAI API compatible endpoint based on the GLEN `agent.js` that formalizes types for re-use and portability. **The name is temporary and is a translation of a glen.**

<br>

## Objective
Some DSE projects such as Josh and Kigali Sim have support for AI assistants through LLMs.txt but offering integrated chat into these interfaces may be useful for these government partners:

 - **Accessible**: Institutionally, some of our partners cannot easily install new software. We intend the software to work fully from in-browser without any external install.
 - **Private**: Some of our users have strict data privacy requirements where they choose which computers their data transit and under what terms. At this time DSE is not interested in offering those servers due compliance burden and some users may have regional data center restrictions.
 - **Independent**: Though users may get access to OpenRouter or similar through DSE, they should be able to use this software without engaging with us or our partners. They should just be able to open the web page.

The GLEN project already provides a minimal client-side harness, completing some of this project’s goals in vanilla JS. This uses its `agent.js` as its base to target an API for portability. We will maintain vanilla JS for easy re-use in projects regardless of npm integration.

<br>

## Design
There are two levels of usage: a low-level model which does not interpret tool calls and an agent harness which performs the tool loop.

### Model
We start with an API for choosing a model:

```javascript
import {ModelBuilder} from "./gai.js";

const modelBuilder = new ModelBuilder();
modelBuilder.setEndpoint("https://openrouter.ai/api/v1");
modelBuilder.setApiKey("sk-or-...");
modelBuilder.setModelName("deepseek/deepseek-v4.1-flash-1017");

const model = modelBuilder.build();

const responsePromise = model.sendMessage("What is 5 + 5?");
```

If not specified, OpenRouter is used with DeepSeek v4.1 Flash 1017. Additionally, the following are options:

- `setTemperature(temperature)` (default 0)
- `setTopP(p)` (default 1)
- `setSeed(seed)` (default no seed) which can be removed with `clearSeed()`
- `setMaxTokens(maxTokens)` (default 16000) but is a positive integer or exception thrown. The maximum can be removed with `clearMaxTokens()`
- `setReasoning(reasoningFlag)` (default true) where the flag must be boolean.
- `setPromptCache(promptCacheFlag)` (default false) where flag must be boolean.
- `setResponseTimeout(timeoutSeconds)` (default 300) where this must be a positive integer which can be removed with `clearResponseTimeout()`.
- `setClientHeaderHosts(hosts)` (default is empty array) where hosts is a list of strings like `["nrp-nautilus.io"]` which are host suffixes that receive the X-Client attribution header.
- `setReasoningType(strategyName)` (default "OpenRouter") where `strategyName` (case-insensitive) is "OpenRouter" or "vLLM" and selects how the reasoning flag is expressed in the request. An exception is thrown for an unknown name.
- `setSessionId(sessionId)` (default is random) where sessionId must be a positive integer or which can be given a new default by calling `useRandomSessionId()`.

Callbacks can also optionally be added for UI:

 - `void setOnThinkingStart(callback)` where callback takes argument of Prompt object.
 - `void setOnThinkingEnd(callback)` where callback takes argument of Prompt object.
 - `void setOnReasoning(callback)` where callback takes argument of Prompt object.
 - `void setOnResponse(callback)` where callback takes argument of Prompt object.
 - `void setOnError(callback)` where callback takes argument of Prompt object.
 - `void setOnRetry(callback)` where callback takes argument of Prompt object.

In the built `Model` object there are getters for values provided to the `ModelBuilder` but are made immutable in addition to `Prompt sendMessage(string message)`. Exception thrown on invalid parameter. Note that `sendMessage` never sends tools or a tool choice and the model never runs tools. For that, the agent layer is required (tool choice is an Agent option). The agent layer talks to the model through a package-internal `_sendConversation(messages, tools, toolChoice)` (which `sendMessage` delegates to) and reads any tool calls the model requested from `Prompt.getToolCalls()`.

The `Prompt` object has `cancel()`, `getChatId(): int`, `getUserMessage(): str`, `getCompleteResponse(): Promise<str>`, `getReasoning(): str|null`, `getError(): Error|null`, `getRetryCount(): int`, `isCancelled(): bool`, and `getToolCalls(): [ToolCall]` (empty unless the model requested tools, which only happens through an Agent). A `ToolCall` has `getId(): str`, `getName(): str` and `getArguments(): str` (raw JSON text from the model).

To support testing, we should also add a `setTransportStrategy(strategy)` where `strategy` is an object with a single method `Promise<string> send(url, message, method, headers, signal)` where the first three parameters are strings, `headers` is an optional object, and `signal` is an optional `AbortSignal` used for cancel and timeout. We should make a `FetchTransportStrategy` that provides a default implementation.

### Agent
We continue with a class that runs the actual agent loop. This takes a model with additional safeguards. Note that the `kalkerTool` example is defined in the next section.

```javascript
import {AgentBuilder} from "./gai.js";

const agentBuilder = new AgentBuilder();
agentBuilder.setModel(model);
agentBuilder.addTool(kalkerTool);

const agent = agentBuilder.build();
const turn = agent.send("What is 5 + 5?");
const log = await turn.getCompleteLog();
```

Note that tools would be required for interacting with a workspace of files or public internet and is project specific. The agent builder also has:

 - `addTool(tool)` where `tool` is a built `Tool` whose name is not already added (an exception is thrown otherwise). `getTools()` returns the tools in the order added.
 - `setTurnMaxTools(count)` where count is a positive integer of max tool calls allowed in a turn. If a non-positive integer, an exception is thrown. This maximum can be removed via `clearTurnMaxTools()`. Default is no max.
 - `setToolChoice(toolChoice)` (default "auto") where the choice string needs to be auto, required, or none. `AgentToolChoice` (`AUTO`, `REQUIRED`, `NONE`) holds the values. It is sent with the tools to the model, never without tools; "auto" is always sent when tools exist and "required" applies to the first round only. The Model layer itself never sends it.
 - `setAutoApprove(flag)` (default is true) where flag is true or false. False means that `onToolProposal` will be called and user will need to respond to requests before the turn can condtinue.

Callbacks can also optionally be added for UI:

 - `setOnThinkingStart(callback)` where callback takes argument of Turn object.
 - `setOnThinkingEnd(callback)` where callback takes argument of Turn object.
 - `setOnReasoning(callback)` where callback takes argument of Turn object.
 - `setOnToolProposal(callback)` which has `Turn` and `ToolRequest` as arguments where `ToolRequest` has `getId()`, `getName()`, `getArguments()`, `getStatus()` ("pending", "approved" or "denied"), `getReason()`, `approve()` and `deny(reason)` (the first decision wins). Not called on auto-approve. Denying a call stops the turn.
 - `setOnToolExecuting(callback)` which has `Turn` and `ToolRequest` as arguments.
 - `setOnToolResults` where callback takes argument of Turn object.
 - `setOnResponse(callback)` where callback takes argument of Turn object.
 - `setOnError(callback)` where callback takes argument of Turn object.
 - `setOnRetry(callback)` where callback takes argument of Turn object.
 - `setOnCheckpoint(callback)` where callback takes argument of Turn object. Fires at the end of every completed round (after `onToolResults` or `onResponse`) when the turn's responses are consistent; not on error or cancel.

The resulting `Agent` model has getters for these values made immutable in addition to `Turn send(string message)`.

The `Turn` object has `cancel()`, `isCancelled(): bool`, `isCheckpoint(): bool` (true when the turn ended at the turn max tools limit), `getChatId(): int`, `getUserMessage(): str`, `getResponses(): [TurnResponse]`, `getError(): Error|null`, `getRetryCount(): int` and `getCompleteLog(): Promise<[TurnResponse]>`. Cancel (and a denied tool call) rejects the complete log with an `AbortError` and keeps the responses so far.

The `TurnResponse` object has `getType(): str` (either "reasoning", "chat", "toolCall") and `getPayload(): str`. For "toolCall" the payload is a JSON string `{"id", "name", "arguments", "result", "error"}` written once the call has finished, where `result` is the string returned to the model and `error` is true if the call failed, was unknown or had malformed arguments.

### Tool
Tools are available to `Agent` objects and have to be registered in order for the harness to make them visible to the model (`agentBuilder.addTool`).

Here is an example creating the [Kalker](https://kalker.xyz) tool seen in the agent section:

```javascript
import {ToolBuilder} from "./gai.js";

const kalkerBuilder = new ToolBuilder();
kalkerBuilder.setName("calculate");
kalkerBuilder.setDescription(KALKER_DESCRIPTION);
kalkerBuilder.setParams(kalkerParams);  // Built below

kalkerBuilder.setExecute(async (args, signal) => {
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

The parameters (`kalkerParams`) can be provided as a plain `Object` in JS or can be built up using an optional `ToolObjectParamsBuilder` helper:

```javascript
import {ToolObjectParamsBuilder} from "./gai.js";

const paramsBuilder = new ToolObjectParamsBuilder();
paramsBuilder.addProperty(
    true,  // Required
    "expression",  // Name
    "string",  // Type
    EXPRESSION_DESCRIPTION  // Full description
);
const kalkerParams = paramsBuilder.build();
```

`execute` is called as `execute(args, signal)` where `signal` is an `AbortSignal` which aborts when the turn is cancelled or the tool times out, so it can be passed on to `fetch` or similar. Using it is optional (a function taking only `args` works, and a tool which ignores the signal is still stopped waiting on). `Tool.run(args, signal)` takes the optional signal and never rejects for a tool failure: a cancel (`AbortError`) or timeout (`TimeoutError`) is turned into text by `onError` like any other failure. `setExecuteTimeout(timeoutSeconds)` (positive integer) limits how long `execute` may take and `clearExecuteTimeout()` removes it; there is no timeout by default and `getExecuteTimeout()` is null. A timeout fails only that call (reported to the model through `onError`) and does not end the turn.

Properties which are more than a plain scalar (enums, defaults, arrays and nested objects) use `ToolPropertyBuilder`, whose result is added with `addToolProperty`. The four-argument `addProperty` is a shortcut for scalar properties and `ToolBuilder.setParams` still accepts any plain `Object`:

```javascript
import {ToolPropertyBuilder} from "./gai.js";

const unitBuilder = new ToolPropertyBuilder();
unitBuilder.setName("unit");
unitBuilder.setType("string");
unitBuilder.setDescription("Unit of the result.");
unitBuilder.setEnumValues(["meters", "feet"]);  // clearEnumValues() removes it
unitBuilder.setDefaultValue("meters");  // clearDefaultValue() removes it
paramsBuilder.addToolProperty(unitBuilder.build());

const tagsBuilder = new ToolPropertyBuilder();
tagsBuilder.setName("tags");
tagsBuilder.setType("array");
tagsBuilder.setDescription("Tags to match.");
tagsBuilder.setItemsType("string");  // or setItemsParams(objectSchema) for objects
paramsBuilder.addToolProperty(tagsBuilder.build());

const placeParamsBuilder = new ToolObjectParamsBuilder();
placeParamsBuilder.addProperty(true, "city", "string", "City name.");

const placeBuilder = new ToolPropertyBuilder();
placeBuilder.setName("place");
placeBuilder.setType("object");
placeBuilder.setDescription("Where to look.");
placeBuilder.setObjectParams(placeParamsBuilder.build());
paramsBuilder.addToolProperty(placeBuilder.build());
```

Schemas are emitted without `additionalProperties: false` and there is no strict mode, and the agent does not validate arguments against the schema. Convenience functions to build MCP-based tools are described in the MCP section.

### MCP
MCP is offered as an add-on to the core-library by re-using `mcp-client.js` from GLEN.

```javascript
import {
    McpClient,
    McpClientBuilder,
    ToolBuilder,
    ToolObjectParamsBuilder
} from "./gai.js";

const clientBuilder = new McpClientBuilder();
clientBuilder.setEndpoint("https://duckdb-mcp.nrp-nautilus.io/mcp");
clientBuilder.setHeaders({ Authorization: "Bearer YOUR_TOKEN" });

const client = clientBuilder.build();

await client.connect();

const paramsBuilder = new ToolObjectParamsBuilder();
paramsBuilder.addProperty(true, "sql", "string", SQL_DESCRIPTION);
paramsBuilder.addProperty(false, "limit", "number", LIMIT_DESCRIPTION);
const params = paramsBuilder.build();

const queryBuilder = new ToolBuilder();
queryBuilder.setName("run_query");
queryBuilder.setDescription(QUERY_DESCRIPTION);
queryBuilder.setParams(params);

queryBuilder.setExecute(async (args) => {
  const sql = (args.sql || "").trim().replace(/;+\s*$/, "");
  checkIsSql(sql);  // Assumed implemented elsehwere

  const hasLimit = Number.isInteger(args.limit) && args.limit > 0;  
  const limit = hasLimit ? args.limit : DEFAULT_LIMIT;
  const wrapped = `SELECT * FROM (${sql}) _q LIMIT ${limit}`;

  const text = await client.callTool("query", { sql_query: wrapped });
  return JSON.stringify({ success: true, limit, result: text });
});

queryBuilder.setOnError((err) =>
  JSON.stringify({
    success: false,
    error: `SQL execution failed: ${err.message}`,
  })
);

const queryTool = queryBuilder.build();
```

### Notes
The `set` and `on` methods on the Builders will clear prior values but instances already made with `build` are not impacted.

<br>

## Construction
This prototype is to be built through a multi-agent flow.

### Proceedure
An agent (coordinating agent) will be assigned a component and it will do the following:

 - **Design**: Use a sub-agent to look at existing code and design a full solution. This agent should not yet modify live code but further clarify the implementation plan, highlighting questions for the user as needed. That plan should be written into this file in the subsection corresponding to the component assigned. It should only work on the component assigned. Please also have this sub-agent check if some of the work that needs to be done is better in or mentioned as assigned to later components and indicate that work as out of scope. Where a design question hinges on documented behavior of a library, API, or platform (for example TeaVM / WASM constraints or a provider request format), have this sub-agent use web search to learn more about the problem and confirm assumptions rather than guess. Check git diff before concluding.
 - **Implement**: Use a sub-agent to implement the component, completing only the component assigned. A description of what was done should be written into this file. This sub-agent should work to implement successfully and pass relevant checks given the sope of the change after adding relevant unit tests but not worry about stylechecks. If anything unexpected emerged that could not be resolved, it should let the coordinating agent know so they can raise it to the user. It should only work on the component assigned. Check git diff before concluding.
 - **Clean**: Use a sub-agent to check the implementation of the component and improve it where appropriate before ensuring style issues are resolved and checking that all automated checks pass. If anything unexpected emerged that could not be resolved, it should let the coordinating agent know so they can raise it to the user. This sub-agent should look for similar pre-existing code in the project and ensure new code follows similar conventions. It should only work on the component assigned. Check git diff before starting and before concluding.
 - **Finalize**: If there are no open questions for the user, use a sub-agent to double check all automated checks relevant to the change pass. It should confirm these first. Next, if and only if the component was implemented successfully, this sub-agent should summarize the whole component just completed in no more than 4-5 sentences and replace that component's design plan and implementation notes in this file with that summary, so that this specification does not grow too long. If the component was not completed successfully, it should leave the plan and details in place so any open work remains visible. Finally, it should commit. In that commit, `A Samuel Pottinger <sam.pottinger@berkeley.edu>` should be author but a co-author tag is expected like `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. It should only work on the component assigned. Check git diff before starting and before concluding.

Before starting work, all agents and sub-agents should read:

 - This file (`spec.md`)
 - `DEVELOPING.md`
 - `CONTRIBUTING.md`
 - `README.md`

If instructed to automatically continue to the next component, the coordinating agent may continue to the next component if no unresolved issues raised. Otherwise, it should check in with the user before progressing to the next component.

### References
The Kigali Sim project at `~/kigali-sim` has general and javascript patterns that should be followed. From it, we should see how to set up third party dependencies with minimal to (ideally) no use of webpack / npm outside of running the grunt test runner.

The GLEN project offers a reference implementation of a similar client-side harness at `~/glen`. In particular, see `~/glen/app/agent.js`. That said, we should follow the conventions of the Kigali Sim project even though GLEN provides some information about how to correctly implement this project.

The project you are working on is `~/gai` with this file at `~/gai/spec.md`.

<br>

## Components
The construction process is broken down into a series of components to be implemented and committed before moving to the next one.

### Component 1: Project scaffold
Complete. The repository root now holds the JS-only scaffold adapted from Kigali Sim: `README.md`, `CONTRIBUTING.md`, `DEVELOPING.md`, `LICENSE.md`, a pnpm 10.20.0 `package.json` and lockfile, ESLint (Google style, 8.x legacy config), a `gruntfile.js` (connect + QUnit with sandbox fallback and wider Chrome detection), QUnit downloaded from cdnjs by `support/install_deps.sh` (hash-checked, git-ignored) with `test/test.html` and a single `assert.ok(true)` test in `test/test_scaffold.js`, and a GitHub Actions workflow with lint and web test jobs using the runner's Chrome. `pnpm install`, `pnpm exec grunt` and both eslint commands pass. Follow-ups: Component 2 should drop the `--no-error-on-unmatched-pattern` flag from lint commands, CI and docs once `js/gai.js` exists. `pnpm audit` has since been addressed: it reports 3 dev-only advisories (`extract-zip` has no patched release and `minimatch` 11 breaks grunt, so it is capped below 11).

### Component 2: Model minimum
Complete. `js/gai.js` is the public entry point and only re-exports `ModelBuilder`, `Model` (`js/model.js`), `Prompt` (`js/prompt.js`) and `FetchTransportStrategy` (`js/transport.js`); `Model` is immutable and `sendMessage(message)` eagerly returns a `Prompt` (`getChatId()`, `getUserMessage()`, `getCompleteResponse()`), with `Prompt.cancel()` deferred to Component 3. The transport interface is `send(url, message, method, headers)` where `headers` is an optional fourth argument carrying `Content-Type` and `Authorization: Bearer <key>` (omitted for a blank key, which `build()` accepts). Requests are non-streaming POSTs to `<endpoint>/chat/completions` with body `{model, messages: [{role: "user", content}]}` and the reply is read from `choices[0].message.content`; defaults are OpenRouter and `deepseek/deepseek-v4.1-flash-1017`. Tests in `test/test_model.js` run the spec example verbatim against a mocked transport and test `FetchTransportStrategy` with a stubbed `fetch`. The `--no-error-on-unmatched-pattern` lint flag was removed from the workflow, `DEVELOPING.md` and `CONTRIBUTING.md`.

### Component 3: Model complete
Complete. `ModelBuilder` now has every setter and clearer from the Model section and `Model` is frozen, copies each value off the `ModelBuilder` (which has a getter for every setting) in its constructor, and has getters; `js/validation.js` (`require*` helpers), `js/reasoning.js` (OpenRouter and vLLM strategies chosen by `setReasoningType`, case-insensitive) and `js/request.js` (`buildRequestBody`, `buildRequestHeaders`, `parseResponse` returning an immutable `ParsedResponse` with `getContent()` and `getReasoning()`, `isTransientError`, `GAI_VERSION`, checked against `package.json` by a test) are pure helper modules, and `Model` never sends `tools` or `tool_choice` (`setToolChoice` and `setOnCheckpoint` belong to Agent in Component 6). `sendMessage` returns a `Prompt` (with `cancel()`, `getReasoning()`, `getError()`, `getRetryCount()`, `isCancelled()`) and runs on a microtask: each attempt gets its own `AbortController` and timeout (default 300 s), transient failures (timeout, network, 5xx, 429) retry exactly once, cancel rejects with an `AbortError` and fires only `onThinkingEnd`, and `Model` races the transport against the abort signal so transports ignoring `signal` still cancel; the transport signature is `send(url, message, method, headers, signal)`. Callbacks fire in order start, retry, end, reasoning, response or error, and a throwing callback is logged rather than breaking the request. vLLM reasoning sends both `chat_template_kwargs.enable_thinking` and a top-level `enable_thinking` (for GLEN-style proxies) and is best effort per model template; the `X-Client` header is sent only for `clientHeaderHosts` matches. Tests live in `test/test_model_options.js`, `test/test_request.js` and `test/test_prompt_lifecycle.js` with shared `test/test_helpers.js` (mock transport, injectable timers via private `ModelBuilder._setTimer`), and the Component 2 spec-example test now asserts only `model` and `messages` since defaults are always sent.

### Component 4: Agent minimum
Complete. `Agent` is a thin, stateless, immutable wrapper over a `Model`: `AgentBuilder` (`setModel`, `getModel`, `build()` which throws "Model must be set." without one) and `new Agent(builder)` copies each value off the builder via its getters into its own private fields (later builder changes do not affect built agents). `agent.send(message)` returns a `Turn` immediately and runs exactly one model call on the next microtask (`_run` is thin: private `_executeTurn` returns an immutable `AgentTurnResponse` with `getPrompt()`, `getContent()` and `getError()`, and private `_resolveState` records responses and settles the turn), with no tools, history or callbacks in this component (Component 5 later adds the tool loop). Code lives in `js/agent.js` and `js/turn.js` (`Turn`, internal `TurnState`, `TurnResponse`, `TurnResponseType`), with `requireModel` (first duck-typing an object with `sendMessage`, replaced by `_sendConversation` in Component 5) in `js/validation.js` and re-exports in `js/gai.js`; `Turn` offers `getChatId()` (shared `chatIdCounter`), `getUserMessage()`, `getResponses()` (frozen snapshot) and `getCompleteLog()`, and in this component only `reasoning` (first, if present) then `chat` responses are produced (`toolCall` is defined but unused until Component 5). Agent only called public `model.sendMessage` and `Prompt` getters in this component, so `js/model.js`, `js/request.js` and `js/prompt.js` are untouched; tests are in `test/test_agent.js` and `test/test_turn.js` using `makeMockModel(replies)` from `test/test_helpers.js`. The `### Agent` example still shows the builder-`send` / `addTool` shorthand, which Component 5 must amend to the `build()` / `agent.send` form. Component 5 plan for the Model seam: add package-internal `Model._sendConversation(messages, tools, toolChoice)` (with `sendMessage` delegating to it), give the immutable `ParsedResponse` (from `parseResponse`) a `getToolCalls()` (accepting `content: null`) which `Prompt.getToolCalls()` reads from, and have the agent own conversation history across the tool loop (assistant `tool_calls` message then one `role: "tool"` message per call), extending the mock model accordingly.

### Component 5: Tool minimum
Complete. The Model seam is package-internal `Model._sendConversation(messages, tools, toolChoice)` (which `sendMessage` delegates to; `requireModel` now duck-types `_sendConversation`); `parseResponse` returns a `ParsedResponse` with `getToolCalls()` (immutable `ToolCall` with `getId()`, `getName()`, `getArguments()` in `js/tool.js`, `content: null` allowed alongside tool calls), `Prompt.getToolCalls()` reads from it, and `buildRequestBody(model, messages, tools, toolChoice)` sends `tools` only when non-empty while `tool_choice` is not sent yet (Component 6's `setToolChoice`). `AgentBuilder.addTool` / `getTools` (duck-typed `requireTool`, duplicate names rejected) feed a stateless agent tool loop (`_run` stays thin: it builds one `TurnSettler` per send, which loops rounds with parameterless `executeTurn` / `resolveState` lambdas and owns the round counter and settled flag; shared `tryParseJson` in `js/validation.js` returns an immutable `JsonParseResult` and replaces local `JSON.parse` try/catch blocks; private `_executeTurn(messages)` makes one round and returns an `AgentTurnResponse` which also carries `getToolResults()`, private `_executeToolCalls` runs the calls and extends the history, and `_resolveState` logs the round and resolves or rejects the turn): history lives only inside one `send`, each model call is followed by one `role: "tool"` message per call run sequentially, and each call adds one `toolCall` log entry with payload `{id, name, arguments, result, error}` after it finishes; unknown tools, blank or malformed arguments (replayed as `"{}"`) and tool failures are reported back to the model as `{"success":false,"error":...}` JSON, and a model error rejects the turn with responses kept. A built-in cap `AgentLimits.MAX_ROUNDS` (25 model calls) rejects the turn with an Error and is to be replaced by `setTurnMaxTools` in Component 6. `Tool`, `ToolBuilder` and `ToolResult(text, isError)` live in `js/tool.js` (`Tool.run` never rejects, the default `onError` returns `{success:false,error:message}`, names must match `^[A-Za-z0-9_-]{1,64}$`, params are deep-frozen and default to an empty object schema), and `ToolObjectParamsBuilder` / `ToolProperty` also in `js/tool.js` support scalar types only (`string`, `number`, `integer`, `boolean`). Tests use `test/test_helpers.js` (mock model with `_sendConversation` and `conversations`, `makeToolCallBody`, a test-only `kalker` and `makeKalkerTool()`) in `test/test_tool.js`, `test/test_tool_params.js` and additions to `test_agent.js`, `test_request.js` and `test_model.js`. New builders and constructors for Tool, ToolRequest and McpClient (Components 6-8) should follow the review conventions: constructors take the builder instance or individual typed parameters (not plain settings objects), if / else chains over early returns, local `getX()` lambdas for boolean decisions, and small immutable classes with getters for response and value types.

### Component 6: Agent complete
Complete. `AgentBuilder` now has `setTurnMaxTools` / `clearTurnMaxTools`, `setToolChoice` (frozen `AgentToolChoice`), `setAutoApprove` and the ten `setOnX` callbacks with getters on builder and `Agent` (`build()` throws if `autoApprove` is false without `onToolProposal`); the callbacks live in one immutable `AgentCallbacks` (in `js/agent.js`) and are fired through the shared `fireCallback` in `js/request.js` (a throwing or rejecting callback is logged, never breaks the turn; `Model._fire` delegates to it). `Turn` gained `cancel()`, `isCancelled()`, `isCheckpoint()`, `getError()` and `getRetryCount()` (via `TurnState`, which owns an `AbortController`, the active `Prompt`, pending requests and the tool call count), and `js/tool.js` adds the immutable `ToolRequest` (`getId/getName/getArguments/getStatus/getReason`, `approve()`, `deny(reason)`, first decision wins, no-ops once settled) exported with `AgentToolChoice` from `gai.js`. Cancel rejects `getCompleteLog()` with an `AbortError`, keeps responses so far, aborts the in-flight model call (raced so a model ignoring `Prompt.cancel` still cancels) and denies pending requests, but a running tool is allowed to finish since `Tool` has no abort hook; a denied call stops the turn exactly like cancel (denied entry logged with `error: true`, no tool or `onToolExecuting`, no further callbacks), and with manual approval `onToolProposal` fires for every runnable call of a round before the loop awaits all decisions (a throwing handler denies; no approval timeout). `setTurnMaxTools` counts answered tool calls that let the turn continue (denied calls are not counted) and replaced the old `MAX_ROUNDS` cap, which is gone: extra calls in an over-sized round get a "Tool call limit reached" error entry without running, then one wrap-up round with `tool_choice` "none" and an unlogged user message asking for a summary resolves the turn with `Turn.isCheckpoint()` true, and a model that still asks for tools rejects with a stop error that sets `getError()` and fires `onError`. `tool_choice` is "auto" whenever tools exist (even though it is the API default, matching the spec; vLLM needs `--enable-auto-tool-choice` and a tool-call parser, to go in the docs), "required" only on the first round, "none" always, and omitted with no tools; the only Model seam change is an optional fourth `onRetry` argument to `_sendConversation` (validated, and `toolChoice` without tools throws) which feeds `getRetryCount()` and `onRetry`. Agent callbacks are agent-owned and independent of `ModelBuilder` callbacks (a UI using both sees both), and `onCheckpoint` fires at the end of every completed round (a design choice, not in the original spec). Tests: `test_agent_options.js`, `test_agent_callbacks.js`, `test_agent_approval.js`, `test_agent_cancel.js`, `test_tool_request.js` plus additions to `test_agent.js`, `test_turn.js`, `test_request.js` and `test_helpers.js` (mock model with `retries`, `hold`, `ignoreCancel`, recorded tool choices, and an event recorder). Out of scope: changes to `Tool` (abort signal, timeouts; Component 7), MCP (Component 8), resuming a checkpointed turn (Component 10, which builds on `Turn.isCheckpoint()`), docs and `quickstart.md` (Component 11), streaming, parallel tool execution and history across sends.

### Component 7: Tool complete
The rest of the Tool section of this specification should be built out with the other methods added that were not included in the example code. See `### Tool` in this document.

#### Design plan
**What exists today (not redone here).** Component 5 already built nearly everything the `### Tool` section names: in `js/tool.js`, `ToolBuilder` has `setName`, `setDescription`, `setParams`, `setExecute`, `setOnError`, a getter for each, and `build()` (name, description and execute required); the immutable `Tool` copies them through those getters and has `getName`, `getDescription`, `getParams`, `getExecute`, `getOnError`, `getDefinition()` (OpenAI `{type: "function", function: {name, description, parameters}}`) and a never-rejecting `run(args)` returning `ToolResult`; `ToolObjectParamsBuilder.addProperty(required, name, type, description)` supports `string`, `number`, `integer` and `boolean` only, and `ToolProperty` has getters. The Agent runs tools through `_prepareToolCall` and `_answerCall` (`prepared.getTool().run(prepared.getArguments())`). Both spec examples (Kalker, DuckDB `queryTool`) already work. "The other methods not included in the example code" therefore means only what the spec and the Component 5 and 6 summaries describe or defer and that is still missing. Inventory:

| Item | Source | Decision |
| --- | --- | --- |
| Abort signal passed to `execute` | Component 6 summary: "a running tool is allowed to finish since `Tool` has no abort hook ... Out of scope: changes to `Tool` (abort signal, timeouts; Component 7)"; Model spec's `signal` for cancel and timeout | In scope |
| Tool timeout (`setExecuteTimeout` / `clearExecuteTimeout` and getter) | same Component 6 sentence; mirrors `setResponseTimeout` in `### Model` | In scope |
| Richer params: enums, defaults, arrays, nested objects | Component 5 summary: "support scalar types only"; `addProperty` JSDoc says arrays and nested objects must be a plain object | In scope, as a new `ToolPropertyBuilder` (the 4-argument `addProperty` from the spec example is unchanged) |
| Getters `getName/getDescription/getParams/getExecute/getOnError`, `getDefinition` | `### Tool`, `### Notes` | Already built (Component 5); only the new fields get getters |
| `clear*` methods on `ToolBuilder` | Not in the spec (`### Notes` only says `set` and `on` replace prior values, already tested). The only `clear*` in the spec are for optional numeric settings | In scope only for the new optional settings: `clearExecuteTimeout`, `ToolPropertyBuilder.clearEnumValues/clearDefaultValue`. No `clearParams` etc. (conventional default) |
| Validating model arguments against the schema (required, type, enum) before `execute` | Not in spec. The summaries say malformed JSON is reported back, nothing about schema checks | Out of scope, decision 3 |
| `strict` function calling and `additionalProperties: false` | Not in spec | Out of scope (decision 2) |
| Convenience functions to build MCP-based tools (last sentence of `### Tool`) | `### Tool` plus Component 8 ("`McpClient` ... use of the built `queryTool`") | Out of scope, Component 8 owns it |
| Parallel tool execution, tool result size limits, streaming tool output | Component 6 "Out of scope" | Out of scope, not owned by a component |
| Docs and `quickstart.md` for tools; `getTools` JSDoc site | Component 11 | Out of scope, Component 11 |
| Resume after a checkpoint | Component 10 | Out of scope |

**Provider format findings (checked in docs).** OpenAI Chat Completions function tools are non-strict by default; with `strict: true` every object must set `additionalProperties: false` and list every property in `required` (optional becomes a `["string","null"]` type union), and only a JSON Schema subset is accepted. OpenRouter documents the same nested `{type: "function", function: {name, description, parameters}}` shape, says parameters are JSON Schema with `type`, `description`, `enum`, `default` and arrays with `items`, shows examples without `additionalProperties`, and varies in tool support per model. So `enum`, `default`, `items` and nested objects are safe to emit, `additionalProperties` and `strict` are optional extras, and existing `Tool.getDefinition()` output is already correct. Nested object schemas follow the same shape as the top level (`type: "object"`, `properties`, `required`). vLLM passes `parameters` to the model's chat template and tool parser, so behaviour is per model, nothing format-specific for us.

**1. Abort signal and timeout for `execute` (js/tool.js, js/agent.js, js/validation.js, js/request.js).**
- `execute` is now called as `execute(args, signal)` where `signal` is an `AbortSignal`. Existing one-argument executes keep working (extra argument ignored). It aborts when the turn is cancelled or the tool times out, so a tool can pass it to `fetch` or a transport. Document in `setExecute` JSDoc with an `@example` using `fetch(url, {signal})`.
- `Tool.run(args, signal)` takes an optional second argument (the turn's signal; undefined means none, anything else must be an `AbortSignal` or an exception is thrown through new `requireAbortSignal(value, name)` in `js/validation.js`). `run` still never rejects for tool failures. It creates its own `AbortController` per run, aborts it when the parent signal aborts or the timeout fires, passes that controller's signal to `execute`, and races `execute` against it with the existing `raceAbort` (so tools that ignore the signal still return promptly), removing listeners in `finally`.
- Outcomes: parent abort turns into an `AbortError` from `makeAbortError()` which goes through the tool's `onError` like any failure, giving a `ToolResult` with `getIsError()` true. Timeout turns into `new Error("Tool " + name + " timed out after " + seconds + " seconds.")` with `name` set to "TimeoutError", also through `onError`. Because `run` composes the controller manually, `AbortSignal.any` / `AbortSignal.timeout` are not required (older browsers).
- `ToolBuilder.setExecuteTimeout(timeoutSeconds)` (positive integer via `requirePositiveInteger`, otherwise exception), `clearExecuteTimeout()`, `getExecuteTimeout(): number|null` on builder and `Tool`; default is no timeout. Named `ExecuteTimeout` rather than `Timeout` so it cannot be confused with the global and parallels `setResponseTimeout`.
- Timer hooks: move `DEFAULT_TIMER` and the `TimerHooks` typedef from `js/model.js` to `js/request.js` (shared helpers live there; `model.js` imports them, behaviour unchanged) and add a private `ToolBuilder._setTimer(timer)` copied into the `Tool` through `builder.getTimer()`, exactly as `ModelBuilder` does, so tests drive timeouts with the injectable timer from `test/test_helpers.js`.
- Agent: `_answerCall(turn, prepared, request)` also gets the `TurnState` signal (`state.getSignal()`; `_answerCalls` already has `state`) and calls `run(args, signal)`. Effect on the Component 6 behaviour: cancel now aborts a running tool promptly instead of waiting for it. The cancelled call's entry is still logged (`error: true`, text from `onError` for the `AbortError`) and counted as today, the loop then stops as it does now. No change to approval, `onToolExecuting`, limit handling or `TurnResponse` shapes. A tool timeout is just a failed call reported to the model as the `onError` text; it does not end the turn.

**2. Richer parameters (js/tool.js only).**
Keep `ToolObjectParamsBuilder.addProperty(required, name, type, description)` and `getProperties()/build()` as they are (scalar types, spec example output unchanged byte for byte). Add:
- `ToolPropertyBuilder` (builder with named fields and getters, no settings object): `setName(name)`, `setType(type)` (`string`, `number`, `integer`, `boolean`, `array`, `object`), `setDescription(description)`, `setRequired(required)` (default false), `setEnumValues(values)` / `clearEnumValues()` (non-empty array of strings, numbers or booleans matching the scalar `type` and without duplicates; not allowed for `array` or `object`), `setDefaultValue(value)` / `clearDefaultValue()` (scalar matching `type`, and a member of the enum if one is set; `null` is not a default, so "unset" is `clearDefaultValue`), `setItemsType(type)` (scalar type, for `array`, required for arrays unless `setItemsParams` is used) and `setItemsParams(params)` (an object schema from a nested `ToolObjectParamsBuilder.build()` for arrays of objects, replacing `itemsType`), `setObjectParams(params)` (required for `object`, an object schema from a nested `ToolObjectParamsBuilder.build()`). All getters. `build()` throws a clear error for a missing name, type or description, or when type-specific fields do not fit the type (for example `setItemsType` on a string).
- `ToolProperty` stays an immutable value class and gets a constructor `new ToolProperty(builder)` copying through the builder's getters (replacing the current four-argument constructor, which `addProperty` stops using directly: it builds one via `ToolPropertyBuilder` internally, so there is one code path). New getters `getEnumValues()`, `getDefaultValue()`, `getItemsType()`, `getItemsParams()`, `getObjectParams()` (null where unset; arrays frozen) and `getRequired()` as today.
- `ToolObjectParamsBuilder.addToolProperty(toolProperty)` adds a built `ToolProperty` with the same duplicate-name check as `addProperty`. `build()` emits per property: `type`, `description`, plus `enum`, `default`, `items` (`{type}` or the object schema) or the nested schema (`properties`, `required`) when set; schemas are deep frozen as now.
- Nested objects are expressed through a nested builder's output, so no recursion in the builder classes and the nesting depth is bounded only by the user.
- The same plain-`Object` path through `ToolBuilder.setParams` stays available for anything not covered (`minimum`, `pattern`, `anyOf`, `additionalProperties`).

**3. Error handling summary.** Invalid builder input throws at set or build time (the same `Error` text style as today: "Name must be ...", "... was already added."). Runtime tool failures, timeouts and cancels never reject `Tool.run` and always become a `ToolResult` with `getIsError()` true. `onError` that throws or returns a non-string falls back to the default JSON, as today.

**4. Spec text updates the implementer makes.** Amend `### Tool` (the Kalker example is untouched) with `execute(args, signal)`, `setExecuteTimeout` / `clearExecuteTimeout`, the `ToolPropertyBuilder` example (enum + array + nested object), and reword its last sentence to say MCP tool helpers land in the MCP section. Add `ToolPropertyBuilder` to `js/gai.js` exports (also check `ToolResult` is exported, it is). Components stay in existing files (`js/tool.js`, with the small `DEFAULT_TIMER` move to `js/request.js` and one helper in `js/validation.js`); no new file is needed. Because `js/tool.js` now imports the timer hooks and abort helpers from `js/request.js`, the immutable `ToolCall` class moved from `js/tool.js` to `js/request.js` (where it is created by `parseResponse`) to avoid an import cycle; `js/gai.js` exports it from there.

**5. Tests to add.**
- `test/test_tool.js`: `execute` receives an `AbortSignal` as second argument; signal aborts on parent abort and the result is an error through `onError`; a tool that ignores the signal still returns promptly on abort (raced); timeout via injected timer returns the "timed out after N seconds" error with a `TimeoutError` name and aborts the signal given to `execute`; no timeout by default; `setExecuteTimeout` validation (0, negative, 1.5, "5" throw), `clearExecuteTimeout`, `getExecuteTimeout` on builder and `Tool`; timer and listeners cleaned up after a normal run; `run(args, "notasignal")` throws; one-argument execute functions still work; `getDefinition` unchanged.
- `test/test_tool_params.js`: `ToolPropertyBuilder` building enum, default, array of scalar, array of objects and nested object properties and their exact schema output through `ToolObjectParamsBuilder`; the existing four-argument tests unchanged and passing; validation errors (enum on array, enum value of wrong type, duplicate enum values, default not in enum, default wrong type, array without items, object without params, items on string, missing name/type/description, unknown type); duplicate names across `addProperty` and `addToolProperty`; immutability (frozen property, enum, schemas); `clearEnumValues` / `clearDefaultValue`; a combined schema accepted by `ToolBuilder.setParams` and returned by `getDefinition()` as JSON.
- `test/test_agent.js`: agent passes the turn's signal to `execute` and the tool result still reaches the model; a tool timeout is reported to the model as an error entry and the turn continues to a final answer.
- `test/test_agent_cancel.js`: cancelling while a tool runs aborts its signal, the turn rejects with `AbortError` promptly even if the tool ignores the signal, the aborted call is logged with `error: true`, and no further tools run (replacing the previous "running tool finishes" expectation in that file).
- `test/test_validation.js`: `requireAbortSignal`.
- `test/test_helpers.js`: a slow / held tool helper and a manual timer for tools. Update `test/test_request.js` / `test_model.js` only if the timer move needs it (it should not).

**6. Out of scope, with owners.** MCP tool helpers, `McpClient`, the `queryTool` test: Component 8. Resume of checkpointed turns: Component 10. Docs / `quickstart.md` / JSDoc site: Component 11. Not owned: argument validation against the schema, strict mode, parallel tool execution, tool output size limits, streaming tool output, history across sends.

#### Decisions
Confirmed with the user (and reflected in the plan above):
 1. The tool timeout has no default (`getExecuteTimeout()` is null); callers opt in with `setExecuteTimeout`.
 2. `ToolObjectParamsBuilder.build()` keeps emitting schemas without `additionalProperties: false`, and there is no `strict` flag. The GLEN agent does the same: it never sets `strict` or `additionalProperties: false` on its tools and only uses `additionalProperties` as the value schema of free-form map parameters (`{type: 'string'}` or `true`).
 3. The Agent does not validate arguments against the schema; that stays with `execute` and `onError`.

### Component 8: MCP
The MCP section of this specification should be completed with the example code from the MCP section included in a test with a mocked tranport strategy in `McpClient` and a corresponding setter in `McpClientBuilder`. However, this test example should also include use of the built `queryTool` object.

### Component 9: Single-file bundle
Users must not be required to use node, webpack or babel: the source stays vanilla ES modules that can be imported directly. In addition, the build should produce a minified single-file version of the library (a build artifact, built in the GitHub Actions workflow and by a local command; bundler: esbuild (confirmed), one pinned dev-only dependency with no plugins, rather than webpack or rollup, which need more configuration or plugins for no benefit since the library has no runtime dependencies; the bundler must never become a runtime requirement). Design this component with the usual flow before implementing; the direction below is confirmed with the user, and the design step should raise only real remaining questions. Confirmed:
 - Output: two minified files built from `js/gai.js` in one esbuild run, each with a source map and no runtime dependencies: an ES module (for example `dist/gai.min.js`, for `<script type="module">` and `import`) and a classic script (for example `dist/gai.iife.min.js`, `--format=iife`) exposing a global such as `Gai` (`Gai.ModelBuilder`, `Gai.AgentBuilder`) for plain `<script src>` use, including pages opened from `file://` where browsers block ES modules. No UMD. The global is `Gai`, kept as a single build constant since the project name is temporary.
 - Check when designing: pnpm 10 blocks dependency build scripts by default, and esbuild ships its binary as per-platform packages, so confirm install works (and add to the allowed list only if needed).
 - Verification: a test that loads the built file in the existing headless Chrome / grunt flow and runs a mocked-transport smoke test (the spec examples) against it, so the artifact is known to work; check the file size and that no Node-only code leaked in.
 - Build integration: a pnpm script and a grunt or workflow step, upload as a workflow artifact, pinned and hash-checked tool versions as elsewhere (see `support/` and the existing workflow), no CDN at runtime.
 - Decided: the artifacts are build-only (not committed), and the documentation component publishes them alongside the docs. File names above are the defaults unless the design finds a reason to change them.

### Component 10: Agent resume
Add a way to resume a turn that ended at the turn max tools limit, as the GLEN agent does when its checkpoint is followed by the user's next message (see `_checkpoint` and the suspended turn in `~/glen/app/agent.js`). Builds on `Turn.isCheckpoint()` from Component 6. Design this component with the usual flow before implementing; ask the user about open points. Starting points, not decisions:
 - A turn that ended at a checkpoint keeps the conversation it sent (system, user, assistant and tool messages, and the summary) on its `Turn`, not on the `Agent`, which stays frozen and stateless.
 - `agent.resume(checkpointTurn, message)` starts a new turn whose conversation is that saved one plus the new user message, with its tool count starting at zero. It throws if the turn did not end at a checkpoint.
 - Decide: whether cancel or a denial during the wrap-up round should also leave a turn resumable (GLEN preserves the completed tool work), and whether `onCheckpoint` should keep firing every round or only at the limit (it fires after every round as of Component 6).
 - Still out of scope: history across ordinary sends.

### Component 11: Documentation
The github actions should also include steps to build the JSDoc documentation as HTML and include as a build artifact. Additionally, the contents from this specification should be used to build out an `quickstart.md`. Then, let's use [Comrak](https://comrak.ee) to have this converted to `quickstart.html` saved to a build artifact. Finally, let's have a build step pull both the JSDoc and the `quickstart.html` and post both to github pages. Also publish the minified bundle files built by the single-file bundle component (ES module and classic script) alongside them on github pages, and document how to use them (`<script type="module">`, `<script src>` with the global, and plain ES module imports with no build tooling). The quickstart should also note that vLLM servers need `--enable-auto-tool-choice` and a matching `--tool-call-parser` to accept the `tool_choice: "auto"` the Agent sends.
