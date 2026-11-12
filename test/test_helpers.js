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

export {makeBody, makeHttpError, makeMock, makeFakeTimer, makeModel, getRejection, tick};
