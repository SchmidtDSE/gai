/**
 * An agent which sends user messages to a model and records the outcome as a Turn.
 *
 * @license BSD, see LICENSE.md.
 */

import {chatIdCounter} from "./prompt.js";
import {Turn, TurnState, TurnResponse, TurnResponseType} from "./turn.js";
import {
  isObject,
  requireModel,
  requireNonEmptyString,
  requireTool,
  tryParseJson,
} from "./validation.js";

/**
 * Built-in limits of an agent.
 *
 * MAX_ROUNDS is the most model calls one send makes. It is a fixed safety cap which stops a
 * model that keeps asking for tools.
 */
const AgentLimits = Object.freeze({MAX_ROUNDS: 25});

/**
 * Make the JSON the model sees when a tool call fails before the tool runs.
 *
 * @param {string} error Description of the failure.
 * @return {string} JSON text.
 */
function makeBuiltInError(error) {
  return JSON.stringify({success: false, error: error});
}

/**
 * Immutable outcome of one round of a turn: a model call and the tools it asked for.
 *
 * On success the error is null. On failure the prompt and content may be null.
 */
class AgentTurnResponse {
  /**
   * Create a new outcome.
   *
   * @param {Prompt|null} prompt Prompt returned by the model or null if sending threw.
   * @param {string|null} content Complete response text or null on failure.
   * @param {Array<Object>} toolResults One entry per tool call run with id, name, arguments,
   *     result and error.
   * @param {*} error What the call threw or null on success.
   */
  constructor(prompt, content, toolResults, error) {
    const self = this;
    /** @private {Prompt|null} Prompt returned by the model. */
    self._prompt = prompt;
    /** @private {string|null} Complete response text. */
    self._content = content;
    /** @private {Array<Object>} Results of the tool calls run, in order. */
    self._toolResults = toolResults;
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
   * Get the results of the tool calls run after the model call.
   *
   * @return {Array<Object>} Frozen list in call order, empty if no tools were requested.
   */
  getToolResults() {
    const self = this;
    return self._toolResults;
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
 * Runs the rounds of one turn until it settles.
 *
 * Make one per turn. It counts rounds and remembers whether the turn settled. The lambdas it is
 * given take no parameters, so the data of the current round is read back from the settler:
 * getLatestResponse and getRounds are current by the time resolveState is called.
 */
class TurnSettler {
  /**
   * Create a settler.
   *
   * @param {function(): Promise<AgentTurnResponse>} executeTurn Makes one round without
   *     parameters.
   * @param {function(): boolean} resolveState Records the latest round and returns true if the
   *     turn is over and false if another round is needed.
   */
  constructor(executeTurn, resolveState) {
    const self = this;
    /** @private {function(): Promise<AgentTurnResponse>} Makes one round. */
    self._executeTurn = executeTurn;
    /** @private {function(): boolean} Records a round and says if the turn is over. */
    self._resolveState = resolveState;
    /** @private {number} Rounds made so far. */
    self._rounds = 0;
    /** @private {boolean} True once the turn is over. */
    self._settled = false;
    /** @private {AgentTurnResponse|null} Outcome of the latest round. */
    self._latestResponse = null;
  }

  /**
   * Get the number of rounds made so far including the current one.
   *
   * @return {number} Round count.
   */
  getRounds() {
    const self = this;
    return self._rounds;
  }

  /**
   * Get the outcome of the latest round.
   *
   * @return {AgentTurnResponse|null} The outcome or null before the first round.
   */
  getLatestResponse() {
    const self = this;
    return self._latestResponse;
  }

  /**
   * Determine if the turn is over.
   *
   * @return {boolean} True if the last round settled the turn.
   */
  getSettled() {
    const self = this;
    return self._settled;
  }

  /**
   * Run rounds until the turn settles.
   *
   * @return {Promise<void>} Resolves once the turn has settled.
   */
  async settle() {
    const self = this;
    while (!self._settled) {
      self._rounds += 1;
      self._latestResponse = await self._executeTurn();
      self._settled = self._resolveState();
    }
  }
}

/**
 * Immutable agent. Make one with AgentBuilder.
 *
 * Without tools, a send is a single model call. With tools, a send loops: the model asks for
 * tools, the agent runs them and sends the results back until the model answers. Each send is
 * independent of earlier ones.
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
    /** @private {Array<Tool>} Tools offered to the model. */
    self._tools = builder.getTools();
    /** @private {Map<string, Tool>} Tools by name. */
    self._toolsByName = new Map(self._tools.map((x) => [x.getName(), x]));
    /** @private {Array<Object>} Tool definitions sent to the model. */
    self._toolDefinitions = Object.freeze(self._tools.map((x) => x.getDefinition()));
    Object.freeze(self);
  }

  /**
   * Get the tools offered to the model.
   *
   * @return {Array<Tool>} Frozen list in the order added.
   */
  getTools() {
    const self = this;
    return self._tools;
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
   * The conversation is owned by this call alone. Each round calls the model once, runs any tools
   * it asked for and logs the outcome, until the state is settled.
   *
   * @private
   * @param {TurnState} state State to update and settle.
   * @param {string} message The user message.
   */
  async _run(state, message) {
    const self = this;
    const messages = [{role: "user", content: message}];

    const settler = new TurnSettler(
      () => self._executeTurn(messages),
      () => self._resolveState(state, settler.getLatestResponse(), settler.getRounds()),
    );
    await settler.settle();
  }

  /**
   * Make one model call and run the tools it asks for, capturing the outcome without throwing.
   *
   * Extends the conversation with the assistant and tool messages when tools were requested.
   *
   * @private
   * @param {Array<Object>} messages Conversation to send and extend.
   * @return {AgentTurnResponse} The prompt, content, tool results and error where error is null
   *     on success.
   */
  async _executeTurn(messages) {
    const self = this;

    let prompt = null;
    let content = null;
    let toolResults = [];
    let error = null;
    try {
      prompt = self._model._sendConversation(messages, self._toolDefinitions, null);
      content = await prompt.getCompleteResponse();
      const toolCalls = prompt.getToolCalls();
      toolResults = await self._executeToolCalls(messages, content, toolCalls);
    } catch (e) {
      error = e;
    }

    return new AgentTurnResponse(prompt, content, toolResults, error);
  }

  /**
   * Record the outcome of one round on a turn state and settle it when the turn is over.
   *
   * @private
   * @param {TurnState} state State to update and settle.
   * @param {AgentTurnResponse} agentTurnResponse Outcome of the round.
   * @param {number} rounds Number of rounds made so far including this one.
   * @return {boolean} True if the state was resolved or rejected and false if another round
   *     is needed.
   */
  _resolveState(state, agentTurnResponse, rounds) {
    const self = this;

    const add = (type, payload) => state.addResponse(new TurnResponse(type, payload));
    const toolResults = agentTurnResponse.getToolResults();

    const hadError = agentTurnResponse.getError() !== null;
    if (hadError) {
      state.reject(agentTurnResponse.getError());
      return true;
    }

    const reasoning = agentTurnResponse.getPrompt().getReasoning();
    if (reasoning !== null) {
      add(TurnResponseType.REASONING, reasoning);
    }

    const content = agentTurnResponse.getContent();
    if (content !== "" || toolResults.length === 0) {
      add(TurnResponseType.CHAT, content);
    }

    toolResults.forEach((x) => add(TurnResponseType.TOOL_CALL, JSON.stringify(x)));

    const noToolResults = toolResults.length === 0;
    const exhaustedRounds = rounds >= AgentLimits.MAX_ROUNDS;
    if (noToolResults) {
      state.resolve();
      return true;
    } else if (exhaustedRounds) {
      const limit = AgentLimits.MAX_ROUNDS;
      state.reject(new Error(
        `Agent stopped after ${limit} rounds of tool calls without a final answer.`,
      ));
      return true;
    } else {
      return false;
    }
  }

  /**
   * Run the tool calls of one round and add the assistant and tool messages to the conversation.
   *
   * @private
   * @param {Array<Object>} messages Conversation to extend.
   * @param {string} content Text the model wrote next to the calls, possibly empty.
   * @param {Array<ToolCall>} toolCalls Calls requested, run in order.
   * @return {Array<Object>} One entry per call with id, name, arguments, result and error.
   */
  async _executeToolCalls(messages, content, toolCalls) {
    const self = this;

    const getReplayArguments = (call) => {
      if (tryParseJson(call.getArguments()).getIsValid()) {
        return call.getArguments();
      } else {
        return "{}";
      }
    };

    const getAssistantContent = () => {
      if (content === "") {
        return null;
      } else {
        return content;
      }
    };

    const results = [];
    if (toolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: getAssistantContent(),
        tool_calls: toolCalls.map((call) => ({
          id: call.getId(),
          type: "function",
          function: {name: call.getName(), arguments: getReplayArguments(call)},
        })),
      });

      for (const call of toolCalls) {
        const outcome = await self._executeToolCall(call);
        messages.push({role: "tool", tool_call_id: call.getId(), content: outcome.result});
        results.push(Object.freeze({
          id: call.getId(),
          name: call.getName(),
          arguments: outcome.arguments,
          result: outcome.result,
          error: outcome.isError,
        }));
      }
    }

    return Object.freeze(results);
  }

