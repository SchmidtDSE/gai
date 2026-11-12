/**
 * Shared helpers for Model tests.
 *
 * @license BSD, see LICENSE.md.
 */

import {ModelBuilder, ToolBuilder, ToolCall, ToolObjectParamsBuilder} from "gai";

/**
 * Create a canned OpenAI style response body.
 *
 * @param {string} content Message content.
 * @param {Object=} extra Extra message fields like reasoning.
 * @return {string} JSON string.
 */
function makeBody(content, extra) {
  const message = {role: "assistant", content: content, ...(extra || {})};
  return JSON.stringify({choices: [{message: message}]});
}

/**
 * Create an error like the one FetchTransportStrategy throws for HTTP failures.
 *
 * @param {number} status HTTP status.
 * @return {Error} Error with status.
 */
function makeHttpError(status) {
  const error = new Error("LLM API error (" + status + ")");
  error.status = status;
  return error;
}

/**
 * Create a mock transport which records calls and runs one handler per call.
 *
 * @param {Array<function(Object): Promise<string>>|string} handlers Handlers called in order
 *     (the last repeats), or a raw body to always resolve.
 * @return {Object} Strategy with a calls array.
 */
function makeMock(handlers) {
  const calls = [];
  let list = handlers;
  if (typeof handlers === "string") {
    list = [async () => handlers];
  }
  return {
    calls: calls,
    send: (url, message, method, headers, signal) => {
      const call = {url, message, method, headers, signal};
      calls.push(call);
      return list[Math.min(calls.length - 1, list.length - 1)](call);
    },
  };
}

/**
 * Create a canned OpenAI style response body in which the model requests tools.
 *
 * @example
 * const body = makeToolCallBody([{id: "call_1", name: "calculate", arguments: {expression: "1"}}]);
 *
 * @param {Array<{id: string, name: string, arguments: (Object|string)}>} toolCalls Calls to
 *     request, with arguments as an object (written out as JSON) or a raw string.
 * @param {(string|null)=} content Message content, null by default.
 * @param {Object=} extra Extra message fields like reasoning.
 * @return {string} JSON string.
 */
function makeToolCallBody(toolCalls, content, extra) {
  const getArguments = (x) => {
    if (typeof x.arguments === "string") {
      return x.arguments;
    } else {
      return JSON.stringify(x.arguments);
    }
  };
  const message = {
    role: "assistant",
    content: content === undefined ? null : content,
    tool_calls: toolCalls.map((x) => ({
      id: x.id,
      type: "function",
      function: {name: x.name, arguments: getArguments(x)},
    })),
    ...(extra || {}),
  };
  return JSON.stringify({choices: [{message: message, finish_reason: "tool_calls"}]});
}

/**
 * Create a mock model which consumes replies in order and records what it receives.
 *
 * Not a Model subclass: it only has the surface Agent uses.
 *
 * @example
 * const model = makeMockModel([
 *   {toolCalls: [{id: "call_1", name: "calculate", arguments: {expression: "5 + 5"}}]},
 *   {content: "5 + 5 = 10", reasoning: "Add."},
 * ]);
 *
 * @param {Array<{content: (string|undefined), reasoning: (string|undefined),
 *     toolCalls: (Array<Object>|undefined)}|Error>} replies Replies in order (the last
 *     repeats). An Error makes the response reject. Tool call arguments are an object or a
 *     raw string.
 * @return {Object} Model with sendMessage and _sendConversation, a calls array of the last
 *     user message of each call and a conversations array of {messages, tools, toolChoice}.
 */
