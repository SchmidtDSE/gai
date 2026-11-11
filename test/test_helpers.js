/**
 * Shared helpers for Model tests.
 *
 * @license BSD, see LICENSE.md.
 */

import {ModelBuilder} from "gai";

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
  const list = typeof handlers === "string" ? [async () => handlers] : handlers;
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
 * Create a mock model which consumes replies in order and records messages.
 *
 * Not a Model subclass: it only has the surface Agent uses.
 *
 * @example
 * const model = makeMockModel([{content: "5 + 5 = 10", reasoning: "Add."}]);
 *
 * @param {Array<{content: string, reasoning: (string|undefined)}|Error>} replies Replies in
 *     order (the last repeats). An Error makes the response reject.
 * @return {Object} Model with sendMessage and a calls array of messages received.
 */
function makeMockModel(replies) {
  const calls = [];
  return {
    calls: calls,
    sendMessage: (message) => {
      calls.push(message);
      const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
      const failed = reply instanceof Error;
      const promise = failed ? Promise.reject(reply) : Promise.resolve(reply.content);
      promise.catch(() => {});
      return {
        getChatId: () => calls.length,
        getUserMessage: () => message,
        getCompleteResponse: () => promise,
        getReasoning: () => (failed || !reply.reasoning) ? null : reply.reasoning,
        getError: () => failed ? reply : null,
        getRetryCount: () => 0,
        isCancelled: () => false,
        cancel: () => {},
      };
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
  try {
    await promise;
    return null;
  } catch (e) {
    return e;
  }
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
  makeBody,
  makeHttpError,
  makeMock,
  makeMockModel,
  makeFakeTimer,
  makeModel,
  getRejection,
  tick,
};
