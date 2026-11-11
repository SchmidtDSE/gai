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
- `setToolChoice(toolChoice)` (default is "auto") where the choice string needs to be auto, required, or none.
- `setSessionId(sessionId)` (default is random) where sessionId must be a positive integer or which can be given a new default by calling `useRandomSessionId()`.

Callbacks can also optionally be added for UI:

 - `void setOnThinkingStart(callback)` where callback takes argument of Prompt object.
 - `void setOnThinkingEnd(callback)` where callback takes argument of Prompt object.
 - `void setOnReasoning(callback)` where callback takes argument of Prompt object.
 - `void setOnResponse(callback)` where callback takes argument of Prompt object.
 - `void setOnError(callback)` where callback takes argument of Prompt object.
 - `void setOnRetry(callback)` where callback takes argument of Prompt object.
 - `void setOnCheckpoint(callback)` where callback takes argument of Prompt object.

In the built `Model` object there are getters for values provided to the `ModelBuilder` but are made immutable in addition to `Prompt send(string message)`. Exception thrown on invalid parameter. Note that, no matter the tool choice option, no tool calls are interpreted. For that, the agent layer is required.

The `Prompt` object has `cancel()`, `getChatId(): int`, `getUserMessage(): str`, and `getCompleteResponse(): Promise<str>`.

To support testing, we should also add a `setTransportStrategy(strategy)` where `strategy` is an object with a single method `Promise<string> send(url, message, method)` where all three parameters are strings. We should make a `FetchTransportStrategy` that provides a default implementation.

### Agent
We continue with a class that runs the actual agent loop. This takes a model with additional safeguards. Note that the `kalkerTool` example is defined in the next section.

```javascript
import {AgentBuilder} from "./gai.js";

const agentBuilder = new AgentBuilder();
agentBuilder.setModel(model);
agentBuilder.addTool(kalkerTool);
agentBuilder.send("What is 5 + 5?");
```

Note that tools would be required for interacting with a workspace of files or public internet and is project specific. The agent builder also has:

 - `setTurnMaxTools(count)` where count is a positive integer of max tool calls allowed in a turn. If a non-positive integer, an exception is thrown. This maximum can be removed via `clearTurnMaxTools()`. Default is no max.
 - `setAutoApprove(flag)` (default is true) where flag is true or false. False means that `onToolProposal` will be called and user will need to respond to requests before the turn can condtinue.

Callbacks can also optionally be added for UI:

 - `setOnThinkingStart(callback)` where callback takes argument of Turn object.
 - `setOnThinkingEnd(callback)` where callback takes argument of Turn object.
 - `setOnReasoning(callback)` where callback takes argument of Turn object.
 - `setOnToolProposal(callback)` which has `Turn` and `ToolRequest` as arguments where `ToolRequest` has an `approve` and `deny` mehtod. Not called on auto-approve.
 - `setOnToolExecuting(callback)` which has `Turn` and `ToolRequest` as arguments.
 - `setOnToolResults` where callback takes argument of Turn object.
 - `setOnResponse(callback)` where callback takes argument of Turn object.
 - `setOnError(callback)` where callback takes argument of Turn object.
 - `setOnRetry(callback)` where callback takes argument of Turn object.
 - `setOnCheckpoint(callback)` where callback takes argument of Turn object.

The resulting `Agent` model has getters for these values made immutable in addition to `Turn send(string message)`.

The `Turn` object has `cancel()`, `getChatId(): int`, `getUserMessage(): str`, `getResponses(): [TurnResponse]`, and `getCompleteLog(): Promise<[TurnResponse]>`. 

The `TurnResponse` object has `getType(): str` (either "reasoning", "chat", "toolCall") and `getPayload(): str`.

### Tool
Tools are available to `Agent` objects and have to be registered in order for the harness to make them visible to the model (`agentBuilder.addTool`).

