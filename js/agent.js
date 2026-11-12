/**
 * An agent which sends user messages to a model and records the outcome as a Turn.
 *
 * @license BSD, see LICENSE.md.
 */

import {chatIdCounter} from "./prompt.js";
import {Turn, TurnState, TurnResponse, TurnResponseType} from "./turn.js";
import {requireModel, requireNonEmptyString} from "./validation.js";

/**
 * Immutable outcome of one model call made for a turn.
 *
 * On success the error is null. On failure the prompt and content may be null.
 */
class AgentTurnResponse {
  /**
   * Create a new outcome.
   *
   * @param {Prompt|null} prompt Prompt returned by the model or null if sending threw.
   * @param {string|null} content Complete response text or null on failure.
   * @param {*} error What the call threw or null on success.
   */
  constructor(prompt, content, error) {
    const self = this;
    /** @private {Prompt|null} Prompt returned by the model. */
    self._prompt = prompt;
    /** @private {string|null} Complete response text. */
    self._content = content;
    /** @private {*} What the call threw or null. */
    self._error = error;
    Object.freeze(self);
  }

  /**
   * Get the prompt returned by the model.
   *
   * @return {Prompt|null} The prompt or null if sending threw.
   */
  getPrompt() {
    const self = this;
    return self._prompt;
  }

  /**
   * Get the complete response text.
   *
   * @return {string|null} The content or null on failure.
   */
  getContent() {
    const self = this;
    return self._content;
  }

  /**
   * Get what the call threw.
   *
   * @return {*} The error or null on success.
   */
  getError() {
    const self = this;
    return self._error;
  }
}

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
    const agentTurnResponse = await self._executeTurn(message);
    self._resolveState(state, agentTurnResponse);
  }

  /**
   * Send a message to the model and capture the outcome without throwing.
   *
   * @private
   * @param {string} message The user message.
   * @return {AgentTurnResponse} The prompt, content and error where error is null on success.
   */
  async _executeTurn(message) {
    const self = this;

    let prompt = null;
    let content = null;
    let error = null;
    try {
      prompt = self._model.sendMessage(message);
      content = await prompt.getCompleteResponse();
    } catch (e) {
      error = e;
    }

    return new AgentTurnResponse(prompt, content, error);
  }

  /**
   * Record the outcome of a model call on a turn state and settle it.
   *
   * @private
   * @param {TurnState} state State to update and settle.
   * @param {AgentTurnResponse} agentTurnResponse Outcome of the model call.
   */
  _resolveState(state, agentTurnResponse) {
    const self = this;

    const add = (type, payload) => state.addResponse(new TurnResponse(type, payload));

    if (agentTurnResponse.getError() === null) {
      const reasoning = agentTurnResponse.getPrompt().getReasoning();
      if (reasoning !== null) {
        add(TurnResponseType.REASONING, reasoning);
      }
      add(TurnResponseType.CHAT, agentTurnResponse.getContent());
      state.resolve();
    } else {
      state.reject(agentTurnResponse.getError());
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
    } else {
      return new Agent(self);
    }
  }
}

export {Agent, AgentBuilder, AgentTurnResponse};
