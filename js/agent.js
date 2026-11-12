/**
 * An agent which sends user messages to a model and records the outcome as a Turn.
 *
 * @license BSD, see LICENSE.md.
 */

import {chatIdCounter} from "./prompt.js";
import {Turn, TurnState, TurnResponse, TurnResponseType} from "./turn.js";
import {requireModel, requireNonEmptyString} from "./validation.js";

/**
 * Immutable agent. Make one with AgentBuilder.
 *
 * Without tools, a send is a single model call. Each send is independent of earlier ones.
 */
class Agent {
  /**
   * Create an agent from a builder. Use AgentBuilder.build instead of calling this directly.
   *
   * Values are copied off the builder so later builder changes do not affect this agent.
   *
   * @param {AgentBuilder} builder Builder with a model set.
   */
  constructor(builder) {
    const self = this;
    /** @private {Model} Model this agent sends to. */
    self._model = builder.getModel();
    Object.freeze(self);
  }

  /**
   * Get the model this agent sends to.
   *
   * @return {Model} The model.
   */
  getModel() {
    const self = this;
    return self._model;
  }

  /**
   * Send a message. The work starts on the next microtask.
   *
   * @example
   * const turn = agent.send("What is 5 + 5?");
   * const log = await turn.getCompleteLog();
   *
   * @param {string} message Non-empty user message.
   * @return {Turn} Turn whose getCompleteLog resolves once the agent is done.
   */
  send(message) {
    const self = this;
    requireNonEmptyString(message, "Message");

    const state = new TurnState();
    const turn = new Turn(chatIdCounter.getNextChatId(), message, state);

    Promise.resolve()
      .then(() => self._run(state, message))
      .catch((error) => console.error("Gai internal error", error));

    return turn;
  }

  /**
   * Run a turn and settle its state.
   *
   * @private
   * @param {TurnState} state State to update and settle.
   * @param {string} message The user message.
   */
  async _run(state, message) {
    const self = this;

    const add = (type, payload) => state.addResponse(new TurnResponse(type, payload));

    let prompt = null;
    let content = null;
    let error = null;
    try {
      // Component 5 replaces this single model call with the tool loop.
      prompt = self._model.sendMessage(message);
      content = await prompt.getCompleteResponse();
    } catch (e) {
      error = e;
    }

    if (error === null) {
      const reasoning = prompt.getReasoning();
      if (reasoning !== null) {
        add(TurnResponseType.REASONING, reasoning);
      }
      add(TurnResponseType.CHAT, content);
      state.resolve();
    } else {
      state.reject(error);
    }
  }
}

/**
 * Builder for an immutable Agent.
 *
 * @example
 * const agentBuilder = new AgentBuilder();
 * agentBuilder.setModel(model);
 * const agent = agentBuilder.build();
 */
class AgentBuilder {
  /**
   * Create a builder with no model.
   */
  constructor() {
    const self = this;
    /** @private {Model|null} Model the agent sends to or null if unset. */
    self._model = null;
  }

  /**
   * Get the model the agent will send to.
   *
   * @return {Model|null} The model or null if not set.
   */
  getModel() {
    const self = this;
    return self._model;
  }

  /**
   * Set the model the agent sends to.
   *
   * @param {Model} model A Model or any object with a sendMessage function.
   */
  setModel(model) {
    const self = this;
    requireModel(model);
    self._model = model;
  }

  /**
   * Build the agent. Later changes to this builder do not affect it.
   *
   * @return {Agent} The new agent.
   */
  build() {
    const self = this;
    if (self._model === null) {
      throw new Error("Model must be set.");
    }
    return new Agent(self);
  }
}

export {Agent, AgentBuilder};