function makeMockModel(replies) {
  const calls = [];
  const conversations = [];

  const model = {
    calls: calls,
    conversations: conversations,
    _sendConversation: (messages, tools, toolChoice) => {
      conversations.push({
        messages: JSON.parse(JSON.stringify(messages)),
        tools: tools,
        toolChoice: toolChoice,
      });
      const users = messages.filter((x) => x.role === "user");
      const message = users[users.length - 1].content;
      calls.push(message);

      const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
      const failed = reply instanceof Error;
      const getReasoning = () => {
        if (failed || !reply.reasoning) {
          return null;
        } else {
          return reply.reasoning;
        }
      };
      const getToolCalls = () => {
        if (failed || !reply.toolCalls) {
          return [];
        } else {
          return reply.toolCalls.map((x) => new ToolCall(
            x.id,
            x.name,
            typeof x.arguments === "string" ? x.arguments : JSON.stringify(x.arguments),
          ));
        }
      };
      const getContent = () => reply.content === undefined ? "" : reply.content;
      const promise = failed ? Promise.reject(reply) : Promise.resolve(getContent());
      promise.catch(() => {});
      return {
        getChatId: () => calls.length,
        getUserMessage: () => message,
        getCompleteResponse: () => promise,
        getReasoning: getReasoning,
        getToolCalls: getToolCalls,
        getError: () => failed ? reply : null,
        getRetryCount: () => 0,
        isCancelled: () => false,
        cancel: () => {},
      };
    },
    sendMessage: (message) => model._sendConversation([{role: "user", content: message}], [], null),
  };
  return model;
}

/** Description of the test Kalker tool. */
const KALKER_DESCRIPTION = "Evaluate a math expression such as 5 + 5.";

/** Description of the expression argument of the test Kalker tool. */
const EXPRESSION_DESCRIPTION = "The expression to evaluate, like 5 + 5.";

/**
 * Test-only stand in for the Kalker calculator which handles one binary operation.
 *
 * @example
 * await kalker.evaluate("5 + 5");  // 10
 */
const kalker = {
  evaluate: async (expression) => {
    const match = /^\s*(-?\d+(?:\.\d+)?)\s*([+\-*/])\s*(-?\d+(?:\.\d+)?)\s*$/.exec(expression);
    if (match === null) {
      throw new Error("Could not parse expression");
    }
    const left = Number(match[1]);
    const right = Number(match[3]);
    if (match[2] === "+") {
      return left + right;
    } else if (match[2] === "-") {
      return left - right;
    } else if (match[2] === "*") {
      return left * right;
    } else if (right === 0) {
      throw new Error("Division by zero");
    } else {
      return left / right;
    }
  },
};

/**
 * Build the Kalker tool exactly as in the spec's Tool section.
 *
 * @example
 * const kalkerTool = makeKalkerTool();
 *
 * @return {Tool} The calculate tool.
 */
function makeKalkerTool() {
  const paramsBuilder = new ToolObjectParamsBuilder();
  paramsBuilder.addProperty(
    true, // Required
    "expression", // Name
    "string", // Type
    EXPRESSION_DESCRIPTION, // Full description
  );
  const kalkerParams = paramsBuilder.build();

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

  return kalkerBuilder.build();
}

/**
 * Create a fake timer which fires only when told to.
 *
 * @return {Object} Timer with set, clear, a timers array and fireAll.
 */
function makeFakeTimer() {
  const timers = [];
  return {
    timers: timers,
    set: (callback, millis) => {
      const timer = {callback, millis, cleared: false};
      timers.push(timer);
      return timer;
    },
    clear: (timer) => {
      timer.cleared = true;
    },
    fireAll: () => {
      timers.filter((x) => !x.cleared).forEach((x) => x.callback());
    },
  };
}

/**
 * Build a model with a mock transport.
 *
 * @param {Object} transport Mock transport.
 * @param {function(ModelBuilder): void=} configure Optional builder configuration.
 * @return {Model} Built model.
 */
function makeModel(transport, configure) {
  const builder = new ModelBuilder();
  builder.setTransportStrategy(transport);
  if (configure) {
    configure(builder);
  }
  return builder.build();
}

/**
 * Get the rejection of a promise.
 *
 * @param {Promise} promise The promise to check.
 * @return {Promise<Error|null>} The error or null if it resolved.
 */
async function getRejection(promise) {
  let rejection = null;
  try {
    await promise;
  } catch (e) {
    rejection = e;
  }
  return rejection;
}

/**
 * Wait for a few microtasks and a macrotask so queued work runs.
 *
 * @return {Promise<void>} Resolves after a macrotask.
 */
function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export {
  KALKER_DESCRIPTION,
  EXPRESSION_DESCRIPTION,
  kalker,
  makeKalkerTool,
  makeToolCallBody,
  makeBody,
  makeHttpError,
  makeMock,
  makeMockModel,
  makeFakeTimer,
  makeModel,
  getRejection,
  tick,
};
