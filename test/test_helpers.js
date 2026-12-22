/**
 * Shared helpers for Model tests.
 *
 * @license BSD, see LICENSE.md.
 */

import {
  AgentBuilder,
  ModelBuilder,
  ToolBuilder,
  ToolCall,
  ToolObjectParamsBuilder,
  TransportResponse,
} from "gai";
import {Optional, makeEmpty, makeOptionalOf} from "../js/support.js";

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
 * @param {string=} body The response body, set as the body property if given.
 * @return {Error} Error with status, and body if given.
 */
function makeHttpError(status, body) {
  const error = new Error("LLM API error (" + status + ")");
  error.status = status;
  if (body !== undefined) {
    error.body = body;
  }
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
 * Create an error like the one a cancelled request rejects with.
 *
 * @return {Error} Error named AbortError.
 */
function makeAbortError() {
  const error = new Error("cancelled");
  error.name = "AbortError";
  return error;
}

/**
 * Create a mock model which consumes replies in order and records what it receives.
 *
 * Not a Model subclass: it only has the surface Agent uses. A reply may also have
 * `retries: n` (calls the fourth argument n times before the response settles), `hold: true`
 * (the response stays pending until the model's `release()` and rejects with an AbortError if the
 * prompt is cancelled) and `ignoreCancel: true` (a held response which keeps waiting after
 * cancel).
 *
 * @example
 * const model = makeMockModel([
 *   {toolCalls: [{id: "call_1", name: "calculate", arguments: {expression: "5 + 5"}}]},
 *   {content: "5 + 5 = 10", reasoning: "Add."},
 * ]);
 *
 * @param {Array<{content: (string|undefined), reasoning: (string|undefined),
 *     toolCalls: (Array<Object>|undefined), retries: (number|undefined),
 *     hold: (boolean|undefined), ignoreCancel: (boolean|undefined)}|Error>} replies Replies in
 *     order (the last repeats). An Error makes the response reject. Tool call arguments are an
 *     object or a raw string.
 * @return {Object} Model with sendMessage and _sendConversation, a calls array of the last
 *     user message of each call, a conversations array of {messages, tools, toolChoice, onRetry},
 *     a toolChoices array, cancelCount (prompts cancelled), release() and the history surface
 *     of a Model (history kept empty and disabled).
 */
function makeMockModel(replies) {
  const calls = [];
  const conversations = [];
  const toolChoices = [];
  const releases = [];

  const model = {
    calls: calls,
    conversations: conversations,
    toolChoices: toolChoices,
    cancelCount: 0,
    ...makeHistorySurface(),
    release: () => releases.splice(0).forEach((x) => x()),
    _sendConversation: (messages, tools, toolChoice, onRetry) => {
      conversations.push({
        messages: JSON.parse(JSON.stringify(messages)),
        tools: tools,
        toolChoice: toolChoice.getValueOrDefault(null),
        onRetry: onRetry,
      });
      toolChoices.push(toolChoice.getValueOrDefault(null));
      const users = messages.filter((x) => x.role === "user");
      const message = users[users.length - 1].content;
      calls.push(message);

      const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
      const failed = reply instanceof Error;
      const getReasoning = () => {
        if (failed || !reply.reasoning) {
          return makeEmpty();
        } else {
          return makeOptionalOf(reply.reasoning);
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
      const getFinishReason = () =>
        makeOptionalOf(reply.finishReason === undefined ? "stop" : reply.finishReason);

      let cancelled = false;
      let retryCount = 0;
      let abortHeld = null;
      const prompt = {
        getChatId: () => calls.length,
        getUserMessage: () => message,
        getCompleteResponse: () => promise,
        getReasoning: getReasoning,
        getToolCalls: getToolCalls,
        getError: () => failed ? makeOptionalOf(reply) : makeEmpty(),
        getRetryCount: () => retryCount,
        getFinishReason: getFinishReason,
        isCancelled: () => cancelled,
        cancel: () => {
          cancelled = true;
          model.cancelCount += 1;
          if (abortHeld !== null && !reply.ignoreCancel) {
            abortHeld(makeAbortError());
          }
        },
      };

      const run = async () => {
        for (let i = 0; i < (reply.retries || 0); i++) {
          await Promise.resolve();
          retryCount += 1;
          if (onRetry.getIsPresent()) {
            onRetry.getValue()(prompt);
          }
        }
        if (reply.hold) {
          await new Promise((resolve, reject) => {
            releases.push(resolve);
            abortHeld = reject;
          });
        }
        if (failed) {
          throw reply;
        } else {
          return getContent();
        }
      };
      const promise = run();
      promise.catch(() => {});
      return prompt;
    },
    sendMessage: (message) =>
      model._sendConversation([{role: "user", content: message}], [], makeEmpty()),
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
 * The no-op history surface of a Model, for ad hoc fake models.
 *
 * @return {Object} History methods which report history as disabled and empty.
 */
function makeHistorySurface() {
  return {
    getHistory: () => [],
    clearHistory: () => {},
    getHistoryEnabled: () => false,
    getHistoryIncludeReasoning: () => false,
    getHistoryIncludeFailedTurns: () => false,
    getMaxHistoryMessages: () => null,
  };
}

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
 * Make a tool which records its arguments and returns "done".
 *
 * @param {string} name Tool name.
 * @param {Array<Object>} seen Array receiving each call's arguments.
 * @return {Tool} The tool.
 */
function makeRecordingTool(name, seen) {
  const builder = new ToolBuilder();
  builder.setName(name);
  builder.setDescription("Records calls.");
  builder.setExecute(async (args) => {
    seen.push(args);
    return "done";
  });
  return builder.build();
}

/**
 * Make a tool which waits to be released and records when it started and finished. It ignores
 * its abort signal, so it only ends when released.
 *
 * @example
 * const releases = [];
 * const tool = makeSlowTool("slow", [], releases, []);
 * releases.forEach((x) => x());
 *
 * @param {string} name Tool name.
 * @param {Array<string>} seen Array receiving "name:start" and "name:end".
 * @param {Array<function(): void>} releases Array receiving the function which finishes the tool.
 * @param {Array<AbortSignal>} signals Array receiving the signal given to each run.
 * @return {Tool} The tool.
 */
function makeSlowTool(name, seen, releases, signals) {
  const builder = new ToolBuilder();
  builder.setName(name);
  builder.setDescription("Waits for release.");
  builder.setExecute(async (args, signal) => {
    seen.push(name + ":start");
    signals.push(signal);
    await new Promise((resolve) => releases.push(resolve));
    seen.push(name + ":end");
    return "slow done";
  });
  return builder.build();
}

/**
 * Make a reply which asks for tools.
 *
 * @example
 * const reply = makeAsk([["a", {n: 1}], ["b", {n: 2}]]);
 *
 * @param {Array<Array>} calls Pairs of tool name and arguments, numbered call_1, call_2 and so on.
 * @return {Object} Mock model reply with toolCalls.
 */
function makeAsk(calls) {
  return {toolCalls: calls.map((x, index) => ({
    id: "call_" + (index + 1),
    name: x[0],
    arguments: x[1],
  }))};
}

/** Names of the agent callbacks, which are also the names of the events recorded. */
const AGENT_CALLBACK_NAMES = Object.freeze([
  "ThinkingStart",
  "ThinkingEnd",
  "Reasoning",
  "ToolProposal",
  "ToolExecuting",
  "ToolResults",
  "Response",
  "Error",
  "Retry",
  "Checkpoint",
]);

/**
 * Create callbacks which push "name" or "name:toolName" into one shared events array.
 *
 * @example
 * const recorder = makeEventRecorder();
 * recorder.apply(agentBuilder);
 * await agent.send("hi").getCompleteLog();
 * recorder.events;  // ["thinkingStart", "thinkingEnd", "response"]
 *
 * @return {Object} Recorder with events, turns (the Turn argument of each event), requests (the
 *     ToolRequest of each event which has one), callbacks (by event name) and apply(builder).
 */
function makeEventRecorder() {
  const events = [];
  const turns = [];
  const requests = [];
  const callbacks = {};

  AGENT_CALLBACK_NAMES.forEach((name) => {
    const eventName = name.charAt(0).toLowerCase() + name.slice(1);
    callbacks[eventName] = (turn, request) => {
      turns.push(turn);
      if (request === undefined) {
        events.push(eventName);
      } else {
        requests.push(request);
        events.push(eventName + ":" + request.getName());
      }
    };
  });

  const apply = (builder) => {
    AGENT_CALLBACK_NAMES.forEach((name) => {
      const eventName = name.charAt(0).toLowerCase() + name.slice(1);
      builder["setOn" + name](callbacks[eventName]);
    });
  };

  return {events, turns, requests, callbacks, apply};
}

/**
 * Build an agent with every callback recording to an event recorder.
 *
 * @example
 * const {agent, events} = makeEventAgent(model, [makeKalkerTool()], (b) => b.setTurnMaxTools(3));
 *
 * @param {Object} model Model or mock model.
 * @param {Array<Tool>} tools Tools to add.
 * @param {function(AgentBuilder): void=} configure Optional builder configuration, run after the
 *     recorder is attached so it can replace callbacks.
 * @return {Object} The recorder fields (events, turns, requests, callbacks) plus the built agent.
 */
function makeEventAgent(model, tools, configure) {
  const recorder = makeEventRecorder();
  const builder = new AgentBuilder();
  builder.setModel(model);
  tools.forEach((x) => builder.addTool(x));
  recorder.apply(builder);
  if (configure) {
    configure(builder);
  }
  return {...recorder, agent: builder.build()};
}

/**
 * Make a JSON response to an MCP request.
 *
 * @example
 * const response = makeJsonResponse(call.request.id, {tools: []});
 *
 * @param {number} id The id of the request answered.
 * @param {Object} result The result member.
 * @param {Object<string, string>=} headers Extra response headers.
 * @return {TransportResponse} A 200 response with a JSON body.
 */
function makeJsonResponse(id, result, headers) {
  const body = JSON.stringify({jsonrpc: "2.0", id: id, result: result});
  return new TransportResponse(
    200,
    {"Content-Type": "application/json", ...(headers || {})},
    body,
  );
}

/**
 * Make an event stream response to an MCP request, with an empty priming event, a progress
 * notification and a comment before the response.
 *
 * @param {number} id The id of the request answered.
 * @param {Object} result The result member.
 * @return {TransportResponse} A 200 response with a text/event-stream body.
 */
function makeSseResponse(id, result) {
  const progress = {jsonrpc: "2.0", method: "notifications/progress", params: {progress: 1}};
  const answer = {jsonrpc: "2.0", id: id, result: result};
  const body = [
    "id: 0\ndata:\n",
    ": keep alive\n",
    "data: " + JSON.stringify(progress) + "\n",
    "data: " + JSON.stringify(answer) + "\n",
  ].join("\n");
  return new TransportResponse(200, {"Content-Type": "text/event-stream"}, body);
}

/**
 * Make a JSON response to an MCP request holding a JSON-RPC error.
 *
 * @param {number} id The id of the request answered.
 * @param {number} code The JSON-RPC error code.
 * @param {string} message The error message.
 * @param {Object=} data Error data.
 * @return {TransportResponse} A 200 response with a JSON body.
 */
function makeRpcErrorResponse(id, code, message, data) {
  const error = {code: code, message: message, data: data};
  const body = JSON.stringify({jsonrpc: "2.0", id: id, error: error});
  return new TransportResponse(200, {"Content-Type": "application/json"}, body);
}

/**
 * Make an MCP handler which answers initialize.
 *
 * @example
 * const mock = makeMcpMock({initialize: makeInitializeReply("session-1")});
 *
 * @param {string=} sessionId Value of the Mcp-Session-Id header, left out if not given.
 * @param {string=} version Protocol version chosen, 2025-11-25 by default.
 * @return {function(Object): TransportResponse} Handler for makeMcpMock.
 */
function makeInitializeReply(sessionId, version) {
  return (call) => {
    const result = {
      protocolVersion: version === undefined ? "2025-11-25" : version,
      capabilities: {tools: {}},
      serverInfo: {name: "mock", version: "1"},
    };
    const headers = sessionId === undefined ? {} : {"Mcp-Session-Id": sessionId};
    return makeJsonResponse(call.request.id, result, headers);
  };
}

/**
 * Make the result of a tools/call holding one text item.
 *
 * @param {string} text The text.
 * @param {boolean=} isError Set isError on the result.
 * @return {Object} The result member.
 */
function makeToolResult(text, isError) {
  return {content: [{type: "text", text: text}], isError: isError === true};
}

/**
 * Create a mock MCP transport which records calls and runs one handler per JSON-RPC method.
 *
 * A handler gets the call ({url, message, method, headers, signal, request, key} where request is
 * the parsed JSON-RPC message or null for DELETE and key is the JSON-RPC method or "DELETE")
 * and returns a TransportResponse or any other value, which becomes the result of a JSON
 * response. Notifications without a handler get a 202 and DELETE without a handler a 200. A
 * handler may throw or reject, for example with makeHttpError.
 *
 * @example
 * const mock = makeMcpMock({
 *   "initialize": makeInitializeReply("session-1"),
 *   "tools/call": () => makeToolResult("rows"),
 * });
 *
 * @param {Object<string, function(Object): *>} handlers Handlers by JSON-RPC method.
 * @return {Object} Strategy with sendWithResponse and a calls array.
 */
function makeMcpMock(handlers) {
  const calls = [];
  return {
    calls: calls,
    sendWithResponse: async (url, message, method, headers, signal) => {
      const request = method === "DELETE" ? null : JSON.parse(message);
      const key = request === null ? "DELETE" : request.method;
      const call = {url, message, method, headers, signal, request, key};
      calls.push(call);

      const handler = handlers[key];
      const isNotification = request !== null && request.id === undefined;
      if (handler === undefined && isNotification) {
        return new TransportResponse(202, {}, "");
      } else if (handler === undefined && request === null) {
        return new TransportResponse(200, {}, "");
      } else if (handler === undefined) {
        throw new Error("No handler for " + key);
      }

      const reply = await handler(call);
      if (reply instanceof TransportResponse) {
        return reply;
      } else {
        return makeJsonResponse(request.id, reply);
      }
    },
  };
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
  AGENT_CALLBACK_NAMES,
  KALKER_DESCRIPTION,
  EXPRESSION_DESCRIPTION,
  kalker,
  makeKalkerTool,
  makeToolCallBody,
  makeAbortError,
  makeBody,
  makeEventAgent,
  makeEventRecorder,
  makeHistorySurface,
  makeHttpError,
  makeInitializeReply,
  makeJsonResponse,
  makeMcpMock,
  makeMock,
  makeMockModel,
  makeRpcErrorResponse,
  makeSseResponse,
  makeToolResult,
  makeAsk,
  makeRecordingTool,
  makeSlowTool,
  makeFakeTimer,
  makeModel,
  getRejection,
  tick,
};
