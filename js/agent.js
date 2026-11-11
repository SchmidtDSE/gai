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
   * Create an agent from settings. Use AgentBuilder instead of calling this directly.
   *
   * @param {Object} settings Settings with a model.
   */
  constructor(settings) {
    const self = this;
    self._settings = Object.freeze({...settings});
    Object.freeze(self);
  }

  /**
   * Get the model this agent sends to.
   *
   * @return {Model} The model.
   */
  getModel() {
    const self = this;
    return self._settings.model;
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
    try {
      // Component 5 replaces this single model call with the tool loop.
      prompt = self._settings.model.sendMessage(message);
      content = await prompt.getCompleteResponse();
    } catch (error) {
      state.reject(error);
      return;
    }

    const reasoning = prompt.getReasoning();
    if (reasoning !== null) {
      add(TurnResponseType.REASONING, reasoning);
    }
    add(TurnResponseType.CHAT, content);
    state.resolve();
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
    self._settings = {model: null};
  }

  /**
   * Set the model the agent sends to.
   *
   * @param {Model} model A Model or any object with a sendMessage function.
   */
  setModel(model) {
    const self = this;
    requireModel(model);
    self._settings.model = model;
  }

  /**
   * Build the agent. Later changes to this builder do not affect it.
   *
   * @return {Agent} The new agent.
   */
  build() {
    const self = this;
    if (self._settings.model === null) {
      throw new Error("Model must be set.");
    }
    return new Agent(self._settings);
  }
}

export {Agent, AgentBuilder};
