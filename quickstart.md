# Gai quickstart
Gai is a tiny JavaScript harness that adds an AI assistant to any web page. It talks to any OpenAI-compatible endpoint (OpenRouter, vLLM, or your own server) directly from the browser: no build step, no servers of your own, and your users' API keys never leave their machine.

This guide takes you from an empty page to a working agent. For every option and callback, see the [API documentation](https://schmidtdse.github.io/gai/jsdoc/); for the design, see [spec.md](https://github.com/SchmidtDSE/gai/blob/main/spec.md).


## Getting the files

Three ways to add Gai to a page, smallest to largest:

**As an ES module** (recommended):

```html
<script type="module">
  import {ModelBuilder} from "https://schmidtdse.github.io/gai/gai.min.js";
  const modelBuilder = new ModelBuilder();
</script>
```

**As a classic script**, which defines the global `gai` (works from `file://` too):

```html
<script src="https://schmidtdse.github.io/gai/gai.iife.min.js"></script>
<script>
  const modelBuilder = new gai.ModelBuilder();
</script>
```

**As plain ES modules with no build step at all**: import the files in [`js/`](https://github.com/SchmidtDSE/gai/tree/main/js) directly.

Download URLs:

 - [gai.min.js](https://schmidtdse.github.io/gai/gai.min.js) (ES module)
 - [gai.iife.min.js](https://schmidtdse.github.io/gai/gai.iife.min.js) (classic script, global `gai`)

Each file ships with a source map alongside it. We recommend downloading and hosting these yourself rather than hot-linking them.

The snippets below import from `./gai.min.js`; adjust the path to wherever you host the bundle.


## Your first model

A `Model` can chat but cannot use tools. Point it at your endpoint and send a message:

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

The endpoint defaults to `https://openrouter.ai/api/v1` and the model to `thinkingmachines/inkling-2-small`, so `setModelName` is only needed to change it. A blank API key omits the `Authorization` header, which is what keyless local endpoints want.

Useful options (see the [API documentation](https://schmidtdse.github.io/gai/jsdoc/) for the full list):

 - `setTemperature(t)` / `clearTemperature()`, default unset (the provider's default applies). Same for `setTopP(p)` / `clearTopP()`.
 - `setMaxTokens(n)` / `clearMaxTokens()`, default `16000`.
 - `setReasoningLevel(level)`: ask for reasoning at a level (`"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`; `"none"` disables reasoning). Default unset: no reasoning field is sent. `setReasoningType("OpenRouter" | "vLLM")` picks how the level is sent; `omitReasoning()` returns to sending nothing (the default).
 - `setSystemPrompt(text)`: a system prompt sent as the first message on every request. Not stored in the history. `clearSystemPrompt()` removes it.
 - `setHistory(messages)`: seed the conversation the model starts with (validated; trimmed to the history cap at build time). Useful for continuing a conversation on a new model — e.g. after changing the reasoning level. `getHistory()` / `clearHistory()` inspect and drop the seed.
 - `setResponseTimeout(seconds)`, default `300`.
 - Callbacks for UI: `setOnThinkingStart`, `setOnThinkingEnd`, `setOnReasoning`, `setOnResponse`, `setOnError`, `setOnRetry`.

> **Using vLLM?** vLLM servers need `--enable-auto-tool-choice` and a matching `--tool-call-parser` (for example `--tool-call-parser hermes`) to accept the `tool_choice: "auto"` that the Agent sends. Without those flags, tool use fails even though plain chat works.


## Memory between messages

The model keeps a conversation history by default, so you do not have to thread messages by hand:

```javascript
const first = await model.sendMessage("My name is Gai.").getCompleteResponse();
const second = await model.sendMessage("What is my name?").getCompleteResponse();
// second knows the first message; the model saw it in the second request.
```

`model.getHistory()` returns a copy of the stored messages and `model.clearHistory()` empties them. An agent shares its model's history, and `agent.getHistory()` / `agent.clearHistory()` delegate to it. Cancelled and failed turns are not recorded (a cancel at the tool-call limit counts as completed); reasoning text is not stored unless you opt in.

Useful options:

 - `setHistoryEnabled(false)` to turn memory off (default `true`).
 - `setHistoryIncludeReasoning(true)` to also store reasoning text on assistant messages (default `false`).
 - `setHistoryIncludeFailedTurns(true)` to record turns which fail or are cancelled (default `false`).
 - `setMaxHistoryMessages(n)` / `clearMaxHistoryMessages()` to cap the history; the oldest whole rounds are dropped first, so tool calls always keep their results.

## Adding a tool

Tools let the model call your code. This example uses [Kalker](https://kalker.xyz) to evaluate math expressions. First describe the parameters:

```javascript
import {ToolObjectParamsBuilder} from "./gai.min.js";

const EXPRESSION_DESCRIPTION =
  "A mathematical expression to evaluate, for example '2 + 2' or 'sin(pi / 2)'.";

const paramsBuilder = new ToolObjectParamsBuilder();
paramsBuilder.addProperty(true, "expression", "string", EXPRESSION_DESCRIPTION);
const kalkerParams = paramsBuilder.build();
```

Then register the tool:

```javascript
import {ToolBuilder} from "./gai.min.js";

const kalkerBuilder = new ToolBuilder();
kalkerBuilder.setName("calculate");
kalkerBuilder.setDescription("Evaluate a mathematical expression using the Kalker calculator and return the result.");
kalkerBuilder.setParams(kalkerParams);

kalkerBuilder.setExecute(async (args) => {
  const expression = args.expression;
  const out = await kalker.evaluate(expression);
  return JSON.stringify({success: true, expression, result: out});
});

kalkerBuilder.setOnError((err) => JSON.stringify({
  success: false,
  error: `Calculation failed: ${err.message}`,
}));

const kalkerTool = kalkerBuilder.build();
```

`execute` is called as `execute(args, signal)`; the `signal` is an `AbortSignal` that aborts when the turn is cancelled or the tool times out, so pass it on to `fetch` or similar. `setExecuteTimeout(seconds)` bounds how long a call may take; a timeout fails only that call. Tool failures are reported back to the model as text (via `onError`), so the model can recover.


## Creating an agent

An agent runs the tool loop: it calls the model, executes the tools the model asks for, feeds the results back, and repeats until the model answers.

```javascript
import {AgentBuilder} from "./gai.min.js";

const agentBuilder = new AgentBuilder();
agentBuilder.setModel(model);
agentBuilder.addTool(kalkerTool);

const agent = agentBuilder.build();
const turn = agent.send("What is 5 + 5? Please use Kalker.");
const log = await turn.getCompleteLog();
```

`agent.send(message)` returns a `Turn` immediately. `turn.getCompleteLog()` resolves to the list of `TurnResponse`s (`"reasoning"`, `"chat"` and `"toolCall"` entries) once the turn finishes, and rejects with an `AbortError` if the turn is cancelled or a tool call is denied.

By default, tool calls are auto-approved. To confirm each call with the user:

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

A denied call stops the turn. To bound a turn, use `setTurnMaxTools(n)`; when the limit is reached the turn wraps up with a summary and `turn.isCheckpoint()` is true. A checkpointed turn can be continued later with `agent.resume(turn, "message")`.
To bound tool results, use `setMaxToolResultChars(n)`: anything longer is truncated (code-point safe) with a `... (truncated, K of N characters omitted)` marker, and the truncated text is what the model, the log and the history see.

### Weaker models and experimental hosts

Self-hosted or weaker models can fall into loops: re-sending the same lookup, answering with empty replies, or announcing a check they never run. Helper strategies are opt-in guards which observe the turn at two seams and correct it. The pre-provided ones are registered with `HelperStore`:

```javascript
import {AgentBuilder, HelperStore} from "./gai.min.js";

const agentBuilder = new AgentBuilder();
agentBuilder.setModel(model);
agentBuilder.addTool(kalkerTool);

new HelperStore(agentBuilder)
  .addArgumentRepair()     // broken JSON tool arguments are repaired before they enter history
  .addTextToolCall()       // <tool_call>...</tool_call> written into the reply text is recovered and run
  .addEmptyReply()         // an empty reply is re-asked once
  .addAnnouncedCheck()     // "Let me verify..." with no tool call is re-asked once
  .addRepeatedLookup()     // an identical lookup is answered with the earlier result
  .addSameResult()         // 8 identical (args, result) rounds end the turn as a checkpoint
  .addAllToolFailsNudge("Try something completely different.")
  .addStopOnFailedTurns(3, true);  // 3 consecutive all-failed rounds end the turn
```

`addAll()` stacks the full set in the recommended order, including the all-fails nudge and the stop after two consecutive all-failed rounds with a resumable checkpoint (GLEN's defaults); pass `addAll(count, autoCheckpoint)` to override the stop. Phases run in a fixed order (repair -> detect -> stop as shown); call order only breaks ties within a phase. Lookups are marked with `ToolBuilder.setReadOnly(true)` (or MCP's `readOnlyHint`, which is picked up automatically). A failing streak adds the nudge once per streak and is never stored in the history, and the stop ends as a resumable checkpoint when `autoCheckpoint` is true, else with an error. Custom strategies are plain objects which implement both `onModelResponse(context)` and `onToolRound(context)` (return an empty array to stay silent at a seam); see [DEVELOPING.md](https://github.com/SchmidtDSE/gai/blob/main/DEVELOPING.md) for the contract.

If the model hits its output limit mid-answer, a text answer is kept with a note appended, and a response cut off inside a tool call is rejected without running anything.


## MCP servers

Gai can also expose tools hosted on an [MCP](https://modelcontextprotocol.io) server. The client speaks MCP revision `2025-11-25` (Streamable HTTP, with an optional `Mcp-Session-Id`) by default, and the stateless `2026-07-28` revision with `setProtocolVersion("2026-07-28")`.

```javascript
import {McpClientBuilder} from "./gai.min.js";

const client = new McpClientBuilder()
  .setEndpoint("https://example.com/mcp")
  .setHeaders({Authorization: "Bearer YOUR_TOKEN"})
  .build();

await client.connect();
const tools = await client.buildTools(); // one Gai Tool per server tool
tools.forEach((tool) => agentBuilder.addTool(tool));
```

`client.buildTool(definition)` builds a single tool from an `McpToolDefinition`, and `client.callTool(name, args)` calls one directly. If you want to customize a single tool (validation, retries, wrapping the output), build it by hand with `ToolBuilder` and call `client.callTool` inside `execute` instead. See the [design specification](https://github.com/SchmidtDSE/gai/blob/main/spec.md) for a complete example.

### Browsers and CORS

MCP servers called from a browser must be CORS-enabled for the exact headers the client sends. A plain JSON `POST` triggers a preflight, so the server's `Access-Control-Allow-Headers` must list:

 - `content-type` and `mcp-protocol-version`, and `authorization` if you use it, for both protocol revisions;
 - for `2026-07-28`, additionally `mcp-method`, `mcp-name`, and every `mcp-param-*` header the server asks clients to mirror with `x-mcp-header` annotations.

`Access-Control-Allow-Headers: *` covers the `mcp-*` names but **not** `Authorization`, which must be listed explicitly, and when credentials are included, `*` is a literal string, not a wildcard, so you must enumerate every header anyway. The legacy revision additionally needs `Access-Control-Expose-Headers: Mcp-Session-Id` so the browser can read the session id from the `initialize` response.

Example nginx configuration:

```nginx
location /mcp/ {
    proxy_pass http://127.0.0.1:3000/;
    add_header Access-Control-Allow-Origin "https://your-site.example" always;
    add_header Access-Control-Allow-Headers "content-type, mcp-protocol-version, mcp-method, mcp-name, mcp-param-sql, authorization" always;
    add_header Access-Control-Allow-Methods "POST, GET, DELETE, OPTIONS" always;
    add_header Access-Control-Expose-Headers "mcp-session-id" always;
    if ($request_method = OPTIONS) {
        add_header Access-Control-Max-Age 86400;
        return 204;
    }
}
```

Example Express configuration:

```javascript
import cors from "cors";

app.use("/mcp", cors({
  origin: "https://your-site.example",
  credentials: true,
  allowedHeaders: [
    "content-type", "mcp-protocol-version", "authorization",
    "mcp-method", "mcp-name", "mcp-param-sql", // one entry per mirrored x-mcp-header
  ],
  exposedHeaders: ["mcp-session-id"],
}));
```

Things to know:

 - **The `mcp-param-*` header names come from the server's own tool schemas**, via `x-mcp-header` annotations, so the client cannot know them ahead of time. The server author is the one who must allow them. The client only sends them for tools it has listed (`listTools` / `buildTools`); for a tool it has not listed, it relies on the one-time refresh and retry after a `-32020` error. The MCP spec requires clients to mirror these headers, so there is no switch to turn this off.
 - **Argument values mirrored into headers are visible to CDNs, gateways and logs** on the path, and long values may exceed header size limits of intermediaries. Values that are not safe printable ASCII are base64 encoded by the client.
 - **A rejected preflight reaches the page as a bare `TypeError`** ("Failed to fetch") with no status or body, indistinguishable from a network failure. The client's mapping of `-32022`, `-32020` and `-32601` errors, and its hint to try `setProtocolVersion("2025-11-25")`, can only work when the response body is readable. A missing CORS allowance in a browser therefore shows up as a generic network error. Likewise, a legacy server that does not allow `mcp-method` / `mcp-name` fails the same way for a `2026-07-28` client, because its preflight is rejected before it can send the identifying `400`.
 - A future `"auto"` mode (probing with `2026-07-28` and falling back to the `2025-11-25` handshake, as the spec suggests for dual-era clients) cannot inspect the body of a `400` in a browser, because a preflight failure carries no readable body. A browser therefore cannot tell a legacy server from a modern server with incomplete CORS. If `"auto"` is added it should be opt-in and documented as best-effort in browsers, or use `server/discover` instead of relying on error bodies.


## Where next

 - [API documentation](https://schmidtdse.github.io/gai/jsdoc/), generated from the source.
 - [Design specification](https://github.com/SchmidtDSE/gai/blob/main/spec.md), the full design and rationale.
 - [Landing page](https://schmidtdse.github.io/gai/), try the demos with your own endpoint and key.
 - [GitHub](https://github.com/SchmidtDSE/gai), source, issues and discussions.
