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

Schemas are emitted without `additionalProperties: false` and there is no strict mode, and the agent does not validate arguments against the schema. Convenience functions to build MCP-based tools (`McpClient.buildTool` and `buildTools`) are described in the MCP section.

### MCP
MCP is offered as an add-on to the core-library, keeping the API of `mcp-client.js` from GLEN (`connect`, `callTool` returning text, `listTools`, `disconnect`) but implemented directly on a transport strategy rather than a vendored SDK, so it can be mocked and has no dependencies. It speaks MCP revision `2025-11-25` (Streamable HTTP with the `initialize` handshake and an optional `Mcp-Session-Id`); the newer stateless revision is not supported yet (GitHub issue #8).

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

`McpClientBuilder` has `setEndpoint(url)` (required, `http:` or `https:`), `setHeaders(headers)` (plain object of strings with valid header names and no line breaks or control characters in values, default none; the client sets content type, accept, session and protocol version headers itself), `setTransportStrategy(strategy)` (an object with `sendWithResponse(url, message, method, headers, signal)` resolving to a `TransportResponse` with `getStatus()`, `getHeader(name)` and `getBody()`; the default is `FetchTransportStrategy`, which has both `send` and `sendWithResponse`) and `setRequestTimeout(seconds)` (default 300) with `clearRequestTimeout()`, each with a getter. `McpClient` also has `isConnected()`, `getSessionId()` and `getProtocolVersion()`. `connect()` is idempotent and parallel calls share one handshake; `listTools()` resolves to immutable `McpToolDefinition` objects (`getName()`, `getDescription()`, `getInputSchema()`); `callTool(name, args)` resolves to the text of the result and rejects with `McpError` (`getCode()`, `getData()`) for a JSON-RPC error or a result with `isError: true`. `callTool`, `listTools` and `connect` take an optional `AbortSignal`, a timeout or cancel rejects with `TimeoutError` or `AbortError`, and a server which ends the session (HTTP 404) gets one new handshake and the call repeated once. `disconnect()` ends the session and is safe to call at any time.

Tools can be built from a server without writing them by hand. `client.buildTool(definition)` returns a `Tool` whose name, description and JSON schema come from an `McpToolDefinition` and whose `execute` calls `callTool` (failures reach the model through the default `onError`), and `await client.buildTools(names)` does so for every tool of the server, or only those in the optional `names` array, ready for `agentBuilder.addTool`. A server tool name Gai cannot send (not 1 to 64 letters, digits, underscores or hyphens) makes both throw rather than skip or rename it. The hand-built `queryTool` above remains the way to customize one tool.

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
Complete. `AgentBuilder` now has `setTurnMaxTools` / `clearTurnMaxTools`, `setToolChoice` (frozen `AgentToolChoice`), `setAutoApprove` and the ten `setOnX` callbacks with getters on builder and `Agent` (`build()` throws if `autoApprove` is false without `onToolProposal`); the callbacks live in one immutable `AgentCallbacks` (in `js/agent.js`) and are fired through the shared `fireCallback` in `js/request.js` (a throwing or rejecting callback is logged, never breaks the turn; `Model._fire` delegates to it). `Turn` gained `cancel()`, `isCancelled()`, `isCheckpoint()`, `getError()` and `getRetryCount()` (via `TurnState`, which owns an `AbortController`, the active `Prompt`, pending requests and the tool call count), and `js/tool.js` adds the immutable `ToolRequest` (`getId/getName/getArguments/getStatus/getReason`, `approve()`, `deny(reason)`, first decision wins, no-ops once settled) exported with `AgentToolChoice` from `gai.js`. Cancel rejects `getCompleteLog()` with an `AbortError`, keeps responses so far, aborts the in-flight model call (raced so a model ignoring `Prompt.cancel` still cancels) and denies pending requests, (a running tool was allowed to finish until Component 7 gave `Tool` an abort signal); a denied call stops the turn exactly like cancel (denied entry logged with `error: true`, no tool or `onToolExecuting`, no further callbacks), and with manual approval `onToolProposal` fires for every runnable call of a round before the loop awaits all decisions (a throwing handler denies; no approval timeout). `setTurnMaxTools` counts answered tool calls that let the turn continue (denied calls are not counted) and replaced the old `MAX_ROUNDS` cap, which is gone: extra calls in an over-sized round get a "Tool call limit reached" error entry without running, then one wrap-up round with `tool_choice` "none" and an unlogged user message asking for a summary resolves the turn with `Turn.isCheckpoint()` true, and a model that still asks for tools rejects with a stop error that sets `getError()` and fires `onError`. `tool_choice` is "auto" whenever tools exist (even though it is the API default, matching the spec; vLLM needs `--enable-auto-tool-choice` and a tool-call parser, to go in the docs), "required" only on the first round, "none" always, and omitted with no tools; the only Model seam change is an optional fourth `onRetry` argument to `_sendConversation` (validated, and `toolChoice` without tools throws) which feeds `getRetryCount()` and `onRetry`. Agent callbacks are agent-owned and independent of `ModelBuilder` callbacks (a UI using both sees both), and `onCheckpoint` fires at the end of every completed round (a design choice, not in the original spec). Tests: `test_agent_options.js`, `test_agent_callbacks.js`, `test_agent_approval.js`, `test_agent_cancel.js`, `test_tool_request.js` plus additions to `test_agent.js`, `test_turn.js`, `test_request.js` and `test_helpers.js` (mock model with `retries`, `hold`, `ignoreCancel`, recorded tool choices, and an event recorder). Out of scope: changes to `Tool` (abort signal, timeouts; Component 7), MCP (Component 8), resuming a checkpointed turn (Component 10, which builds on `Turn.isCheckpoint()`), docs and `quickstart.md` (Component 11), streaming, parallel tool execution and history across sends.

### Component 7: Tool complete
Complete. `ToolBuilder` gained `setExecuteTimeout(timeoutSeconds)` / `clearExecuteTimeout()` / `getExecuteTimeout()` (positive integer, no default so the getter is null) and `execute` is now called as `execute(args, signal)`: `Tool.run(args, signal)` (the optional signal is checked by the new `requireAbortSignal` in `js/validation.js`) gives `execute` its own `AbortController` that aborts when the turn's signal aborts or the timeout fires, races `execute` against it with `raceAbort` so a tool ignoring the signal still returns promptly, and turns a cancel (`AbortError`) or timeout (`TimeoutError`, "Tool X timed out after N seconds.") into text through `onError`, so `run` still never rejects for a tool failure and a timeout fails only that call without ending the turn. The Agent passes `TurnState`'s signal into `run`, so cancel now aborts a running tool (superseding the Component 6 "tool finishes" behaviour); the cancelled call is still logged with `error: true`. `ToolCall` stays in `js/tool.js` (exported from `gai.js`), and to avoid an import cycle between `js/tool.js` and `js/request.js` the `DEFAULT_TIMER` / `TimerHooks` timer hooks and the `makeAbortError` / `raceAbort` helpers live in the leaf module `js/validation.js` (`ToolBuilder._setTimer` mirrors `ModelBuilder` for tests). Richer parameters use the new `ToolPropertyBuilder` (`setName`, `setType` including `array` and `object`, `setDescription`, `setRequired`, `setEnumValues` / `clearEnumValues`, `setDefaultValue` / `clearDefaultValue`, `setItemsType`, `setItemsParams`, `setObjectParams`, validated at `build()`) whose immutable `ToolProperty` (now constructed from the builder, with `getEnumValues`, `getDefaultValue`, `getItemsType`, `getItemsParams`, `getObjectParams`) is added with `ToolObjectParamsBuilder.addToolProperty`; the four-argument `addProperty` is a scalar shortcut with unchanged output, and `isScalar` in `js/validation.js` is shared. Confirmed decisions: no default execute timeout, schemas are emitted without `additionalProperties: false` and there is no strict mode (matching GLEN), and the Agent does not validate arguments against the schema (that stays with `execute` and `onError`). Tests: additions to `test_tool.js`, `test_tool_params.js`, `test_agent.js`, `test_agent_cancel.js`, `test_validation.js` and `test_helpers.js` (held tool and manual timer). Out of scope: MCP tool helpers (Component 8), resume (Component 10), docs and `quickstart.md` (Component 11), parallel tool execution, tool output size limits and streaming tool output.

### Component 8: MCP
Complete. `js/mcp.js` has `McpClientBuilder`, `McpClient`, `McpToolDefinition` and `McpError` (exported from `gai.js` with `TransportResponse`), a private mutable `McpSession` holds the connection state, and the pure JSON-RPC helpers (`makeJsonRpcRequest`, `makeJsonRpcNotification`, `parseJsonRpcResponse`, `getResultText`, `PROTOCOL_VERSION`, `SUPPORTED_PROTOCOL_VERSIONS`) live in the same file; the import graph stays acyclic (`validation` imports nothing, `tool` imports `validation`, `mcp` imports `tool`, `transport`, `request` and `validation`). The client speaks MCP revision `2025-11-25` (also accepting a server which answers `2025-06-18` or `2025-03-26`) over Streamable HTTP: `connect()` POSTs `initialize` then `notifications/initialized` (parallel calls share one handshake, a failed one leaves the client disconnected and retryable), reads `Mcp-Session-Id` from the `initialize` response (absent or empty means stateless and is ignored) and sends it and `MCP-Protocol-Version` on every later request, with `Accept: application/json, text/event-stream`; replies are parsed as JSON or as SSE (the last event carrying the request's id, ignoring empty, comment and unrelated events); a `404` on a request carrying a session id clears it, re-initializes and repeats the request once; `listTools` follows `nextCursor` (at most 100 pages); `callTool` resolves to the text items joined by a newline, else `structuredContent` as JSON, else "The tool returned no content.", and a result with `isError: true` or a JSON-RPC error rejects with `McpError` (`getCode()`, `getData()`), so `Tool.onError` reports it to the model; every request has a timeout (default 300 s, `setRequestTimeout` / `clearRequestTimeout`) and an optional `AbortSignal`, rejecting with `TimeoutError` or `AbortError` (raced, so a transport ignoring the signal still stops) and sending a best-effort `notifications/cancelled` (never for `initialize`); `disconnect()` sends a best-effort `DELETE` when a session exists and always resets. Builder headers must have RFC token names and values without line breaks or control characters (`requireHeaders`), and the client's own content type, accept, session and protocol headers replace same-named entries. `client.buildTool(definition)` and `await client.buildTools(names?)` pass the server's JSON schema straight through to a `Tool` whose `execute` calls `callTool`, and throw (rather than skip or rewrite) for a server tool name Gai cannot send (not 1 to 64 letters, digits, underscores or hyphens); the hand-built `queryTool` in the example stays the way to customize one tool. Confirmed decisions: `FetchTransportStrategy.send` is untouched and the new `sendWithResponse(url, message, method, headers, signal)` resolves to an immutable `TransportResponse` (`getStatus()`, case-insensitive `getHeader(name)`, `getBody()`), which `McpClientBuilder.setTransportStrategy` requires (`requireResponseStrategy`); the stateless `2026-07-28` revision (no handshake or session header) is deferred and tracked in GitHub issue #8; browsers can only read the session id when the server lists it in `Access-Control-Expose-Headers`, to go in the docs (a server that does not will answer `400` to later requests, surfaced as is). `js/validation.js` gained `requireResponseStrategy`, `requireHeaders`, `isHttpUrl`, `requireHttpUrl`, `isPlainObject`, `deepFreezeJsonCopy` and `makeTimeoutAbortError`. Tests: `test_mcp.js` (the spec example verbatim with a mocked transport including the built `queryTool`, the same tool inside an Agent, builder, connect, callTool, listTools, session expiry, timeout and cancel, disconnect, buildTool(s)), the JSON-RPC helper tests, and additions to `test_model.js`, `test_validation.js` and `test_helpers.js` (`makeMcpMock`). Out of scope and deliberately not built: resources and prompts, server-initiated requests, the GET stream, resumability, progress, OAuth, the legacy HTTP+SSE transport, stdio, non-text result content, multi-server registries and automatic retry or backoff; docs and the CORS note are for Component 11, and the single-file bundle for Component 9.

### Component 9: Single-file bundle
Users must not be required to use node, webpack or babel: the source stays vanilla ES modules that can be imported directly. In addition, the build should produce a minified single-file version of the library (a build artifact, built in the GitHub Actions workflow and by a local command; bundler: esbuild (confirmed), one pinned dev-only dependency with no plugins, rather than webpack or rollup, which need more configuration or plugins for no benefit since the library has no runtime dependencies; the bundler must never become a runtime requirement). Design this component with the usual flow before implementing; the direction below is confirmed with the user, and the design step should raise only real remaining questions. Confirmed:
 - Output: two minified files built from `js/gai.js` in one esbuild run, each with a source map and no runtime dependencies: an ES module (for example `dist/gai.min.js`, for `<script type="module">` and `import`) and a classic script (for example `dist/gai.iife.min.js`, `--format=iife`) exposing a global such as `Gai` (`Gai.ModelBuilder`, `Gai.AgentBuilder`) for plain `<script src>` use, including pages opened from `file://` where browsers block ES modules. No UMD. The global is `Gai`, kept as a single build constant since the project name is temporary.
 - Check when designing: pnpm 10 blocks dependency build scripts by default, and esbuild ships its binary as per-platform packages, so confirm install works (and add to the allowed list only if needed).
 - Verification: a test that loads the built file in the existing headless Chrome / grunt flow and runs a mocked-transport smoke test (the spec examples) against it, so the artifact is known to work; check the file size and that no Node-only code leaked in.
 - Build integration: a pnpm script and a grunt or workflow step, upload as a workflow artifact, pinned and hash-checked tool versions as elsewhere (see `support/` and the existing workflow), no CDN at runtime.
 - Decided: the artifacts are build-only (not committed), and the documentation component publishes them alongside the docs. File names above are the defaults unless the design finds a reason to change them.

#### Plan (design step)
Facts confirmed (by web and by trying them in a scratch project with the real `js/gai.js`):

 - **Version**: esbuild `0.28.2` is the current stable (published 2026-08-08, Node >=18). Pin it exactly (`"esbuild": "0.28.2"`, no caret) in `devDependencies`, since esbuild is pre-1.0 and minor bumps can change output. The lockfile records the sha512 integrity of `esbuild` and of the per-platform package (`@esbuild/linux-x64` and so on, installed as optional dependencies), and CI's `pnpm install` already verifies it against the lockfile, which is the npm equivalent of the SHA check on QUnit in `support/install_deps.sh`; so no new hash file or download script is needed.
 - **pnpm 10 install**: `pnpm add -D esbuild` succeeds and prints "Ignored build scripts: esbuild" (exit code 0). esbuild's `postinstall` (`node install.js`) is only an optimization that swaps in the native binary in place of the JS shim, and `esbuild --version` and builds work without it, so the postinstall does not need to run. Do not add `onlyBuiltDependencies`. Add `ignoredBuiltDependencies: [esbuild]` to `pnpm-workspace.yaml` to record the decision and silence the warning (the implement step confirms pnpm 10.20.0 accepts the key and the warning disappears; if not, leave the warning).
 - **Output**: one run per format with the same flags gives deterministic output (two builds hashed identically). Measured size: ESM 51 KB (14 KB gzip), IIFE 53 KB, maps about 310 KB each. No `process`, `require(` or Node imports appear (the only environment access is `globalThis.crypto`).
 - Flags: `--bundle --minify --sourcemap --target=es2022 --legal-comments=eof` plus `--format=esm --outfile=dist/gai.min.js` and `--format=iife --global-name=Gai --outfile=dist/gai.iife.min.js`. The default `--platform=browser` makes esbuild error on any Node builtin import, which is itself a leak guard. `es2022` matches `ecmaVersion: latest` source and what current Chrome, Firefox and Safari run (private fields and top-level `await` are not used by a bundle anyway); the implement step may lower it only if the source does not need it. The `@license` header from `gai.js` is kept via `legal-comments=eof`.

Design:

 - **Build script**: `support/build_bundle.js` (CommonJS like `gruntfile.js`, outside the `js` / `test` lint globs) uses the esbuild JS API (`esbuild.buildSync` or `build` twice, with `metafile: true`) and holds the constants `GLOBAL_NAME = "Gai"`, entry `js/gai.js`, and the two output names. It does the checks below and exits non-zero on failure. `package.json` gets `"scripts": {"build": "node support/build_bundle.js"}` (the single local command, `pnpm run build`). A Grunt task is not used for building (grunt stays the test runner only), but a `grunt test-bundle` task is added for the test.
 - **Build-time checks** (in the script, from the metafile and the output text): every input is under `js/` (nothing from `node_modules`); the output has no `require(`, `process.`, `node:`, `Buffer` or `__dirname`; the size of each file is at most a budget constant (100 KB, about twice today's) so growth is noticed; both outputs exist with maps and the reported sizes (raw and gzip) are printed.
 - **Smoke test**: `test/test_bundle.html` (a second QUnit page that is not part of `test/test.html`, so `pnpm exec grunt` still works without a build) loads `qunit.min.js`, loads `../dist/gai.iife.min.js` with a classic `<script src>`, and a module script that does `import * as esm from "../dist/gai.min.js"`. Tests in `test/test_bundle.js` run against both `window.Gai` and the ESM namespace: the exported names equal those of `js/gai.js` (imported in the same test via the importmap, which catches tree-shaking surprises), and the spec examples (Model `sendMessage` and Agent with a tool, and `McpClient` listing and calling a tool) run with the mocked transport from `test_helpers.js`, with `crypto` and timers left real. The same page is also opened with the sandbox fallback pattern. In `gruntfile.js` add `qunit:bundleWithSandbox` / `bundleWithoutSandbox` targets (urls `http://localhost:8000/test/test_bundle.html`) reusing the fallback task, and register `grunt test-bundle` (connect, then fallback). The default `test` task is unchanged. If `dist/` is missing, `test_bundle.html` fails with a clear "run pnpm run build" message.
 - **Integration**: `.gitignore` gets `dist/` (alongside `build/`) and `.eslintignore` gets `dist/` (it already ignores `*.min.js`). `package.json` `files` is not needed (the package is private). In `.github/workflows/build.yaml` add a `bundle` job (same pnpm setup and pinned checkout as the others): `pnpm install`, `bash ./support/install_deps.sh`, `pnpm run build`, `pnpm exec grunt test-bundle`, then `actions/upload-artifact` (pinned by commit SHA like checkout; the latest release is v7.0.2, resolve and verify the SHA when implementing) uploading `dist/` as artifact `gai-bundle`, `if-no-files-found: error`. Existing jobs are unchanged. `DEVELOPING.md` (project structure, a "Building the bundle" section, test command) and `CONTRIBUTING.md` (run the bundle build and test when changing `js/`) are updated; the `README.md` gets a short "Use without a build tool" note that is limited to the files and the global name, with full usage docs left to Component 11.
 - **Version stamp**: `GAI_VERSION` already exists in `js/request.js` and is checked against `package.json` by a test, so the bundle needs no extra banner; the smoke test asserts the bundle is reachable through `Gai` only.

Out of scope: publishing the bundle and documenting its use on github pages and the quickstart (Component 11); committing `dist/`; UMD, a CDN copy, type declarations; any change to the source modules or to how tests load `js/`; npm publishing.

Open questions for the user:
 1. None are blocking. Only recommendation to confirm: keep the `es2022` target (the source already requires modern browsers, and a lower target only grows the file). Say if you need to support older browsers.

Implemented: complete. `pnpm run build` runs `support/build_bundle.js`, which uses the esbuild JS API (esbuild pinned exactly at `0.28.2`; `ignoredBuiltDependencies: [esbuild]` in `pnpm-workspace.yaml` was accepted by pnpm 10.20.0 and silences the warning) to write `dist/gai.min.js` (ES module) and `dist/gai.iife.min.js` (classic script, global `Gai`) with source maps, `--target=es2022` and legal comments at the end. The script fails on any input outside `js/`, on `require(`, `process.`, `node:`, `Buffer` or `__dirname` in the output, on a missing file, or on a file over 100 KB; it prints the sizes (about 52 KB each, 14 KB gzip). `dist/` is git-ignored and eslint-ignored. `test/test_bundle.html` and `test/test_bundle.js` load both builds and check, for each, that the exports equal those of `js/gai.js` and that a Model send, an Agent running a tool and an `McpClient` list and call all work against the mocked transports from `test_helpers.js` (the helpers still come from the source modules); a missing build fails with "Run `pnpm run build` first.". `grunt test-bundle` runs it with the same sandbox fallback (`qunit-with-fallback` takes an optional target prefix) and the default `grunt` is unchanged. The CI `bundle` job (build.yaml) installs, builds, tests and uploads `dist/` as `gai-bundle` with `actions/upload-artifact` pinned to the commit of v7.0.2 (`cf430e030ddbb5b0abf93d22962f4752f3646cd9`, verified with `gh api`). DEVELOPING.md, CONTRIBUTING.md and README.md were updated briefly.

### Component 10: Agent resume
Add a way to resume a turn that ended at the turn max tools limit, as the GLEN agent does when its checkpoint is followed by the user's next message (see `_checkpoint` and the suspended turn in `~/glen/app/agent.js`). Builds on `Turn.isCheckpoint()` from Component 6. Design this component with the usual flow before implementing; ask the user about open points. Starting points, not decisions:
 - A turn that ended at a checkpoint keeps the conversation it sent (system, user, assistant and tool messages, and the summary) on its `Turn`, not on the `Agent`, which stays frozen and stateless.
 - `agent.resume(checkpointTurn, message)` starts a new turn whose conversation is that saved one plus the new user message, with its tool count starting at zero. It throws if the turn did not end at a checkpoint.
 - Decide: whether cancel or a denial during the wrap-up round should also leave a turn resumable (GLEN preserves the completed tool work), and whether `onCheckpoint` should keep firing every round or only at the limit (it fires after every round as of Component 6).
 - Still out of scope: history across ordinary sends.

### Component 11: Documentation
The github actions should also include steps to build the JSDoc documentation as HTML and include as a build artifact. Additionally, the contents from this specification should be used to build out an `quickstart.md`. Then, let's use [Comrak](https://comrak.ee) to have this converted to `quickstart.html` saved to a build artifact. Finally, let's have a build step pull both the JSDoc and the `quickstart.html` and post both to github pages. Also publish the minified bundle files built by the single-file bundle component (ES module and classic script) alongside them on github pages, and document how to use them (`<script type="module">`, `<script src>` with the global, and plain ES module imports with no build tooling). The quickstart should also note that vLLM servers need `--enable-auto-tool-choice` and a matching `--tool-call-parser` to accept the `tool_choice: "auto"` the Agent sends.
