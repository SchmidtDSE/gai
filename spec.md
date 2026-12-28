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
modelBuilder.setModelName("thinkingmachines/inkling-2-small");

const model = modelBuilder.build();

const responsePromise = model.sendMessage("What is 5 + 5?");
```

If not specified, OpenRouter is used with Inkling-2-Small. Additionally, the following are options:

- `setTemperature(temperature)` (default unset; was 0 before Component 18)
- `setTopP(p)` (default unset; was 1 before Component 18)
- `setSeed(seed)` (default no seed) which can be removed with `clearSeed()`
- `setMaxTokens(maxTokens)` (default 16000) but is a positive integer or exception thrown. The maximum can be removed with `clearMaxTokens()`
- `setReasoningLevel(level)` (default unset; no reasoning field is sent) where level is one of `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`; `omitReasoning()` restores the default. (Before Component 18 this was `setReasoning(boolean)` defaulting to true plus `setReasoningEffort(level)`.)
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

The `Prompt` object has `cancel()`, `getChatId(): int`, `getUserMessage(): str`, `getCompleteResponse(): Promise<str>`, `getReasoning(): Optional<str>` (Component 19), `getError(): Optional<Error>` (Component 19), `getRetryCount(): int`, `isCancelled(): bool`, and `getToolCalls(): [ToolCall]` (empty unless the model requested tools, which only happens through an Agent). A `ToolCall` has `getId(): str`, `getName(): str` and `getArguments(): str` (raw JSON text from the model).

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
 - `setOnCheckpoint(callback)` where callback takes argument of Turn object. Fires once, after `onResponse`, when a turn resolves at the turn max tools limit (`isCheckpoint()` is true); not for a normal answer, error or cancel.

The resulting `Agent` model has getters for these values made immutable in addition to `Turn send(string message)`.

The `Turn` object has `cancel()`, `isCancelled(): bool`, `isCheckpoint(): bool` (true when the turn ended at the turn max tools limit), `isResumable(): bool`, `getConversation(): Optional<[object]>` (Component 19), `getChatId(): int`, `getUserMessage(): str`, `getResponses(): [TurnResponse]`, `getError(): Optional<Error>` (Component 19), `getRetryCount(): int` and `getCompleteLog(): Promise<[TurnResponse]>`. Cancel (and a denied tool call) rejects the complete log with an `AbortError` and keeps the responses so far.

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
MCP is offered as an add-on to the core-library, keeping the API of `mcp-client.js` from GLEN (`connect`, `callTool` returning text, `listTools`, `disconnect`) but implemented directly on a transport strategy rather than a vendored SDK, so it can be mocked and has no dependencies. It speaks MCP revision `2025-11-25` (Streamable HTTP with the `initialize` handshake and an optional `Mcp-Session-Id`); the newer stateless revision `2026-07-28` (no handshake or session, every request self-describing) is available with `builder.setProtocolVersion("2026-07-28")`.

```javascript
import {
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

`McpClientBuilder` has `setEndpoint(url)` (required, `http:` or `https:`), `setProtocolVersion(version)` (`"2025-11-25"`, the default, or `"2026-07-28"`; see `getProtocolVersion()`), `setHeaders(headers)` (plain object of strings with valid header names and no line breaks or control characters in values, default none; the client sets content type and accept itself, and for `2025-11-25` also session and protocol version headers, and for `2026-07-28` also `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` and every `Mcp-Param-*` header; they replace same-named entries given here), `setTransportStrategy(strategy)` (an object with `sendWithResponse(url, message, method, headers, signal)` resolving to a `TransportResponse` with `getStatus()`, `getHeader(name)` and `getBody()`; the default is `FetchTransportStrategy`, which has both `send` and `sendWithResponse`) and `setRequestTimeout(seconds)` (default 300) with `clearRequestTimeout()`, each with a getter. The built client (the duck-typed `McpClient` interface, no longer a runtime export) also has `getIsConnected()`, `getSessionId()` and `getProtocolVersion()`. `connect()` is idempotent and parallel calls share one handshake; `listTools()` resolves to immutable `McpToolDefinition` objects (`getName()`, `getDescription()`, `getInputSchema()`); `callTool(name, args)` resolves to the text of the result and rejects with `McpError` (`getCode()`, `getData()`) for a JSON-RPC error or a result with `isError: true`. `callTool`, `listTools` and `connect` take an optional `AbortSignal`, a timeout or cancel rejects with `TimeoutError` or `AbortError`, and a server which ends the session (HTTP 404) gets one new handshake and the call repeated once. `disconnect()` ends the session and is safe to call at any time.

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
Complete. `AgentBuilder` now has `setTurnMaxTools` / `clearTurnMaxTools`, `setToolChoice` (frozen `AgentToolChoice`), `setAutoApprove` and the ten `setOnX` callbacks with getters on builder and `Agent` (`build()` throws if `autoApprove` is false without `onToolProposal`); the callbacks live in one immutable `AgentCallbacks` (in `js/agent.js`) and are fired through the shared `fireCallback` in `js/request.js` (a throwing or rejecting callback is logged, never breaks the turn; `Model._fire` delegates to it). `Turn` gained `cancel()`, `isCancelled()`, `isCheckpoint()`, `getError()` and `getRetryCount()` (via `TurnState`, which owns an `AbortController`, the active `Prompt`, pending requests and the tool call count), and `js/tool.js` adds the immutable `ToolRequest` (`getId/getName/getArguments/getStatus/getReason`, `approve()`, `deny(reason)`, first decision wins, no-ops once settled) exported with `AgentToolChoice` from `gai.js`. Cancel rejects `getCompleteLog()` with an `AbortError`, keeps responses so far, aborts the in-flight model call (raced so a model ignoring `Prompt.cancel` still cancels) and denies pending requests, (a running tool was allowed to finish until Component 7 gave `Tool` an abort signal); a denied call stops the turn exactly like cancel (denied entry logged with `error: true`, no tool or `onToolExecuting`, no further callbacks), and with manual approval `onToolProposal` fires for every runnable call of a round before the loop awaits all decisions (a throwing handler denies; no approval timeout). `setTurnMaxTools` counts answered tool calls that let the turn continue (denied calls are not counted) and replaced the old `MAX_ROUNDS` cap, which is gone: extra calls in an over-sized round get a "Tool call limit reached" error entry without running, then one wrap-up round with `tool_choice` "none" and an unlogged user message asking for a summary resolves the turn with `Turn.isCheckpoint()` true, and a model that still asks for tools rejects with a stop error that sets `getError()` and fires `onError`. `tool_choice` is "auto" whenever tools exist (even though it is the API default, matching the spec; vLLM needs `--enable-auto-tool-choice` and a tool-call parser, to go in the docs), "required" only on the first round, "none" always, and omitted with no tools; the only Model seam change is an optional fourth `onRetry` argument to `_sendConversation` (validated, and `toolChoice` without tools throws) which feeds `getRetryCount()` and `onRetry`. Agent callbacks are agent-owned and independent of `ModelBuilder` callbacks (a UI using both sees both), and `onCheckpoint` first fired at the end of every completed round (narrowed to the limit in Component 10). Tests: `test_agent_options.js`, `test_agent_callbacks.js`, `test_agent_approval.js`, `test_agent_cancel.js`, `test_tool_request.js` plus additions to `test_agent.js`, `test_turn.js`, `test_request.js` and `test_helpers.js` (mock model with `retries`, `hold`, `ignoreCancel`, recorded tool choices, and an event recorder). Out of scope: changes to `Tool` (abort signal, timeouts; Component 7), MCP (Component 8), resuming a checkpointed turn (Component 10, which builds on `Turn.isCheckpoint()`), docs and `quickstart.md` (Component 11), streaming, parallel tool execution and history across sends.

### Component 7: Tool complete
Complete. `ToolBuilder` gained `setExecuteTimeout(timeoutSeconds)` / `clearExecuteTimeout()` / `getExecuteTimeout()` (positive integer, no default so the getter is null) and `execute` is now called as `execute(args, signal)`: `Tool.run(args, signal)` (the optional signal is checked by the new `requireAbortSignal` in `js/validation.js`) gives `execute` its own `AbortController` that aborts when the turn's signal aborts or the timeout fires, races `execute` against it with `raceAbort` so a tool ignoring the signal still returns promptly, and turns a cancel (`AbortError`) or timeout (`TimeoutError`, "Tool X timed out after N seconds.") into text through `onError`, so `run` still never rejects for a tool failure and a timeout fails only that call without ending the turn. The Agent passes `TurnState`'s signal into `run`, so cancel now aborts a running tool (superseding the Component 6 "tool finishes" behaviour); the cancelled call is still logged with `error: true`. `ToolCall` stays in `js/tool.js` (exported from `gai.js`), and to avoid an import cycle between `js/tool.js` and `js/request.js` the `DEFAULT_TIMER` / `TimerHooks` timer hooks and the `makeAbortError` / `raceAbort` helpers live in the leaf module `js/validation.js` (`ToolBuilder._setTimer` mirrors `ModelBuilder` for tests). Richer parameters use the new `ToolPropertyBuilder` (`setName`, `setType` including `array` and `object`, `setDescription`, `setRequired`, `setEnumValues` / `clearEnumValues`, `setDefaultValue` / `clearDefaultValue`, `setItemsType`, `setItemsParams`, `setObjectParams`, validated at `build()`) whose immutable `ToolProperty` (now constructed from the builder, with `getEnumValues`, `getDefaultValue`, `getItemsType`, `getItemsParams`, `getObjectParams`) is added with `ToolObjectParamsBuilder.addToolProperty`; the four-argument `addProperty` is a scalar shortcut with unchanged output, and `isScalar` in `js/validation.js` is shared. Confirmed decisions: no default execute timeout, schemas are emitted without `additionalProperties: false` and there is no strict mode (matching GLEN), and the Agent does not validate arguments against the schema (that stays with `execute` and `onError`). Tests: additions to `test_tool.js`, `test_tool_params.js`, `test_agent.js`, `test_agent_cancel.js`, `test_validation.js` and `test_helpers.js` (held tool and manual timer). Out of scope: MCP tool helpers (Component 8), resume (Component 10), docs and `quickstart.md` (Component 11), parallel tool execution, tool output size limits and streaming tool output.

### Component 8: MCP
Complete. `js/mcp.js` has `McpClientBuilder`, `McpToolDefinition` and `McpError` (exported from `gai.js` with `TransportResponse`; the client itself is the duck-typed `McpClient` interface of Component 8a), a private mutable `McpSession` in `js/mcp_session.js` holds the connection state, and the pure JSON-RPC helpers live in `js/mcp_shared.js` (see Component 8a for the split). The client speaks MCP revision `2025-11-25` (also accepting a server which answers `2025-06-18` or `2025-03-26`) over Streamable HTTP: `connect()` POSTs `initialize` then `notifications/initialized` (parallel calls share one handshake, a failed one leaves the client disconnected and retryable), reads `Mcp-Session-Id` from the `initialize` response (absent or empty means stateless and is ignored) and sends it and `MCP-Protocol-Version` on every later request, with `Accept: application/json, text/event-stream`; replies are parsed as JSON or as SSE (the last event carrying the request's id, ignoring empty, comment and unrelated events); a `404` on a request carrying a session id clears it, re-initializes and repeats the request once; `listTools` follows `nextCursor` (at most 100 pages); `callTool` resolves to the text items joined by a newline, else `structuredContent` as JSON, else "The tool returned no content.", and a result with `isError: true` or a JSON-RPC error rejects with `McpError` (`getCode()`, `getData()`), so `Tool.onError` reports it to the model; every request has a timeout (default 300 s, `setRequestTimeout` / `clearRequestTimeout`) and an optional `AbortSignal`, rejecting with `TimeoutError` or `AbortError` (raced, so a transport ignoring the signal still stops) and sending a best-effort `notifications/cancelled` (never for `initialize`); `disconnect()` sends a best-effort `DELETE` when a session exists and always resets. Builder headers must have RFC token names and values without line breaks or control characters (`requireHeaders`), and the client's own content type, accept, session and protocol headers replace same-named entries. `client.buildTool(definition)` and `await client.buildTools(names?)` pass the server's JSON schema straight through to a `Tool` whose `execute` calls `callTool`, and throw (rather than skip or rewrite) for a server tool name Gai cannot send (not 1 to 64 letters, digits, underscores or hyphens); the hand-built `queryTool` in the example stays the way to customize one tool. Confirmed decisions: `FetchTransportStrategy.send` is untouched and the new `sendWithResponse(url, message, method, headers, signal)` resolves to an immutable `TransportResponse` (`getStatus()`, case-insensitive `getHeader(name)`, `getBody()`), which `McpClientBuilder.setTransportStrategy` requires (`requireResponseStrategy`); the stateless `2026-07-28` revision (no handshake or session header) was added afterwards as Component 8b; browsers can only read the session id when the server lists it in `Access-Control-Expose-Headers`, to go in the docs (a server that does not will answer `400` to later requests, surfaced as is). `js/validation.js` gained `requireResponseStrategy`, `requireHeaders`, `isHttpUrl`, `requireHttpUrl`, `isPlainObject`, `deepFreezeJsonCopy` and `makeTimeoutAbortError`. Tests: `test_mcp.js` (the spec example verbatim with a mocked transport including the built `queryTool`, the same tool inside an Agent, builder, connect, callTool, listTools, session expiry, timeout and cancel, disconnect, buildTool(s)), the JSON-RPC helper tests, and additions to `test_model.js`, `test_validation.js` and `test_helpers.js` (`makeMcpMock`). Out of scope and deliberately not built: resources and prompts, server-initiated requests, the GET stream, resumability, progress, OAuth, the legacy HTTP+SSE transport, stdio, non-text result content, multi-server registries and automatic retry or backoff; docs and the CORS note are for Component 11, and the single-file bundle for Component 9.

### Component 8a: MCP client interface
Complete. `McpClient` is now a duck-typed interface (a JSDoc `@typedef` in `js/mcp.js`, no runtime class or validator) with `connect`, `disconnect`, `listTools`, `callTool`, `buildTool`, `buildTools`, `getIsConnected`, `getProtocolVersion` and `getEndpoint`; the old class became the private stateful `McpSessionClient`, and the code is split into `js/mcp_shared.js` (errors, the JSON-RPC and SSE readers `JsonRpcResponseParser` and `ServerSentEventDataReader`, the private `McpHttpExchange`, the `ToolEnumerator` which follows the pages of `tools/list`, and the shared tool-building functions; `js/mcp_headers.js` has the `SchemaWalker` which reads `x-mcp-header` annotations; methods which answer a question are named `getIsX`, like `getIsConnected`), `js/mcp_session.js` (the `2025-11-25` handshake and session client) and `js/mcp.js` (typedef, `McpClientBuilder` and a frozen dispatch table). `McpClientBuilder.setProtocolVersion` / `getProtocolVersion` default to `"2025-11-25"`, and setting `"2026-07-28"` originally threw a "not supported yet" error until the stateless implementor existed, which Component 8b has since added (any other unknown value throws the generic one-of error); `CLIENT_PROTOCOL_VERSIONS` lists the buildable revisions. Removing the `McpClient` runtime export from `gai.js` is a deliberate breaking change (use the object returned by `build()`), and behavior of the stateful client is unchanged. The stateless `2026-07-28` implementor is Component 8b.

### Component 8b: Stateless MCP client
Complete. `McpClientBuilder.setProtocolVersion("2026-07-28")` now selects the new stateless client in `js/mcp_stateless.js`, with the header helpers in `js/mcp_headers.js`: every request carries a per-request `_meta` and the `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` headers (values that are not plain ASCII use base64 sentinel encoding) and mirrors `x-mcp-header` tool parameters into `Mcp-Param-*` headers (tools with invalid annotations are dropped from `listTools`). There is no handshake, session, notification, `DELETE` or `GET` stream, and cancelling aborts the fetch; `resultType` is handled, and an `input_required` result is retried in a loop (cap 10, `requestState` echoed, `clientCapabilities: {}`) while a result that carries `inputRequests` rejects with `McpError` since there is no input handler API, and `FetchTransportStrategy` transport errors gained an additive `error.body` used to map `-32022` / `-32020` responses. The legacy client is unchanged. Known gaps worth tracking: an empty-string `nextCursor` still ends listing (shared with the legacy client), "auto" probing with fallback to the legacy revision, an input handler API, and CORS and docs for Component 11 (browsers need `mcp-protocol-version`, `mcp-method`, `mcp-name`, any `mcp-param-*`, `content-type`, plus `authorization` if used, in `Access-Control-Allow-Headers`).

### Component 9: Single-file bundle
Complete. `pnpm run build` runs `support/build_bundle.js`, which uses esbuild (pinned exactly at `0.28.2`, dev-only, `ignoredBuiltDependencies: [esbuild]`) to write two minified outputs with source maps, `dist/gai.min.js` (ES module) and `dist/gai.iife.min.js` (classic script, global `Gai`), at target `es2022`; the source stays vanilla ES modules and the bundle is never a runtime requirement. The build fails on inputs outside `js/`, Node-only code (`require(`, `process.`, `node:`, `Buffer`, `__dirname`), missing files or any output over the 100 KB budget (about 52 KB each today). `grunt test-bundle` runs `test/test_bundle.html` and `test/test_bundle.js` (mocked-transport smoke tests of both outputs) with the sandbox fallback, while the default `grunt` is unchanged and needs no build. The CI `bundle` job in `build.yaml` builds, tests and uploads `dist/` as artifact `gai-bundle`; `dist/` is build-only (git-ignored, not committed) and publishing and documenting the bundle is left to Component 11.

### Component 10: Agent resume
Complete. `Agent.resume(checkpointTurn, message)` starts a new `Turn` (new chat id, tool count zero, "required" tool choice on its first round only, the agent's own tools, callbacks, limit and approval) from the saved conversation plus the new user message, and throws synchronously if the first argument is not a `Turn`, the message is empty, or the turn is not resumable; the same turn may be resumed any number of times (independent branches) and a resumed turn can checkpoint and be resumed again. The conversation is saved on the `Turn` (a deep frozen copy; the `Agent` stays frozen and stateless): `Turn.getConversation()` returns a new deep copy each call or `null`, and `Turn.isResumable()` is true when the turn resolved at the limit (messages plus an assistant message with the summary, never the unlogged wrap-up request) or when a cancel took effect once the limit was reached with every tool call answered (no summary, still rejecting with `AbortError`, `isCheckpoint()` false), but not for errors or for a cancel or denial before the limit or with unanswered calls. `onCheckpoint` was narrowed to fire only when the turn resolves at the limit, after `onResponse`, instead of after every round. Out of scope: history across ordinary sends, serializing a turn to storage (no `Turn.fromJSON`), and docs and `quickstart.md` (Component 11, which should cover resume, `getConversation` and `isResumable`); tests are in `test/test_agent_resume.js` plus additions to `test_turn.js` and `test_agent_callbacks.js`.

### Component 11: Documentation
Complete. `quickstart.md` (written from this specification) is kept as plain markdown in the repository; there is no HTML quickstart (an earlier Comrak-rendered `quickstart.html` was dropped as redundant with the landing page and the GitHub-rendered markdown). JSDoc (`jsdoc.json`, `jsdoc` is a dev dependency) builds the API reference into `_site-docs/jsdoc/`. `.github/workflows/pages.yaml` builds it as a build artifact, then a build job downloads it, assembles `_site/` (`support/build_site.sh`: `landing/landing.html` as `index.html`, the third-party assets, the minified bundles with source maps, `jsdoc/`) and deploys it to GitHub Pages; `landing/landing.html` is the interactive landing page with the bundle picker, the credential form and the live chat and Kalker-agent demos. The quickstart covers the three ways to add Gai (`<script type="module">`, `<script src>` with the `gai` global, plain ES module imports), the model, tools, agents, approvals, MCP (including the "Browsers and CORS" section with nginx and Express examples), and the note that vLLM servers need `--enable-auto-tool-choice` and a matching `--tool-call-parser` to accept the `tool_choice: "auto"` the Agent sends. The malformed `@private {Type}` doc tags (215 of them) were normalized to `@private` plus `@type`, so `jsdoc` exits cleanly; curating which classes are documented is left open. GitHub Pages must be enabled (Settings -> Pages -> GitHub Actions) for the deploy job to run.

### Component 12: History
Complete. `Model` keeps a conversation history across sends, shared by `sendMessage` and the `Agent` (which seeds its per-turn conversation from it and writes the settled turn back at `_resolveState`). `ModelBuilder` gains `setHistoryEnabled` (default `true`) with `getHistoryEnabled()`, `setHistoryIncludeReasoning` (default `false`) and `setHistoryIncludeFailedTurns` (default `false`), and `setMaxHistoryMessages(n)` / `clearMaxHistoryMessages()` (default `null`) with `getMaxHistoryMessages()`. The built `Model` gains `getHistory()` (deep copy) and `clearHistory()`; `Agent` delegates both. History is the full wire conversation (user, assistant with `tool_calls` in OpenAI replay format, tool messages); `_sendConversation` stays history-agnostic so the two paths cannot double-count. Failed or cancelled turns are not recorded unless the flag is set; a cancel at the turn-max-tools limit with every call answered counts as completed. Trimming drops whole oldest rounds (a round starts at a user message) so tool calls never lose their tool messages, and a single round larger than the cap is kept whole. Reasoning is stored as a `reasoning` field on the assistant message only when the flag is set (best effort, provider-dependent). Both landing-page demos use the history transparently through the cached `GaiRunner` model; there is no way to clear it from the page. Verified end-to-end in a browser with a mocked endpoint: the second chat and agent requests carry the full prior conversation.

Ported from the GLEN harness's cross-turn memory: `Model` keeps a conversation history across sends, so a page can have a multi-turn chat without threading the messages by hand.

**API.** `ModelBuilder` gains `setHistoryEnabled(flag)` (default `true`) with `getHistoryEnabled()`, `setHistoryIncludeReasoning(flag)` (default `false`) with `getHistoryIncludeReasoning()`, `setHistoryIncludeFailedTurns(flag)` (default `false`) with `getHistoryIncludeFailedTurns()`, and `setMaxHistoryMessages(n)` / `clearMaxHistoryMessages()` / `getMaxHistoryMessages()` (a positive integer or `null`, the default, for unlimited). The built `Model` gains `getHistory()` (a deep copy of the stored messages) and `clearHistory()` (instance methods only; nothing on the builder). `Agent` gains `getHistory()` and `clearHistory()` delegating to its model, so either layer can inspect or reset the conversation. There is deliberately no history on the builder for `getHistory`, and no cap by default.

**Storage.** History is a list of OpenAI chat messages (`user`, `assistant`, `tool`) stored on the `Model` instance (the `Model` stays frozen; the array is mutated internally). The `Model` returns deep copies from `getHistory()` and stores deep copies internally. The same `Model` shared by two agents shares its history (documented, not prevented).

**Send paths.** `sendMessage` sends `[...history, user]` and records the settled conversation back. The `Agent` seeds its per-turn conversation from `model.getHistory()` instead of `[]`, so tool rounds work unchanged, and on every settled turn (all paths through `_resolveState`) the final conversation is written back to the model. `_sendConversation` itself stays history-agnostic so the two paths cannot double-count.

**What is stored.** The full wire conversation: user messages, assistant messages (with `tool_calls` in OpenAI replay format when the model called tools) and tool messages. The synthetic wrap-up request at the tool limit is never stored. Reasoning text is stored on the assistant message under `reasoning` only when `setHistoryIncludeReasoning(true)`; echoing it back to the provider is best effort and provider-dependent (OpenRouter accepts `reasoning`/`reasoning_details` on assistant messages; vLLM templates vary), so it is off by default and documented as such.

**Failure semantics.** By default a turn that ends in an error or a cancel does not touch history. `setHistoryIncludeFailedTurns(true)` records the partial conversation instead. A cancel which lands at the turn-max-tools limit with every tool call answered (the resumable checkpoint case) is treated as a completed turn and always recorded. `resume()` continues from the checkpoint conversation; because history always equals the last completed turn's conversation, resuming an older checkpoint replaces history with that branch, which is the same "history = last completed turn" rule.

**Trimming.** `setMaxHistoryMessages(n)` caps the stored conversation. Trimming drops whole oldest rounds (a `user` message and everything up to the next `user` message), so a `tool` message never ends up first and an assistant `tool_calls` message is never separated from its tool responses. If a single round alone exceeds the cap it is kept whole.

**Landing page.** Both live demos (chat via `Model`, agent via `Agent`) get memory for free from the cached `GaiRunner` model; there is intentionally no way to clear history from the page. The builder options are documented in the README, quickstart and the landing page's "More info" details sections.

### Component 13: System prompt
Status: complete.

Ported from the GLEN harness (`agent.setSystemPrompt`), but deliberately narrower to fit Gai's shape: the system prompt lives on the `Model`, not the `Agent`, so plain `sendMessage` and every agent round share one implementation and one wire format.

**API.** `ModelBuilder` gains `setSystemPrompt(prompt)` with `getSystemPrompt()` and `clearSystemPrompt()` on the builder, and the built `Model` gains `getSystemPrompt()`. `prompt` must be a non-empty string (`requireNonEmptyString`); anything else throws. `clearSystemPrompt()` unsets it back to the default, which is unset. The built `Model` stays frozen like every other setting; there is no per-call override and no Agent-level override in this component. No system prompt is sent by default, so existing behavior is unchanged.

**Send path.** The prepend happens in `Model._sendConversation`, the single choke point both `sendMessage` and the `Agent` use, so the system message is added exactly once per request to `[{role: "system", content: prompt}, ...messages]`. The arrays the callers hold (and record from) never contain the system message, so the history machinery (`getHistory()`, the round trimmer, `setMaxHistoryMessages`, `recordHistory`) is untouched and the cap does not count the system message. History itself is unchanged: user, assistant and tool messages only.

**What is stored.** Nothing new. The system prompt is not part of the history, is never returned by `getHistory()`, is not recorded by `recordHistory` (failed or otherwise) and is not dropped or altered by trimming. It is prepended fresh to every request, including every tool round of an agent turn and every resumed turn.

**Position and format.** Always the first message, always role `system` (no `developer` role, no multi-message support; apps wanting sections can embed newlines). Because the prefix is byte-stable across calls, it composes naturally with `setPromptCache(true)` for providers that cache prompt prefixes; this component does not change anything about caching.

**Agent interplay.** The `Agent` does not gain its own system prompt option: the agent's requests flow through the same `_sendConversation`, so the model's system prompt is present on every agent round (including checkpoint wrap-up rounds and resumed turns). A per-agent or per-call override is deliberately out of scope. If the configured prompt is changed between a checkpoint and `resume()`, the resumed turn sees the new prompt — the same semantics as any other builder setting change between turns.

**Validation and errors.** `setSystemPrompt` throws on a non-string, an empty or whitespace-only string; `clearSystemPrompt()` takes no argument and is always valid. `getSystemPrompt()` returns the string or `null`.

**Out of scope.** Per-call or per-turn overrides, multiple system messages, `developer` role, templating or variables in the prompt, token counting or length limits (providers will error on overflow, as they do today), and any UI for editing the prompt.

**Docs and tests.** README model-builder table, `quickstart.md`, and the landing page's model details get the new options; spec example tests cover validation, the wire shape (present on the request, absent from `getHistory()`), both send paths (plain and agent tool rounds), `setMaxHistoryMessages` not counting the system message, and checkpoint resume.

### Component 14: Tool result size cap
Status: complete.

Ported from the GLEN harness (`TOOL_RESULT_CAP`, 16000 characters in `app/agent.js`), which truncates a tool result before it re-enters the conversation. Gai has nothing like it today, and Tool output size limits were explicitly deferred in Component 7.

**Problem.** A tool result is copied verbatim into the `tool` message of the turn, into the `TurnResponse` payload in the turn log, and — since Component 12 — into the stored model history, where it is re-sent on every subsequent turn. A single oversized result (a large file dump, a loose search endpoint) can exhaust the context window or the history budget, and nothing in the library stops it.

**API.** `AgentBuilder` gains `setMaxToolResultChars(n)` with `getMaxToolResultChars()` and `clearMaxToolResultChars()`; the built `Agent` gains `getMaxToolResultChars()`. `n` must be a positive integer (`requirePositiveInteger`). **Default is unset** (no cap): opt-in only, no behavior change for existing callers. One global knob per agent; no per-tool override in this component. The `Tool` layer is untouched — `Tool.run` and direct callers always see the full text.

**Where it applies.** At the moment a tool result becomes the turn's `tool` message (in `_answerCalls`, after `Tool.run` resolves and after the call's entry is built): truncate the result text to `n` characters, then use the truncated text for the message, the `TurnResponse` payload in `getCompleteLog()`, and the history (Component 12 records what was sent, so history automatically holds the truncated form). One truncation, one text, everywhere. This is agent-level, so MCP-backed tools and `execute` results are all covered uniformly, including built-in error texts (call limit reached, denied, bad arguments, timeout) and any text an `onError` handler produces. Uniformity is deliberate: a cap that only applies to "successful" results is a cap that can be bypassed by error text.

**Measurement and slicing.** Characters means Unicode code points, not UTF-16 code units: truncate with an iterator or spread (`[...text].slice(0, n)`) so a surrogate pair at the boundary is never split. The count is of what is kept, not of the input.

**The marker.** Truncated results end with `\n... (truncated, K of N characters omitted)` where `K` is the number of characters omitted and `N` the original length. The marker is appended after the cap, so the text the model sees can exceed `n` by the marker's length. The marker is plain ASCII and states facts the model can act on (something is missing, how much), matching the spirit of GLEN's `... (truncated)` suffix.

**Counting and the default.** There is no token-aware accounting (Gai has no tokenizer); chars are the unit and are reported as chars, per the API name. A value of `1` or `2` is legal (silly but valid); `0` and non-integers throw. `clearMaxToolResultChars()` restores the default of no cap.

**History interaction.** Truncation happens before anything is stored, so a capped result is stored capped. There is no retroactive rewriting: entries recorded before the cap was enabled (or before the process started) are replayed as-is, and enabling/disabling mid-conversation yields mixed entries, which is valid. `setMaxHistoryMessages` counts messages, not characters, so it is unaffected. `resume()` replays the checkpoint conversation verbatim, whatever its contents.

**What is intentionally not here.** No per-tool or per-agent-override nesting of caps, no truncation of tool *call arguments* (the model wrote those; runaway arguments are a different failure, already bounded by `setTurnMaxTools`), no separate cap for the turn log vs. the wire (one truncated text serves both), no streaming truncation, and no byte or token mode.

**Docs and tests.** README agent-builder table, `quickstart.md`, and the landing page's agent details get the new options. Spec example tests cover: under-cap passthrough (exact text, no marker), exact-at-cap boundary, over-cap marker contents and omitted count, code-point safety with astral characters (e.g. emoji/CJK extension B) at the boundary, truncation applied to `onError` output and to built-in limit errors, the cap visible in `getCompleteLog()`, the cap recorded in `getHistory()`, unset-by-default behavior, `setMaxToolResultChars` validation, and resume-after-checkpoint with a truncated result.

### Component 15: Agent loop guards
Status: complete. **Amended by Component 20 (breaking): `setStopOnFailedTurns` and `setMessageOnAllToolFails` are removed and reimplemented as `StopOnFailedTurnsHelperStrategy` and `AllToolFailsNudgeHelperStrategy`; the failed-round streak tracking and the finish_reason handling stay. The nudge text storage rules below are inherited by the strategy port.**

From the GLEN parity review: two pathologies gai currently does not guard against, one of which can run a tool call no human would have approved, and one of which lets a model spin on calls that cannot succeed.

**Finish reason.** `parseResponse` keeps `choices[0].finish_reason` (a string, or null when the provider omits it — common outside OpenAI). `Prompt` gains `getFinishReason()` (`string | null`; superseded by Component 19: `Optional<string>`), the only new public surface this adds. Right after the model responds, and before any tool from that response is executed, the `Agent` checks it:

- `finish_reason === "length"` and the response carries tool calls: **no tool runs.** The turn settles as a failed turn with an `Error` describing the output limit ("model response hit the output token limit while producing tool calls; no tool calls were run"). `onError` fires as usual; nothing is recorded to the history unless `setHistoryIncludeFailedTurns(true)`. Rationale: a call whose arguments are cut off mid-stream may be invisibly corrupt, and executing it is the one thing we must not do.
- `finish_reason === "length"` and no tool calls: the turn resolves normally, and the assistant content is suffixed with a short marker such as `*(This answer was cut off at the model's output limit.)*` so a truncated answer is never presented as complete. The marker is part of the message gai logs and stores, matching how a human reader would want it preserved.
- Any other `finish_reason` (`stop`, `tool_calls`, `content_filter`, …) or a missing one: unchanged behavior. In particular, a missing `finish_reason` never blocks anything.

Deliberately out: `native_finish_reason` fallbacks (provider-specific), `content_filter` handling, and any opinion about *why* the model stopped other than `length`.

**Stop on consecutive failed rounds.** `AgentBuilder` gains `setStopOnFailedTurns(count, autoCheckpoint)` and `disableStopOnFailedTurns()`. `count` must be a positive integer; `autoCheckpoint` is a required boolean. `getStopOnFailedTurns()` on the builder and the built `Agent` returns `{count, autoCheckpoint}` or `null` (the default).

- A round is *failed* when it executed at least one tool call and **every** result in it is an error: built-in errors (bad JSON arguments, unknown tool, over the turn's tool limit, timeout) and tool `onError` output all count. A round with no tool calls (a final answer) or with at least one success resets the streak. Denial and cancellation end the turn before this logic applies and reset nothing.
- When the streak of consecutive failed rounds reaches `count`, the turn stops in one of two ways selected by `autoCheckpoint`:
  - `true`: the existing wrap-up machinery engages (one final no-tools round) and the turn resolves as a checkpoint — `isCheckpoint()` is true, `onCheckpoint` fires, and the turn is resumable via `agent.resume()`. Identical outcome to exhausting `setTurnMaxTools`.
  - `false`: no further model calls; the turn rejects with an `Error` ("Agent stopped after N consecutive rounds of failing tool calls."), going through the normal failure path (`onError`, history only if `setHistoryIncludeFailedTurns(true)`).
- If the `setTurnMaxTools` limit trips in the same round, that checkpoint outcome wins (existing behavior is unchanged).
- The counter is per turn; it does not carry across `resume()` beyond what the resumed turn recomputes naturally from a clean slate.
- The two budgets (`setTurnMaxTools`, `setStopOnFailedTurns`) are independent; whichever trips first ends the turn.

**Failed-round nudge.** `AgentBuilder` gains `setMessageOnAllToolFails(message)` / `disableMessageOnAllToolFails()`; `message` must be a non-empty string. Off by default, and independent of the stop: either, both, or neither may be configured. When set, the **first** all-failed round of a streak appends `message` to the turn's working messages as a `user` message; the model sees it on every subsequent round of that turn. Once per streak, never more. The nudge is scaffolding, not conversation: it is excluded when the settled turn is recorded into history (it appears in no `getHistory()` output and consumes no `setMaxHistoryMessages` slot), but it *is* part of the in-flight conversation, so it is included in a checkpoint's resume context. Gai ships no default text — the application owns the wording (GLEN's "repeating the identical call will not help…" is a reasonable starting point); this keeps the library neutral and the message suited to the domain.

**Why the nudge is transient.** The system prompt (Component 13) and the wrap-up message (Component 6/10) are both sent-but-never-stored, so "history = user/assistant/tool only, verbatim" holds. The nudge follows the same rule; the alternative (storing it) would put synthetic user-role text into every future turn for the rest of the conversation.

**Out of scope.** "Looks like a tool call in plain text" recovery (models emitting `<tool_call>` markup instead of structured `tool_calls`) — rejected for this component; endpoints that cannot emit structured calls are out of contract, and `setTransportStrategy` remains the documented escape hatch for that and other wire-level interventions (with the caveat that request-side edits are invisible to the recorded history, while response-side edits are recorded, since the parse sees what the transport returned). No dual auto-approve/manual tool budgets (gai treats the human-in-the-loop as its own brake; a second budget is documented as unnecessary). No request- or response-transform hooks (a possible later component, but the transport escape hatch covers the need today). No change to `finish_reason: "tool_calls"` handling beyond what exists. (Component 20 adds response-side helper-strategy hooks as an opt-in extension and revisits the text-call recovery rejection there.)

**Docs and tests.** README agent table, `quickstart.md`, landing page agent section. Tests: `finish_reason` missing / `stop` / `tool_calls` / `length` × (with and without tool calls); the `length` + tool-call case runs nothing and records nothing by default; the `length` text case carries the marker into log and history; streak counting (reset on partial success, no-call round, cancel); stop with `autoCheckpoint: true` (checkpoint, `resume()` works) and `false` (rejection, error text, history gated by the failed-turn flag); precedence against `setTurnMaxTools`; nudge added once per streak, absent from `getHistory()`, present in resume; both setters validated (positive integer / non-empty string) and absent by default.

### Component 16: Builder-seeded history
Status: complete.

For building a model that begins life with an existing conversation — for example, continuing a chat after a reasoning-effort toggle (Component 17), moving a conversation to another model or endpoint, or branching two explorations of the same thread. The builder is reusable and `build()` snapshots it, so this is one `build()` away from working today; it just has no way to express it.

**API.** `ModelBuilder` gains `setHistory(messages)`, `getHistory()` and `clearHistory()`. `setHistory` deep-copies on the way in and the built Model deep-copies again on the way out (same pattern as recorded history). `getHistory()` returns a copy, `clearHistory()` resets to unseeded (build then behaves exactly as today). Unseeded is the default and builds byte-identically to today's behavior.

**Validation.** Every entry must be a plain object with `role` one of `"user" | "assistant" | "tool"`; assistant messages must have `content` as a string or null and, when `tool_calls` is present, a non-empty array of calls with string `id`, string `function.name` and string `function.arguments`; every `tool` message must reference a `tool_call_id` issued earlier in the same seed (within an earlier assistant `tool_calls` block), referenced exactly once. An assistant `tool_calls` block whose calls are never answered may not dangle at the end of the seed. Any violation throws at `setHistory` time, consistent with the builder's fail-fast contract. Note that anything produced by `getHistory()` satisfies these rules by construction, so model-to-model seeding always succeeds.

**Trim at build.** If the seed exceeds the builder's `setMaxHistoryMessages`, whole oldest rounds are dropped at build time, using the same rule as Component 12. Default (no cap) is unchanged.

**Semantics on the built model.** The seed becomes the stored history with no other ceremony: `getHistory()` returns seed + later turns, `recordHistory` appends, trimming applies, `clearHistory()` empties normally. There is no marker distinguishing seeded from grown messages. The wire format sent on the first request after seeding is exactly `[...seed, {role: "user", ...}]`, so a seeded model is indistinguishable to the provider from one that produced the seed itself (modulo anything the seed didn't capture).

**Scope.** ModelBuilder only — `AgentBuilder` stays untouched and needs no history of its own; seed the model the Agent wraps. No persistence helpers (history is plain JSON; apps that want it across reloads can `JSON.stringify(getHistory())` themselves), no merge/splice between conversations, no cross-model merge conflict handling.

**Docs and tests.** README model-builder table, `quickstart.md` (short "continue a conversation in a new model" example), agent-history interplay note, tests: deep-copy isolation on set and on build, each validation rejection, valid `getHistory()` round trip through build, trim-at-build with the cap set, Agent works unmodified over a seeded model.

### Component 17: Reasoning effort
Status: complete. Superseded by Component 18: `setReasoningEffort(level)` and `clearReasoningEffort()` were replaced by `setReasoningLevel(level)`, which also absorbs `setReasoning(boolean)`.

Gai speaks two reasoning dialects today (`OpenRouter`, `vLLM`) behind `setReasoningType`, but only as an on/off boolean. Reasoning models across OpenAI-compatible endpoints additionally accept an effort ladder; this adds it as an opt-in setting, leaving today's requests byte-identical when unused.

**API.** `ModelBuilder` gains `setReasoningEffort(level)` and `clearReasoningEffort()`; the built `Model` gains `getReasoningEffort()` returning the level or `null`. Valid levels, exactly these strings: `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` — the ladder OpenAI and OpenRouter share. Anything else throws, as with `setReasoningType`. Default is unset (no effort sent; identical requests to today).

**Wire mapping.**
- `OpenRouter` strategy: `reasoning: {effort: level}`. Effort implies enabled per OpenRouter's semantics; a bare `enabled` boolean is not duplicated. `setReasoning(false)` combined with an effort throws at build time (contradiction), consistent with the fail-fast builder contract; `setReasoning(true)` + an effort is accepted and emits just the effort object.
- `vLLM` strategy: `chat_template_kwargs: {enable_thinking: level !== "none", reasoning_effort: level}` plus a top-level `reasoning_effort: level`, mirroring today's belt-and-braces emission of `enable_thinking`. Caveat documented as-today: templates that don't read `reasoning_effort` ignore it, and servers whose Jinja rejects unknown kwargs will error — the same trade-off gai already documents for `enable_thinking`.
- Reasoning-effort fields are simply absent for any other future dialect unless it opts in explicitly.

**Interaction with Component 16.** A runtime toggle in a chat UI is: keep the configured builder, call `builder.setReasoningEffort(level)` per user flip, `builder.setHistory(current.getHistory())`, `build()`. Nothing in `sendMessage`/`agent.send` takes per-call reasoning overrides — the frozen-model design is kept and the seed is what carries the conversation across flips.

**Defaults and compatibility.** Unset = absent from the request, today's behavior byte-for-byte. `setReasoning(false)` alone is unchanged. No reasoning level implies any change for non-reasoning models; provider-side enforcement varies and is surfaced as-is.

**Out of scope.** Anthropic-style `budget_tokens` / token-specific budgets (an `effort`->budget table would be invented; providers differ), `reasoning.exclude`, summary controls, per-agent effort overrides, `developer`-role reasoning inputs, and a generic `setReasoningOptions({...})` escape hatch (revisit if real demand appears).

**Docs and tests.** README model-builder table, `quickstart.md`, reasoning section extended with effort examples and provider caveats, tests: request-body shape per strategy for each level, `getReasoningEffort` round trip, validation (unknown level, `setReasoning(false)` + effort throws), default-unset leaves request byte-identical, seeded-builder toggle end-to-end smoke test using Component 16.

### Component 18: Unset sampling and reasoning defaults
Status: complete.

Per issue #20, every request used to carry `temperature` (default 0), `top_p` (default 1) and a reasoning field (`reasoning: {enabled: true}` for OpenRouter, or `chat_template_kwargs.enable_thinking` for vLLM). On OpenAI-compatible servers such as vLLM, an omitted parameter falls back to the model's own recommended settings (`generation_config.json`), and greedy decoding is known to send thinking models into repetition loops, so the forced defaults worked against the models gai is typically pointed at.

**API.** `ModelBuilder` gains `clearTemperature()` and `clearTopP()` (mirroring `clearSeed()` / `clearMaxTokens()`; getters return `Optional`). Reasoning is expressed as a single `ReasoningSettings` object behind a docs-only interface (`@typedef`, see `TransportStrategy`): `getIsOmitted(): boolean` and `getValue(): Optional<string>`. Two implementations exist: `ReasoningOmittedSetting` (the default) and `ReasoningIncludedSetting` (carries the level). The builder exposes `setReasoningLevel(level)` — one of `REASONING_EFFORTS` (`"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`; `"none"` disables reasoning) — and `omitReasoning()`; both the builder and the built `Model` expose `getReasoningSettings()`. `setReasoning(boolean)` and `setReasoningEffort(level)` from earlier components are removed; the boolean on/off and the effort ladder are unified into the single level. There is no way to express a contradiction, so no build-time reasoning check remains. Note: a bare `reasoning: {enabled: true}` (enabled with provider-default effort) is no longer expressible; any level is an explicit effort.

**Defaults.** `temperature`, `top_p` and the reasoning field are all unset by default: a bare builder sends none of them, and the provider's own default applies. This is a deliberate behavior change (gai has no users to break); it implements the "unset by default" option discussed in #20 rather than the opt-in-clears alternative.

**Wire behavior.** `buildRequestBody` omits `temperature` / `top_p` when null and skips the reasoning strategy entirely when the settings object is omitted, for every dialect, current and future. OpenRouter sends `reasoning: {effort: level}`; vLLM sends `chat_template_kwargs: {enable_thinking: level !== "none", reasoning_effort: level}` plus a top-level `reasoning_effort`. `setReasoningLevel` validates against `REASONING_EFFORTS` (case-sensitive, like the other enums); unknown levels throw.

**Not adopted.** A dedicated reasoning dialect (e.g. `setReasoningType("None")`) was considered and rejected: it needs no new dialect and avoids a magic string. An earlier iteration of this component used two variables (`_reasoning` boolean plus `_omitReasoning` boolean) with separate `setReasoning` / `setReasoningEffort`; review consolidated them into the single `ReasoningSettings` value so there is one source of truth and one getter. A tri-state `boolean|null` was rejected because falsy checks conflate "disabled" with "omitted" (the `Optional` work in #22 generalizes this to every unsettable value in the API).

**Docs and tests.** README, quickstart, landing page table and demo (demos opt into `setReasoningLevel("medium")`), tests for clear/omit round trips, level validation, per-dialect wire shape, and the default body.

### Component 19: Optional instead of nullable values
Status: complete.

Per review on #21, every unsettable value in the public and internal API used to be reported as `null` (or `T|null`), which made "unset" indistinguishable from a present-but-falsy value in some places and forced callers onto `!== null` checks.

**API.** New `js/support.js` exports [`Optional`](https://schmidtdse.github.io/gai/jsdoc/Optional.html) with `getIsPresent(): boolean` and `getValue(): T` (throws `Error("Optional is empty.")` when empty) and two factories: `makeEmpty()` (returns a shared frozen empty) and `makeOptionalOf(value)` (throws on null or undefined). `Optional`, `makeEmpty` and `makeOptionalOf` are exported from the package entry point.

Every unsettable value now uses `Optional` in place of null: `Model`/`ModelBuilder` settings and their getters (temperature, top_p, seed, max_tokens, system prompt, response timeout, history cap and seed), `Agent`/`AgentBuilder` (model, turn max tools, tool result cap, stop-on-failed-turns policy, all-tool-fails nudge, tool choice), `ReasoningSettings.getValue()`, `Prompt` (`getReasoning()`/`getError()`/`getFinishReason()`), `Turn` (`getError()`/`getConversation()`), parsed responses, tool builder and property-schema getters, MCP clients (endpoint, session id, protocol version, timeout, connect promise), `TransportResponse.getHeader()` and `McpError.getCode()`. Built `Tool`/`ToolProperty` accessors that are required-after-build stay raw (e.g. `Tool.getName()` returns a string).

**Conventions.** Users only meet Optional when reading a value from a getter: public setters accept raw input and wrap it. Internal methods pass Optionals through rather than unwrapping to null or undefined, and internal setters reject null and undefined with `assertGiven`, offering `setNo*` methods for absence. Raw JSON and wire formats keep their nulls. `Optional` gains `getValueOrDefault(defaultValue)` (eager fallback) and `getValueOrDo(callback)` (lazy fallback, throws on non-function arguments); callers unwrap explicitly with `getIsPresent()`, `getValue()`, `getValueOrDefault` and `getValueOrDo` rather than through a shared unwrapping helper — the earlier `unwrapOptional` convenience was dropped because it let raw values slide into Optional-typed slots silently. The `*OrDefault` helpers in `js/validation.js` are raw-or-null only; callers passing Optionals unwrap explicitly at the call site. `DEVELOPING.md` documents the convention.

**Interaction with earlier components.** The boolean-vs-tri-state reasoning dilemma Component 18 faced is what `Optional` generalizes; Component 18's `ReasoningSettings.getValue()` now returns `Optional<string>`. Components that documented `Prompt.getReasoning()`/`getError()`, `Turn.getConversation()`/`getError()` as `|null` (e.g. Component 4, Component 13) describe the pre-Optional surface and are superseded here. Set/clear and all behavior are unchanged; the only visible delta is the read path.

**Docs and tests.** README and landing page introduce `Optional` and use it in the `Prompt` signatures; spec's living sections updated; `DEVELOPING.md` prefers `Optional` to nullable values; `test_support.js` covers `getIsPresent`/`getValue`/`getValueOrDefault`/`getValueOrDo`/frozenness and `makeOptionalOf` validation; other tests assert `getIsPresent()`/`getValue()`.

### Component 20: Stackable helper strategies for weak models and experimental hosts
Status: proposed (design for review; supersedes the relevant out-of-scope notes in Component 15).

Addresses [#19](https://github.com/SchmidtDSE/gai/issues/19). Experimental self-hosted deployments (weaker models, less mature serving stacks) fall into loops which naive strategies cannot see: a failed-rounds streak guard (Component 15) only trips on *failing* rounds, so a model that copies its previous step word for word — same reasoning, same tool call, same successful result, 233–434 times — never trips it. Other deployments leak tool calls into reply text, emit malformed JSON arguments, answer with empty replies, or announce a check they never run. The deployments that exhibit this run guided by our own logs (glen-harness#53): after the first two helper strategies shipped there, turns repeating a call three or more times fell from 3.5% to 1.0% and the worst turn from 434 identical calls to 15; the empty-reply re-prompt recovered 56 of 61 replies; the announced-check re-prompt led the model to run the check in 22 of 24 cases.

**Design.** No new bespoke option pairs on `AgentBuilder`. Component 15's `setStopOnFailedTurns` and `setMessageOnAllToolFails` are **removed** (there are no users yet, so the interface breaks freely) and both are reimplemented as built-in helper strategies (`StopOnFailedTurnsHelperStrategy` and `AllToolFailsNudgeHelperStrategy`, below). All guards are helper strategies: stackable, opt-in decorators composed at build time — the decorator pattern (wrapper), in the sense of attaching behavior to an object at runtime without changing its interface. The honest caveat: helper strategies do not wrap a single `Component` object. The "wrappee" is the turn loop itself, and ending a turn is not behavior added *around* a delegated call — it is a cooperative decision the loop executes. Helper strategies are therefore interceptors in chains invoked at two seams in `Agent`'s round automaton, grouped into ordered phases per seam and split across five small typed registration methods on `HookSet`, but the composition mechanics (one interface per phase, any number of stacked implementations, opt-in per strategy) are decorators. A future reader should not expect an `AgentDecorator extends Agent`.

**Interface.** One duck-typed interface (in the spirit of `TransportStrategy`) for custom strategies, plus a `HookSet` registration object from `AgentBuilder#getHooks()` with one adder per phase, and `HelperStore` for the pre-provided ones:

```
// A HelperStrategy observes the turn and returns an array of narrow values (possibly empty).
// The two seams:
//   onModelResponse(context)  — before anything is logged or run
//   onToolRound(context)      — after each round of tool results
const hooks = agentBuilder.getHooks();
hooks
  .addRewriteStrategy(argumentRepair)     // array of RewriteValue
  .addAnswerStrategy(repeatedLookup)      // array of AnswerValue
  .addRepromptStrategy(emptyReply)        // array of string (the re-ask message)
  .addAdditionStrategy(allFailsNudge)     // array of string (transient user message)
  .addCheckpointStrategy(sameResult);     // array of CheckpointValue
agentBuilder.getHelperStrategies()        // builder getter; strategies stacked so far, per phase
```

No registration-time inspection happens in the adders; a strategy which does not implement the hook it is run with (or throws, or returns an invalid value) fails the turn at the seam with a descriptive error naming the strategy. No base class is exported; helper strategies are plain objects which implement both `onModelResponse` and `onToolRound` (return an empty array to stay silent at a seam). Registration lives on `AgentBuilder` only — like every other agent option, the built `Agent` is immutable and takes no new configuration; it exposes a read-only `getHelperStrategies()` getter (returning the stacked strategies in order) consistent with the other built-agent getters, and nothing else. Empty chain = byte-identical behavior to today.

**HelperStore.** The common path for the pre-provided helpers is one `HelperStore` class (`new HelperStore(agentBuilder)`) with an add method per pre-provided helper (`addRepeatedLookup()`, `addSameResult()`, `addEmptyReply()`, `addTextToolCall()`, `addArgumentRepair()`, `addAnnouncedCheck()`, `addStopOnFailedTurns(count, autoCheckpoint)`, `addAllToolFailsNudge(message)`); each registers the strategy on the builder, in call order, and the entry point exports `HelperStore` instead of the individual strategy classes so clients see one more type, not nine. Each add method returns the store for chaining. The individual strategy classes stay exported from `js/helper_strategies.js` for direct-file consumers and custom use. Custom strategies are registered directly on the set returned by `agentBuilder.getHooks()` with the phase's adder.

**Hook 1 — `onModelResponse(context)`.** Fires in the round automaton where `_processToolsPending` runs today: after the response is parsed and finish-reason routing (`STATE_PARSE_RESPONSE`/`STATE_TRUNCATED`) has settled, before anything is logged, before any tool runs, and before the wrap-up/checkpoint logic can trigger. The context carries:

- `getContent(): Optional<string>` — reply text, if any.
- `getToolCalls(): Array<ToolCall>` — raw, including malformed arguments.
- `getFinishReason(): Optional<string>`.
- `getPlan(): RoundPlan` — wrap-up (final) round or not, and the round number.
- `getBudget(): HelperStrategyBudgetState` — an immutable snapshot with `getToolCallsRemaining()` and `getFailedRoundStreak()`.
- `getTools(): {isReadOnly(name): boolean}` — lookup marking below.
- `getClientScratchpad(): Map<string, *>` — a fresh, mutable per-turn client scratchpad (below); never sent to the remote endpoint.

**Hook 2 — `onToolRound(context)`.** Fires at the end of a round in which at least one tool call was answered (where `_recordRoundOutcome` runs today), with:

- `getEntries(): Array<{id, name, arguments, result, error, fromHelper}>` — the log entries `_makeEntry` builds, now exposed.
- `getRound()`, `getBudget()`, `getClientScratchpad()`.

**Return values.** A hook must return an array of its phase's narrow values (possibly empty), processed in registration order; helper strategies never mutate the loop directly. `HookReturnValueBuilder` (exported from the entry point) builds the array fluently for the common cases. Each phase has its own narrow contract:

- `addRewriteStrategy` — an array of `RewriteValue` (possibly empty) replaces the content and/or the calls before logging, history or execution. Since `ToolCall` is immutable, rewritten calls are new `ToolCall`s. Covers malformed-argument repair and `<tool_call>` recovery.
- `addAnswerStrategy` — an array of `AnswerValue` (possibly empty) answers the call with a synthetic tool result without executing it; flows through the normal `{role: "tool"}` path so history stays well-formed. Counts as answered and as a log entry (`error: false`, `fromHelper: true` — see below), counts toward the turn's tool budget. Covers the repeated-lookup skip.
- `addRepromptStrategy` — an array of message strings (possibly empty) appends `message` as a transient user message via the existing added-message machinery (never recorded in `getHistory()`, present in a checkpoint's resume context, same rule as Component 15's nudge) and run another round instead of executing this round's calls. Re-prompt rounds consume no tool budget and reset the failed-round streak, so a strategy that re-prompts unboundedly would loop forever: strategies must bound themselves (the built-ins re-prompt at most once per turn each), and the backstop for a misbehaving strategy is the caller's `cancel()` — there is no hidden global re-prompt cap by design. Covers the empty-reply and announced-check re-prompts.
- `addAdditionStrategy` — an array of message strings (possibly empty) appends `message` as a transient user message via the existing added-message machinery (never recorded in `getHistory()`, present in a checkpoint's resume context). Unlike `reprompt`, the round is not re-asked. Covers the all-fails nudge.
- `addCheckpointStrategy` — `true` ends the turn via the existing wrap-up + resumable-checkpoint machinery (`setStopOnFailedTurns(n, true)` equivalent). If `error` (a string) is given, the turn instead rejects immediately with that error without another model call (`setStopOnFailedTurns(n, false)` equivalent). The turn-max-tools limit still wins a tie.

**From-helper results in the log.** Log entries gain an additive frozen `fromHelper: boolean` field (default false). Entries produced by the `answer` phase carry `fromHelper: true`, so `getCompleteLog()` can distinguish "the tool ran" from "a helper strategy answered for it" — the log exists for debugging exactly these weak-model deployments. The `{role: "tool"}` message sent to the model is unchanged (no markers in the model's context); the flag is log-only.

**Per-turn client scratchpad.** The agent creates a fresh `Map<string, *>` per turn (alongside `TurnState`) and passes it in every context as `getClientScratchpad()`. Helper strategies key their own entries in it; it is discarded when the turn settles and is *not* carried across `resume()` (matching the stop-policy counter, which recomputes from a clean slate on resume). It never enters the messages sent to the endpoint.

**Phase order.** The phases run in a fixed order per hook; registration order only breaks ties within a phase. At the model-response seam: repair (rewrites, composed in registration order — each sees the previous rewrite) -> answer (skips) -> reprompt (at most one takes effect per round, the first registered wins; ignored on the wrap-up round) -> addition (accumulates, all apply, in registration order) -> checkpoint (at most one per turn, the first registered wins). At the tool-round seam: addition -> checkpoint. The fixed order makes repair-before-skip-comparison structural, removing the misordering footgun of a raw caller-chosen stack. Return values are ignored once the turn is cancelled or denied; hooks never bypass those paths. Tie-break against `setTurnMaxTools`: the turn-max-tools checkpoint wins, as it does against the failed-turns stop today. Helper-strategy re-prompt rounds consume a round (they count toward neither the tool budget nor the failed-round streak); a strategy that wants an unbounded re-prompt is a bug in that strategy, not in the loop.

**Tool lookup marking.** `ToolBuilder` gains `setReadOnly(flag)` / `getIsReadOnly()` (default false) marking "this tool is a pure read whose result depends only on its arguments"; `Agent` requires nothing else — helper strategy 1 uses it to allow re-calling with *different* arguments while suppressing repeated identical ones. The lookup flag affects only helper strategy 1; helper strategy 2 ignores it and keys on result repetition alone. MCP plumbing reads `readOnlyHint` from the tool's annotations (`McpToolDefinition` exposes it; `buildMcpTool` sets the flag when `annotations.readOnlyHint === true`); the schema currently ignores annotations entirely. Polling tools (intended to be re-called until their output changes) are never marked.

**The eight built-in helper strategies** (ship in `js/helper_strategies.js`, bundled via `js/gai.js` and exposed to clients through `HelperStore`, so they are part of the single-file bundle but live outside `agent.js` and are tree-shakeable by direct-file consumers):

1. **Repeated lookup** (`RepeatedLookupHelperStrategy`, hooks 1–2). Records `(name, canonical args) -> succeeded` per turn. Hook 1: a call to a lookup tool whose canonical arguments match an earlier *success* in the turn is answered with a synthetic result text ("This was already looked up above with the same arguments; see the earlier result."). Two such skips in a turn end it as a checkpoint. Canonicalisation is `JSON.stringify` of the parsed arguments with sorted keys; malformed arguments never match (they fail before the lookup runs anyway).
2. **Same result** (`SameResultHelperStrategy`, hook 2). Applies to all tools, including lookups — it keys on identical repetition, not on the lookup flag (a changing poll resets the streak naturally, so polls that still work never trip it). An unbroken streak of 8 rounds in which the same call (name + canonical args) returns the identical result text ends the turn as a checkpoint. Any different result, error, or different arguments reset the streak.
3. **Empty reply** (`EmptyReplyHelperStrategy`, hook 1). No text and no tool calls (and not the wrap-up round): re-prompt once with a short "your reply was empty…" message. State bag enforces once per turn.
4. **Tool calls in text** (`TextToolCallHelperStrategy`, hook 1). `<tool_call>{...}</tool_call>` (or a JSON array of the same) parsed from content; valid calls are rewritten into `getToolCalls()` and the markup is stripped from the logged content. Calls with malformed JSON arguments are left for helper strategy 5 / `_prepareToolCall`. **Deliberately revisits Component 15's rejection** of text-call recovery for core: it moves out of core into an opt-in helper strategy, which is the right home for a wire-level heuristic. Synthetic calls get generated ids (`call_` + counter) since there is no provider id.
5. **Malformed arguments** (`ArgumentRepairHelperStrategy`, hook 1). Arguments that are not valid JSON are rewritten to valid JSON before history and execution: try parse; on failure, attempt best-effort repair (strip markdown fences, close unbalanced braces/brackets, quote bare keys); on failure, replace with `"{}"`. The repaired call executes if it is a known tool; the history records the repaired text, not the broken original, breaking the "one bad string fails every later request with a 400" cascade.
6. **Announced check** (`AnnouncedCheckHelperStrategy`, hook 1). A final answer (no tool calls) whose text matches a small set of "announces a verification it never ran" patterns ("let me also verify", "I'll double-check", "to make sure, I'll…" followed by no call) is re-prompted once: "You announced a check but did not run it. Please run it now or give your final answer without announcing it." Once per turn. This is a heuristic with known false-positive risk and will need tuning against logged deployments.
7. **Stop on failed turns** (`StopOnFailedTurnsHelperStrategy`, hook 2). Port of Component 15's stop policy, reimplemented as a strategy. A round fails when it answered at least one call and every entry's `error` is true (built-in errors and `onError` output count; an `answer`-synthesised entry counts as a success). After `count` consecutive such rounds the strategy returns `[new CheckpointValue()]` (`autoCheckpoint: true`) or `[new CheckpointValue(makeOptionalOf(message))]` (`autoCheckpoint: false`). Arguments: `count` (positive integer), `autoCheckpoint` (required boolean) — same contract as Component 15's `setStopOnFailedTurns`. The turn-max-tools limit wins a tie, as before; the failed-round streak resets on any round with a success, a no-call round, a cancel or a denial, as before.
8. **All-fails nudge** (`AllToolFailsNudgeHelperStrategy`, hook 2). Port of Component 15's nudge, reimplemented as a strategy. When a round fails (same definition as 7) and it is the first all-failed round of a streak, the strategy returns its message — appended as a transient user message, never recorded in history, present in checkpoint resume context. Once per streak; a streak starts at 1, so the nudge fires exactly once per run of consecutive all-failed rounds. Arguments: `message` (non-empty string) — same contract as Component 15's `setMessageOnAllToolFails`. Gai still ships no default text.

**What this component does not do.** No changes to `finish_reason: "length"` handling (Component 15 stays). No request-side wire hooks — `setTransportStrategy` remains the tool for that. No helper strategy runs unless a `HookSet` adder stacks it; an empty set is byte-identical to today's behavior. Helper strategies are not serialised; a resumed checkpoint restarts with the same stacked helper strategies but fresh state.

**Interaction with earlier components.** Component 15's `setStopOnFailedTurns` and `setMessageOnAllToolFails` are removed; the streak tracking (`TurnState.recordRoundOutcome`), the wrap-up machinery and the transient added-message machinery remain and are reused (a skip via `answer` is a *success*, resetting the streak). If both the failed-turns stop and the all-fails nudge are wanted, both strategies are registered; the nudge should register before the stop. The wrap-up round is a valid place for helper strategies 3–6 to stay silent (`getPlan().isFinal()` short-circuits the re-prompts to avoid an infinite wrap-up loop). Component 18/19 conventions apply throughout (`Optional`, builders, immutability).

**Decisions locked in review.** Fixed phases per seam (repair -> answer -> reprompt -> addition -> checkpoint at the model-response seam; addition -> checkpoint at the tool-round seam); registration order only breaks ties within a phase, so repair always precedes skip comparison and the misordering footgun is gone. Synthetic `answer` results carry `fromHelper: true` in the log. No hidden max-rounds cap for re-prompts; strategies self-bound, backstop is `cancel()`. Built-ins ship in the bundle as `js/helper_strategies.js`; registration lives on `AgentBuilder` only via `getHooks()` returning `HookSet` (the seam machinery lives in `js/helper_infra.js`). Lookup marking affects strategy 1 only; strategy 2 keys on result repetition alone. Component 15's `setStopOnFailedTurns`/`setMessageOnAllToolFails` are removed outright (no users yet) and ported as `StopOnFailedTurnsHelperStrategy` and `AllToolFailsNudgeHelperStrategy`; the reject flavor is a `CheckpointValue` carrying a non-empty error. Clients register pre-provided helpers through `HelperStore` (e.g. `new HelperStore(builder).addStopOnFailedTurns(3, true)`), not by importing strategy classes; the entry point exports `HelperStore` and `HookSet`. README and landing page gain a bottom section (before the open-source section) with summary/details for `Optional` and for the helper strategies and how they are added.

**Out of scope.** Content-filter handling; native-finish-reason fallbacks; per-helper strategy configuration objects beyond what the helper strategy constructors take; any change to `setStopOnFailedTurns` semantics; dual auto-approve/manual budgets.

**Docs and tests.** README and landing page gain a bottom section (before open source) with summary/details for `Optional` and for the helper strategies and how they are added; the agent-builder tables are updated; `quickstart.md` gets a weak-model deployment example; `DEVELOPING.md` describes the helper strategy interface for third parties; Component 15's spec is amended to point here. Tests: hook wiring (fires at the right points, not on wrap-up, ignored after cancel/deny); phase order; each return value (rewrite composes, answer flows through history/log/budget with `fromHelper: true` in the log, reprompt adds and stays out of `getHistory()`, addition adds and stays out of `getHistory()`, checkpoint resumes like the stop policy, checkpoint with `error` rejects without a model call); per-turn state isolation and clearing across `resume()`; each of the eight helper strategies (repeated-skip with two-skips-checkpoint, same-result-8 streak and reset, empty-reply once, text-call recovery incl. generated ids, argument repair incl. unrepairable -> `{}`, announced-check once, stop-on-failed-turns streak/tie/resume for both flavors, all-fails nudge once per streak); helper strategy interaction (rewrite before skip comparison; reprompt suppressed on wrap-up rounds); MCP `readOnlyHint` plumbing; the bundle build and smoke test cover `js/helper_strategies.js` being in the entry point (export and one end-to-end weak-model scenario).
