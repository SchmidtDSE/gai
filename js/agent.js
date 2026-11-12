/**
 * An agent which sends user messages to a model and records the outcome as a Turn.
 *
 * @license BSD, see LICENSE.md.
 */

import {chatIdCounter} from "./prompt.js";
import {Turn, TurnState, TurnResponse, TurnResponseType} from "./turn.js";
import {requireModel, requireNonEmptyString, requireTool} from "./validation.js";

/**
 * Built-in limits of an agent.
 *
 * MAX_ROUNDS is the most model calls one send makes. It is a safety cap until the user-set
 * limit of a later component replaces it.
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
   * The conversation is owned by this call alone.
   *
   * @private
   * @param {TurnState} state State to update and settle.
   * @param {string} message The user message.
   */
  async _run(state, message) {
    const self = this;

    const add = (type, payload) => state.addResponse(new TurnResponse(type, payload));
    const messages = [{role: "user", content: message}];

    try {
      let finished = false;
      let rounds = 0;
      while (!finished && rounds < AgentLimits.MAX_ROUNDS) {
        rounds += 1;
        const prompt = self._model._sendConversation(messages, self._toolDefinitions, null);
        const content = await prompt.getCompleteResponse();
        const toolCalls = prompt.getToolCalls();

        const reasoning = prompt.getReasoning();
        if (reasoning !== null) {
          add(TurnResponseType.REASONING, reasoning);
        }

        if (content !== "" || toolCalls.length === 0) {
          add(TurnResponseType.CHAT, content);
        }

        if (toolCalls.length === 0) {
          finished = true;
        } else {
          await self._runToolCalls(state, messages, content, toolCalls);
        }
      }

      if (finished) {
        state.resolve();
      } else {
        const limit = AgentLimits.MAX_ROUNDS;
        state.reject(new Error(
          `Agent stopped after ${limit} rounds of tool calls without a final answer.`,
        ));
      }
    } catch (error) {
      state.reject(error);
    }
  }

  /**
   * Run the tool calls of one round and add the assistant and tool messages to the conversation.
   *
   * @private
   * @param {TurnState} state State receiving a toolCall response per call.
   * @param {Array<Object>} messages Conversation to extend.
   * @param {string} content Text the model wrote next to the calls, possibly empty.
   * @param {Array<ToolCall>} toolCalls Calls requested, run in order.
   */
  async _runToolCalls(state, messages, content, toolCalls) {
    const self = this;

    const tryParseText = (text) => {
      try {
        JSON.parse(text);
        return true;
      } catch (e) {
        return false;
      }
    };

    const getReplayArguments = (call) => {
      if (tryParseText(call.getArguments())) {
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
      state.addResponse(new TurnResponse(TurnResponseType.TOOL_CALL, JSON.stringify({
        id: call.getId(),
        name: call.getName(),
        arguments: outcome.arguments,
        result: outcome.result,
        error: outcome.isError,
      })));
    }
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

    const tryParse = () => {
      try {
        return {value: JSON.parse(getText()), reason: null};
      } catch (e) {
        return {value: null, reason: e.message};
      }
    };

    const parsed = tryParse();
    const getIsObject = () => {
      const isObject = parsed.value !== null && typeof parsed.value === "object";
      return isObject && !Array.isArray(parsed.value);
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
    }
    return new Agent(self);
  }
}

export {Agent, AgentBuilder, AgentLimits};
