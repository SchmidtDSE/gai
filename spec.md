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
 - `setToolChoice(toolChoice)` (default "auto") where the choice string needs to be auto, required, or none. It is sent with the tools to the model; the Model layer itself never sends it.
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
 - `setOnCheckpoint(callback)` where callback takes argument of Turn object.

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

We also provide convenience functions to build MCP-based tools.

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
The rest of the Agent section of this specification should be built out with the other methods added that were not included in the example code. See `### Agent` in this document. This includes `setToolChoice` and `setOnCheckpoint`, which are Agent-level options (moved out of the Model section).

#### Design plan
Scope is everything in `### Agent` not yet built. Keep `_run` thin; the new behavior lives in small private helpers and small immutable value classes. Existing tests that reference `AgentLimits` are rewritten for `setTurnMaxTools`.

**Out of scope.** Component 7: any change to `Tool` or `ToolBuilder` (so no abort signal passed to `execute`, no tool timeouts, no richer params); a running tool cannot be interrupted by cancel. Component 8: all MCP. Component 9: resuming a turn that ended at the tool call limit (this component only records that the turn ended there). Component 10: docs, `quickstart.md`, JSDoc build. Also not built: Glen-style suspend and resume of a turn (deferred to Component 9), streaming, parallel tool execution, history across sends (the agent stays stateless).

##### Builder, validation and getters (`js/agent.js`, `js/validation.js`)
 - `setTurnMaxTools(count)` uses `requirePositiveInteger(count, "Turn max tools")`; `clearTurnMaxTools()` sets null. Default null (no max). `getTurnMaxTools(): number|null`.
 - `setToolChoice(choice)` uses `requireOneOf(choice, "Tool choice", ["auto", "required", "none"])` (exact lowercase). Default "auto". `getToolChoice()`. Add a frozen `AgentToolChoice` (`AUTO`, `REQUIRED`, `NONE`) next to the builder for use in code and tests.
 - `setAutoApprove(flag)` uses `requireBoolean`; default true; `getAutoApprove()`.
 - Ten `setOnX(callback)` using `requireFunction`, each defaulting to a no-op, each with a documented `getOnX()` on both builder and `Agent`. `AgentBuilder` fields are individually named and documented (no settings object). Later `setOnX` replaces the earlier one (per the Notes section).
 - `build()` additionally throws "onToolProposal must be set when autoApprove is false." when `autoApprove` is false and no `onToolProposal` was set (otherwise a turn would wait forever). Checked at build, not in the setters, so setter order does not matter.
 - `new Agent(builder)` copies every value through the builder getters into private fields; `Agent` stays frozen. The ten callbacks are held in one immutable `AgentCallbacks` class (new `js/agent_callbacks.js`) whose constructor takes the builder instance and whose methods `thinkingStart(turn)`, `thinkingEnd(turn)`, `reasoning(turn)`, `toolProposal(turn, request)`, `toolExecuting(turn, request)`, `toolResults(turn)`, `response(turn)`, `error(turn)`, `retry(turn)`, `checkpoint(turn)` each call the callback through a shared `fireCallback`. `Agent.getOnX()` read from the copied callbacks.
 - New `fireCallback(callback, ...args)` in `js/request.js` (the existing shared helper module): try/catch with `console.error("Gai callback threw an exception", error)`, and if the callback returns a thenable it attaches a catch that logs the same way (an async callback that rejects must not become an unhandled rejection). `Model._fire` delegates to it so behavior stays identical.
 - Update `requireModel` docs only; it still duck-types `_sendConversation`.