Here is an example creating the [Kalker](https://kalker.xyz) tool seen in the agent section:

```javascript
import {ToolBuilder} from "./gai.js";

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
      result: out
  });
}):

kalkerBuilder.setOnError((err) => JSON.stringify({
    success: false,
    error: `Calculation failed: ${err.message}`
});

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
A starter `README.md`, `CONTRIBUTING.md`, `DEVELOPING.md` should be written. Then, a basic testing harness should be set up with grunt (see `kigali-sim/editor`) along with github actions (see `kigali-sim/.github`). These should be created from the example set forward by Kigali Sim and following its style. However, this project will be JS only. For this first component, let's just have a simple test that does an `assert.ok(true)` so that we can ensure the tests are working. Finally, copy `LICENSE.md` from Kigali Sim.

Guidance on adapting Kigali Sim files (err on the side of copying and tweaking):

 - **pnpm**: Favor pnpm over npm everywhere (docs, scripts, CI, `packageManager` field in `package.json`, `pnpm-lock.yaml`) as seen in Kigali Sim.
 - **README.md**: Overwrite the existing stub with a starter README in Kigali Sim's style covering the objective (see Objective above), a pointer to `spec.md`, and links to `DEVELOPING.md` / `CONTRIBUTING.md`.
 - **CONTRIBUTING.md**: Copy, then remove Java / engine / WASM / TeaVM / ANTLR / QubecTalk / Monte Carlo / BigDecimal content, Kigali Sim specific text (Article 5, Kigali Amendment), and the "Terminology" and "Design Choices" items that do not apply. Keep ECMAScript style guidelines (Google JS style, 2-space indent, double quotes, 100 character lines, trailing commas, JSDoc, QUnit), the pnpm-not-npm guidance, the generative AI section (with the Claude co-author guidance), procedure, accessibility and parting thoughts. Replace the Design Choices with those from this spec (vanilla JS with no required npm / transpilation for consumers, no CDNs, privacy / in-browser only, immutability via builders). Update repository URLs to `SchmidtDSE/gai`.
 - **DEVELOPING.md**: Copy, then reduce to a JS-only guide: Node.js and pnpm setup, `pnpm install`, `pnpm exec grunt` for tests, `pnpm exec eslint` for style. Remove all Java, Gradle, WASM, webpack, paper, docs-guide and dev container sections that do not exist in this project.
 - **LICENSE.md**: Copy verbatim (BSD-3-Clause, DSE copyright).
 - **Grunt**: Adapt `kigali-sim/editor/gruntfile.js` (connect + qunit with sandbox fallback and Chromium detection) but drop the examples copy / cleanup tasks. Tests live in `test/` with a `test/test.html` QUnit page loading ES modules from `js/`. `package.json` only needs grunt, grunt-contrib-connect, grunt-contrib-qunit, puppeteer, eslint, eslint-config-google, and jsdoc (the last used in Component 9) with no webpack or babel. Also copy `pnpm-workspace.yaml` overrides only where they apply to the dependencies used.
 - **Lint**: Copy the ESLint config from Kigali Sim's editor.
 - **GitHub Actions**: Adapt `kigali-sim/.github/workflows/build.yaml` keeping only the ECMAScript lint and `pnpm exec grunt` test jobs (including the pinned action SHAs and Chromium install). Drop Java, paper, deploy and sshpass steps.
 - **Not copied**: `CODE_OF_CONDUCT.md` is not copied in this component. Remove CONTRIBUTING.md links to it or leave them out.


### Component 2: Model minimum
Only the minimal code required to complete the Model section's example should be built with the exception that we will also add `setTransportStrategy` to support testing. Though other tests may be added, a test should be created that ensures that the example code runs with a mocked transport strategy. See `### Model` in this document.

### Component 3: Model complete
The rest of the Model section of this specification should be built out with the other methods added that were not included in the example code. See `### Model` in this document.

### Component 4: Agent minimum
Only the minimal code required to complete the Agent section's example should be built except that we should not add the Kalker tool in this step. To support testing, a mock `Model` should be created. See `### Agent` in this document. Though other tests may be added, a test should be created that ensures that the example code runs with a mocked model.

### Component 5: Tool minimum
Only the minimal code required to complete the Tool section's example should be built. See `### Tool` in this document. Additionally, an additional test should be added that uses an `Agent` with Kalker using a mock `Model` to add test coverage for the example in the `### Agent` section. Though other tests may be added, a test should be created that ensures that the example code runs with a mocked agent.

### Component 6: Agent complete
The rest of the Agent section of this specification should be built out with the other methods added that were not included in the example code. See `### Agent` in this document.

### Component 7: Tool complete
The rest of the Tool section of this specification should be built out with the other methods added that were not included in the example code. See `### Tool` in this document.

### Component 8: MCP
The MCP section of this specification should be completed with the example code from the MCP section included in a test with a mocked tranport strategy in `McpClient` and a corresponding setter in `McpClientBuilder`. However, this test example should also include use of the built `queryTool` object.

### Component 9: Documentation
The github actions should also include steps to build the JSDoc documentation as HTML and include as a build artifact. Additionally, the contents from this specification should be used to build out an `quickstart.md`. Then, let's use [Comrak](https://comrak.ee) to have this converted to `quickstart.html` saved to a build artifact. Finally, let's have a build step pull both the JSDoc and the `quickstart.html` and post both to github pages.
