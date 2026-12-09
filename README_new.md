# Gai
Globally embeddable AI harness.

TODO: Make this the new README.md without the interactive elements described here.
TODO: Make this a landing.html deployed to github pages that has the interactive elements described here. That will be a single "elevator" page but use styling similar to https://schmidtdse.github.io/glen-website/
TODO: If needed, use the kagi command to web search to learn more about how to do something.

## Purpose
Based on [GLEN](https://schmidtdse.github.io/glen/), this JS microlibrary offers a generalized AI harness running fully in browser. Gai lets you add a large language model (LLMs) behind an OpenAI API compatible endpoint to any webpage, letting the user's browser connect to AI directly without any other software install or involving your own servers.

Supporting tool calls and MCP, here are some things you can build with Gai:

 - Embedded chatbot helping users navigate and understand documentation.
 - AI assistant for using browser-based tools.
 - LLM user support to fill out forms or complete online worklows.
 - Intelligent processing of user files while keeping those files on the user's machine.

All you need is static hosting.

## Setup
Gai can be added a few different ways. TODO: Describe them based on repo outputs.

TODO: A dropdown which let's user select `gai.min.js` or `gai.iife.min.js`. This should be on left side and then on right side is preview that has one of the two depending on which is selected...

```
<script type="module">
  import {ModelBuilder} from "./gai.min.js";
  const modelBuilder = new ModelBuilder();
</script>
```

```
<script src="gai.iife.min.js"></script>
<script>
  const modelBuilder = new gai.ModelBuilder();
</script>
```

TODO: In all snippets below, the import may need to change.

## Usage
This full sequenced guide shows how to get get Gai working for you. If you want to use the demos, enter your credentials below. They will be used for local JS running in your browser (they wont be sent back to the Gai team, inspect the page!).

TODO: Form with endpoint and API key input boxes followed by an input box for model for which we should default to `thinkingmachines/inkling-2-small`. There should be a button at the bottom for enable demos.

We recommend downloading these from our GitHub pages at the following URLs instead of using it as a CDN:

TODO: Bulleted list of two download locations.

### Adding chat
We can start by creating a Model which can only talk but can't use tools.

```javascript
import {ModelBuilder} from "./gai.min.js";

const modelBuilder = new ModelBuilder();
modelBuilder.setEndpoint("https://openrouter.ai/api/v1");
modelBuilder.setApiKey("sk-or-...");
modelBuilder.setModelName("thinkingmachines/inkling-2-small");

const model = modelBuilder.build();

const responsePromise = model.sendMessage("Howdy!");
```

TODO: On the left side should be a prism code highlighted snippet and on the right should be a demo where the user can send messages to a model and see replies. If the user has not clicked enable demos button, it should be a message saying click enable demos above. For mobile, this should be snippet on top and demo on bottom.

Quite a few options are available for configuring how the model works which can be carried over to tool use later as well.

TODO: Create a `<details>` tab with summary of "More info about model and model builder" that uses the spec and source to describe methods like `setOnThinkingStart` and `setTemperature`.

### Creating a tool
In addition to chatting, we can build tools for our AI to use. We will use [Kalker](https://kalker.xyz) which helps our LLM perform calculations. We will do this by building upon our prior model that we created in the prior step.

First, we specify how the tool can be used. In this case there is just a single property in the parameters passed to Kalker. It contains the expression to be evaluated.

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

Next, we can register the tool using that set of parameters.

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

Note that this callback could execute any JS function.

### Creating an agent
Finally, giving our model access to tools makes it into an agent. 

```javascript
import {AgentBuilder} from "./gai.js";

const agentBuilder = new AgentBuilder();
agentBuilder.setModel(model);
agentBuilder.addTool(kalkerTool);
agentBuilder.send("What is 5 + 5? Please use Kalker.");
```

TODO: On the left side should be a prism code highlighted snippet and on the right should be a demo where the user can send messages to this agent and see replies. If the user has not clicked enable demos button, it should be a message saying click enable demos above. For mobile, this should be snippet on top and demo on bottom.

Note that, by default, actions are auto-approved. However, sometimes we want the user to confirm actions before they are taken. This can be specified through `setAutoApprove(false)`.

TODO: Create a `<details>` tab with summary of “More details about approval” and have `onToolProposal` and `setAutoApprove` described within the `details` with an example.

Like with the model, there are lots of options to customize how an agent works. These are largely done through the builder.

TODO: Create a `<details>` tab with summary of "More info about angent and agent builder" that uses the spec and source to describe methods like `setAutoApprove` and `setOnThinkingStart`.

## Building
Convinced? Interested in contributing to Gai or putting Gai into your own projects?

### Developing
Gai is pure JS in the [js directory](https://github.com/SchmidtDSE/gai/tree/main/js). See DEVELOPING.md and CONTRIBUTING.md.

### Open Source
Uses open source:

 - esbuild under the license.
 - eslint under the 
 - Grunt under the license.
 - Grunt connect (license) and qunit (license) contribs
 - QUnit under the license.
 - JSDoc under the license.
 - Puppeteer under the license.

Some build scripts use pnpm.

### License
TODO: Insert information about license. See https://raw.githubusercontent.com/SchmidtDSE/kigali-sim/refs/heads/main/README.md as example.