  /**
   * Run one tool call. Never rejects.
   *
   * Unknown tools and bad arguments are answered with built-in JSON and do not run the tool or
   * its onError.
   *
   * @private
   * @param {ToolCall} call The call requested by the model.
   * @return {Promise<{result: string, isError: boolean, arguments: *}>} Text for the model,
   *     whether it is an error and the parsed arguments (the raw text if malformed).
   */
  async _executeToolCall(call) {
    const self = this;
    const name = call.getName();
    const raw = call.getArguments();
    const tool = self._toolsByName.get(name);

    const getText = () => {
      if (raw.trim() === "") {
        return "{}";
      } else {
        return raw;
      }
    };

    const parsedResult = tryParseJson(getText());
    const parsed = {value: parsedResult.getValue(), reason: parsedResult.getErrorMessage()};
    const getIsObject = () => {
      return isObject(parsed.value) && !Array.isArray(parsed.value);
    };
    const getReason = () => {
      if (parsed.reason !== null) {
        return parsed.reason;
      } else {
        return "expected a JSON object";
      }
    };

    const getLoggedArguments = () => {
      if (parsed.reason === null) {
        return parsed.value;
      } else {
        return raw;
      }
    };

    if (tool === undefined) {
      const available = self._tools.map((x) => x.getName()).join(", ");
      return {
        result: makeBuiltInError(`Unknown tool: ${name}. Available tools: ${available}.`),
        isError: true,
        arguments: getLoggedArguments(),
      };
    } else if (parsed.reason !== null || !getIsObject()) {
      return {
        result: makeBuiltInError(`Invalid JSON arguments for tool ${name}: ${getReason()}.`),
        isError: true,
        arguments: getLoggedArguments(),
      };
    } else {
      const result = await tool.run(parsed.value);
      return {result: result.getText(), isError: result.getIsError(), arguments: parsed.value};
    }
  }
}

/**
 * Builder for an immutable Agent.
 *
 * @example
 * const agentBuilder = new AgentBuilder();
 * agentBuilder.setModel(model);
 * agentBuilder.addTool(tool);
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
    /** @private {Array<Tool>} Tools in the order added. */
    self._tools = [];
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
   * Get the tools the agent will offer to the model.
   *
   * @return {Array<Tool>} Frozen copy in the order added.
   */
  getTools() {
    const self = this;
    return Object.freeze(self._tools.slice());
  }

  /**
   * Set the model the agent sends to.
   *
   * @param {Model} model A Model or any object with a _sendConversation function.
   */
  setModel(model) {
    const self = this;
    requireModel(model);
    self._model = model;
  }

  /**
   * Add a tool for the model to call.
   *
   * @param {Tool} tool Tool whose name is not already added.
   */
  addTool(tool) {
    const self = this;
    requireTool(tool, "Tool");
    if (self._tools.some((x) => x.getName() === tool.getName())) {
      throw new Error(`Tool ${tool.getName()} was already added.`);
    }
    self._tools.push(tool);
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

export {Agent, AgentBuilder, AgentLimits, AgentTurnResponse, TurnSettler};