##### Turn additions (`js/turn.js`)
`Turn` stays frozen and delegates to `TurnState`. New:
 - `cancel()` calls `state.cancel()`; `isCancelled(): bool`.
 - `isCheckpoint(): bool`: true when the turn ended at the turn max tools limit (the final wrap-up round ran and the turn resolved with its summary), false otherwise, including when the model still asked for tools on that round and the turn rejected. `TurnState` holds the flag, set when the wrap-up round resolves. There is no resume yet; this only lets a caller tell that the turn was cut off at the limit rather than finishing on its own (as the GLEN agent's checkpoint result does).
 - `getError(): Error|null` (the model failure that rejected the turn, null otherwise; never set by cancel) and `getRetryCount(): int` (total model retries over all rounds), so the `onError` and `onRetry` callbacks, which only receive the `Turn`, can show something. These are small additions to the spec's Turn list.
 - `TurnState` gains: an `AbortController` created in the constructor (signal races in-flight work), `cancel()` (idempotent, no effect once settled: sets the flag, aborts the controller, calls `cancel()` on the active `Prompt`, and denies every pending `ToolRequest`), `isCancelled()`, `setActivePrompt(prompt)`, `registerPending(requestState)` / `clearPending(...)`, `setError(error)`, `addRetry()`, and `getToolCallCount()` / `addToolCalls(n)` (tool calls answered so far this turn).

##### ToolRequest (`js/tool_request.js`, exported from `gai.js`)
 - Immutable shell over an internal `ToolRequestState` (same pattern as Turn / TurnState). Constructor `(id, name, args, state)`. Getters: `getId()`, `getName()`, `getArguments()` (the parsed arguments object, deep frozen), `getStatus()` ("pending", "approved" or "denied"), `getReason()` (string, "" unless denied with a reason).
 - `approve()` and `deny(reason)` (`reason` optional string, `requireString` if given). The first decision wins; later calls, and any call after the turn settles or is cancelled, are silent no-ops (so a UI double click is safe). Neither throws on a settled request.
 - `ToolRequestState` holds a promise resolving to an immutable `ToolDecision` (`isApproved()`, `getReason()`). In auto-approve mode the request is created already approved, so `approve` and `deny` do nothing; it is still what `onToolExecuting` receives.
 - Denial stops the turn (as the GLEN agent does). A denied call is logged as a `toolCall` entry with `error: true` and `result` `{"success":false,"error":"The user denied this tool call."}` plus ` Reason: <reason>` when one was given. The tool and its `onError` do not run and `onToolExecuting` does not fire. No other call of that round runs, and the turn then settles exactly as if `cancel()` had been called: `getCompleteLog()` rejects with an AbortError, `Turn.isCancelled()` is true, responses so far (including the denied entry) are kept, and no `onToolResults`, `onResponse`, `onError` or `onCheckpoint` fires.
 - Cancel while waiting: `TurnState.cancel()` denies all pending requests with an internal reason, which wakes the waiter; the loop checks `isCancelled()` right after the wait and settles the turn as cancelled without executing anything or calling the model again.

##### Loop design (`_run` stays thin)
Per round: `_planRound(state)` returns an immutable `RoundPlan` (`getToolChoice()`, `isFinal()`); `_callModel(state, turn, messages, plan)` makes one model call and returns an `AgentTurnResponse` (prompt, content, error and the `RoundPlan` it followed; the tool results are only logged and added to the history, not carried on it); `_runToolCalls(state, turn, messages, content, toolCalls)` returns the frozen result entries; `_resolveState` logs, fires the round-end callbacks and settles. Existing helpers are split: `_executeToolCall` becomes `_prepareToolCall(call)` (returns an immutable `PreparedToolCall`: tool or null, parsed arguments, and a built-in error text when the tool is unknown or the arguments are malformed) and `_runPreparedCall`. Counters live in `TurnState`, not in module state.

Round steps and callbacks:
 1. If `state.isCancelled()`, settle as cancelled (covers cancel before the first microtask).
 2. `onThinkingStart(turn)`; `state.setActivePrompt(prompt)`; the model call is raced against the state's abort signal with `raceAbort` (so a model that ignores `Prompt.cancel` still cancels). `_sendConversation(messages, tools, toolChoice, onRetry)` receives a fourth argument, see below.
 3. `onThinkingEnd(turn)` always fires once the call finishes (success, failure or cancel), matching the Model.
 4. Cancel: settle by rejecting with `makeAbortError()`; no `onError`, `onResponse` or `onCheckpoint`. Responses logged so far stay in `getResponses()` (no marker entry); `Turn.isCancelled()` is true.
 5. Failure: `state.setError(error)`, reject, `onError(turn)`. Not retried at the agent level (the Model already retried once). The stop error of the final round (model still asking for tools) is a failure in this sense: it sets `getError()` and fires `onError`, because the turn rejected for a reason other than cancel.
 6. Success: log reasoning (if any) then `onReasoning(turn)`; log `chat` if content is non-empty or there are no calls.
 7. No tool calls: resolve, then `onResponse(turn)`, then `onCheckpoint(turn)`.
 8. With tool calls (see approval below): after all calls are answered and their `toolCall` entries logged, `onToolResults(turn)`, then `onCheckpoint(turn)`, then the next round.

Order tables (AA = auto-approve, `turn` argument implied):

| Scenario | Events in order |
|---|---|
| Single answer | thinkingStart, thinkingEnd, [reasoning], response, checkpoint |
| One round of tools, AA | thinkingStart, thinkingEnd, [reasoning], toolExecuting(A), toolResults, checkpoint, thinkingStart, thinkingEnd, response, checkpoint |
| Two calls, manual | ... thinkingEnd, toolProposal(A), toolProposal(B), (decisions), toolExecuting(A), toolExecuting(B), toolResults, checkpoint ... |
| Transient failure then success | thinkingStart, retry, thinkingEnd, response, checkpoint |
| Model failure | thinkingStart, [retry], thinkingEnd, error |
| Cancel in model call | thinkingStart, thinkingEnd |
| Cancel while awaiting approval | ..., toolProposal(A), (cancel) with no executing, results, response or error |
| Denial | ..., toolProposal(A), (deny) with no executing, results, response, error or checkpoint |

Approval (`_runToolCalls`): calls that cannot run (unknown tool, malformed arguments) never prompt; they are answered with the existing built-in error immediately. For the remaining calls, if `autoApprove` is true each gets a pre-approved `ToolRequest`. If false, a pending `ToolRequest` is created for every runnable call, `onToolProposal(turn, request)` fires for all of them in call order (so the UI can show the whole round), and the loop awaits all decisions together, then, if every call was approved, runs them sequentially in call order (`onToolExecuting(turn, request)` immediately before each run). If any call was denied, nothing runs and the turn stops as described under ToolRequest. A throwing or rejecting `onToolProposal` denies that request with reason "Approval handler failed." (logged) rather than hanging. A turn waits for a decision indefinitely (no approval timeout; use `cancel`). Cancel (or a denial) is checked before each call; a tool already running is allowed to finish (its result is logged) and the remaining calls are not run, since `Tool` has no abort hook yet.

##### Turn max tools
Counts every tool call the model made that was answered and let the turn go on (run, unknown or malformed; a denied call stops the turn, so its count is never read), because that is what bounds a runaway loop. It replaces `AgentLimits.MAX_ROUNDS`, which is deleted along with its export; with no max a turn is bounded only by the model and `cancel`. Behavior at the limit:
 - If a round asks for more calls than remain, the first `remaining` calls are handled normally and each extra call is answered (not run) with `{"success":false,"error":"Tool call limit reached for this turn."}` and logged as an error entry, so history stays valid.
 - When the count reaches the max, the next round is the final one: `RoundPlan` has `toolChoice` "none" (tools are still sent, since some providers reject tool results without tool definitions) and the model is expected to answer in text. As in the GLEN agent's checkpoint, a user message is appended to the conversation sent for that round only (not logged, not in `getResponses()`): "You have reached the tool call limit for this turn after <count> tool calls. Summarize for the user what you have done so far, the key findings, and what remains to be done." The model's text is logged as `chat`, `Turn.isCheckpoint()` becomes true, and the turn resolves normally. (GLEN counts remote rounds and then pauses for resume; here the count is per call and the turn simply ends, since suspend and resume are out of scope.)
 - If the model still returns tool calls on the final round, they are not run: the chat text (if any) is logged and the turn rejects with `Error("Agent stopped after <max> tool calls without a final answer.")`, keeping responses (same shape as the old cap).

##### tool_choice request mapping
Provider behavior (confirmed via OpenAI and OpenRouter docs): "auto" lets the model choose (default when tools are present); "none" means no tool call, text only; "required" means the model must call one or more tools. OpenAI-style APIs reject `tool_choice` when no `tools` are sent. Therefore:
 - Round tool choice: no tools registered, null (`tool_choice` omitted and `tools` omitted, as today). Otherwise "none" stays "none" on every round; "auto" is sent explicitly as "auto" (as the GLEN agent does, and as the Agent section specifies); vLLM servers need `--enable-auto-tool-choice` and a matching `--tool-call-parser` to accept it (document this in the quickstart, and surface the server's 400 text unchanged); "required" applies to the first round only and later rounds use "auto", because "required" on every round would force a tool call each time and the turn could never end except by the max or cancel. The final round after the limit is always "none".
 - `_sendConversation(messages, tools, toolChoice, onRetry)` already forwards `toolChoice` to `buildRequestBody`, which already writes `body.tool_choice` when non-null and `body.tools` when non-empty; so no request.js change is needed beyond a validation guard: `_sendConversation` throws if `toolChoice` is non-null and not one of the three strings, or if it is non-null while `tools` is empty (agent bug guard, not user input). The agent passes the planned choice from `RoundPlan`.
 - The optional fourth parameter `onRetry` (function(Prompt) or null) is the only Model seam change; `_run` calls it right after the Model's own `onRetry`, via `fireCallback`. The Agent uses it to count `Turn.getRetryCount()` and fire `onRetry(turn)` at the real moment of the retry.

##### Model events versus Agent callbacks
Agent callbacks are agent-owned and independent of the callbacks on the `ModelBuilder` (which take a `Prompt` and fire for every call, whoever makes it). A built Model cannot be wired into, so the Agent derives its events itself: thinking start/end per model call (so several times per turn when tools loop), reasoning from `Prompt.getReasoning()`, error from the rejected response, and retry from the `onRetry` seam above. A UI using both layers will see both sets, which is intended and documented in JSDoc.

##### onCheckpoint (spec is silent)
Defined as: the end of each completed round, after `onToolResults` or `onResponse`, when the turn's `getResponses()` snapshot is complete and consistent (every tool call has its result). It is the place to persist progress. It does not fire on error or cancel. This is a design choice made with the user, not a spec fact.

##### Spec text and exports
`gai.js` also exports `ToolRequest` and `AgentToolChoice`. The spec's Agent section is updated by the implementer to mention `Turn.isCancelled()`, `getError()`, `getRetryCount()` and the ToolRequest getters. Code comments, JSDoc and test names must not mention components.

##### Tests
Helpers (`test/test_helpers.js`): extend `makeMockModel` replies with `retries: n` (calls the fourth argument n times before resolving), `hold: true` (a response that stays pending until `release()`, and rejects with an AbortError on `cancel()`), `ignoreCancel: true`, and record `toolChoices` plus the fourth argument. Add `makeEventRecorder()` returning callbacks that push `"name"` or `"name:toolName"` into one shared `events` array, and `makeEventAgent(model, tools, configure)`. New files registered in `test/test.html` and its import map: `test_agent_options.js`, `test_agent_callbacks.js`, `test_agent_approval.js`, `test_agent_cancel.js`, `test_tool_request.js`; existing `test_agent.js` loses the round-cap test.
 - Options and getters: each setter validates (non-integer, zero, negative, string for `setTurnMaxTools`; "AUTO", "", null, numbers for `setToolChoice`; non-boolean for `setAutoApprove`; non-function for all ten callbacks) and each default and getter is correct; clearTurnMaxTools; getters on a built `Agent`; `Agent` is frozen; later builder changes do not affect a built agent (options and callbacks); `build()` throws for manual approval without `onToolProposal`; `fireCallback` swallows throws and async rejections.
 - Callbacks: one test per row of the order table above using the recorder with a mock model, plus argument checks (`Turn` identity, `ToolRequest` fields), a throwing callback does not break the turn, the multi-round case fires thinkingStart and thinkingEnd per round, onError fires once and not on cancel, onRetry fires between start and end and `turn.getRetryCount()` is 1, `turn.getError()` matches.
 - Approval: approve runs the tool; deny (with and without reason) stops the turn like cancel (AbortError, `isCancelled()` true, denied entry with `error: true` and the denial text kept, tool did not run, other calls of the round not run, no further model call, none of onToolResults/onResponse/onError/onCheckpoint); approve/deny asynchronously after a delay; decisions made out of order; double decision keeps the first; mixed approve and deny in one round; unknown and malformed calls do not prompt; a throwing `onToolProposal` denies; auto-approve never calls `onToolProposal` but passes a pre-approved request to `onToolExecuting`; `ToolRequest` getters and status.
 - Cancel: before the first microtask (no model call); during the model call (mock records `cancel()` on the Prompt, `getCompleteLog` rejects with an AbortError, thinkingEnd fires, no error or response events) including a model that ignores cancel; while awaiting approval (no execution, no next call, pending request status denied); during a running tool (finishes, logged, later calls skipped); after settle (no-op); idempotent; responses so far kept; `isCancelled()`.
 - Turn max tools: reaching the max triggers a final round with `toolChoice` "none" and the turn resolves; the wrap-up user message is sent in the final round only and is not in `getResponses()`; `isCheckpoint()` is true after the wrap-up round resolves and false for a normal answer, a cancel, an error and the stop error; the extra calls in an over-sized round get the limit error without running; counts unknown and malformed calls; model that ignores "none" rejects with the stop error and keeps responses; no max means no limit (e.g. 30 rounds then answer); `clearTurnMaxTools`.
 - tool_choice: mock records the choice per round ("required" then "auto" after the first round; "none" stays; "auto" stays; null with no tools); real `Model` plus mock transport body contains `tools` and `tool_choice` for each mode, and omits both with no tools; `_sendConversation` validation (bad string, choice without tools).
 - End to end through a real `Model` and mock transport: a spec-example run with every callback recorded and a tool round trip (request bodies carry the tool messages); a 503 followed by success fires onRetry via the seam; cancel mid-request aborts the transport signal; manual approval with a real `Model`.

#### Decisions
Confirmed with the user (and reflected in the sections above):
 1. At the turn max tools limit: one final "none" round with a summary instruction (as GLEN's checkpoint), then resolve normally; reject only if the model still asks for tools. `AgentLimits.MAX_ROUNDS` is deleted (no hidden cap; GLEN also has none, its cap is configurable and 0 or null disables it).
 2. "required" applies to the first round only.
 3. `onCheckpoint` fires at the end of every completed round.
 4. Cancel rejects `getCompleteLog()` with an AbortError and keeps partial responses.
 5. A denied call stops the turn, consistent with GLEN, and settles like cancel.
 6. `tool_choice: "auto"` is always sent when tools exist, matching GLEN and the spec (it is also the API default, so this is a no-op on OpenAI and OpenRouter). vLLM servers need `--enable-auto-tool-choice` and a matching `--tool-call-parser` to accept it; this goes in the docs. Unlike GLEN, `tool_choice` is never sent without tools.

### Component 7: Tool complete
The rest of the Tool section of this specification should be built out with the other methods added that were not included in the example code. See `### Tool` in this document.

### Component 8: MCP
The MCP section of this specification should be completed with the example code from the MCP section included in a test with a mocked tranport strategy in `McpClient` and a corresponding setter in `McpClientBuilder`. However, this test example should also include use of the built `queryTool` object.

### Component 9: Agent resume
Add a way to resume a turn that ended at the turn max tools limit, as the GLEN agent does when its checkpoint is followed by the user's next message (see `_checkpoint` and the suspended turn in `~/glen/app/agent.js`). Builds on `Turn.isCheckpoint()` from Component 6. Design this component with the usual flow before implementing; ask the user about open points. Starting points, not decisions:
 - A turn that ended at a checkpoint keeps the conversation it sent (system, user, assistant and tool messages, and the summary) on its `Turn`, not on the `Agent`, which stays frozen and stateless.
 - `agent.resume(checkpointTurn, message)` starts a new turn whose conversation is that saved one plus the new user message, with its tool count starting at zero. It throws if the turn did not end at a checkpoint.
 - Decide: whether cancel or a denial during the wrap-up round should also leave a turn resumable (GLEN preserves the completed tool work), and whether `onCheckpoint` should keep firing every round or only at the limit (it fires after every round as of Component 6).
 - Still out of scope: history across ordinary sends.

### Component 10: Documentation
The github actions should also include steps to build the JSDoc documentation as HTML and include as a build artifact. Additionally, the contents from this specification should be used to build out an `quickstart.md`. Then, let's use [Comrak](https://comrak.ee) to have this converted to `quickstart.html` saved to a build artifact. Finally, let's have a build step pull both the JSDoc and the `quickstart.html` and post both to github pages.
