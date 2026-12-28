/**
 * Live demos for the Gai landing page. Loaded as a module so it can import the
 * real gai bundle; gai is imported lazily on first use so the rest of the
 * page works even if the bundle is missing.
 */
const FAILED_ENDPOINT_ERROR_STR =
  "Could not reach the endpoint. Check the URL, your connection, and that the endpoint allows browser (CORS) requests.";
const KALKER_DESCRIPTION =
  "Evaluate a mathematical expression using the Kalker calculator and return the result.";
const EXPRESSION_DESCRIPTION =
  "A mathematical expression to evaluate, for example '2 + 2' or 'sin(pi / 2)'. " +
  "Supports variables, functions, derivatives and integrals.";

/** Loads the gai bundle and the Kalker WASM module on first use and caches what can be reused. */
class GaiRunner {
  /**
   * Creates a runner with nothing loaded yet.
   */
  constructor() {
    const self = this;
    self._gai = null;
    self._kalk = null;
    self._model = null;
    self._modelSession = null;
  }

  /**
   * Loads the gai bundle, once.
   *
   * @return {Promise<object>} The gai module.
   */
  async _ensureGai() {
    const self = this;
    if (!self._gai) {
      self._gai = await import("./gai.min.js");
    }
    return self._gai;
  }

  /**
   * Loads the Kalker WASM module, once.
   *
   * @return {Promise<object>} The initialized kalk module.
   */
  async _ensureKalk() {
    const self = this;
    if (self._kalk) {
      return self._kalk;
    }
    const kalkBg = await import("./third_party/kalk/kalk_bg.js");
    const response = await fetch("./third_party/kalk/kalk_bg.wasm");
    const bytes = await response.arrayBuffer();
    const {instance} = await WebAssembly.instantiate(bytes, {"./kalk_bg.js": kalkBg});
    kalkBg.__wbg_set_wasm(instance.exports);
    kalkBg.__wbindgen_init_externref_table();
    self._kalk = kalkBg;
    return self._kalk;
  }

  /**
   * Builds, or returns the cached, Model for a session. Rebuilt only when the
   * session object changed.
   *
   * @param {{endpoint: string, apiKey: string, model: string}} session The current demo session.
   * @return {Promise<object>} The Model for that session.
   */
  async _getModel(session) {
    const self = this;
    if (!self._model || self._modelSession !== session) {
      const gai = await self._ensureGai();
      const builder = new gai.ModelBuilder();
      builder.setEndpoint(session.endpoint);
      builder.setApiKey(session.apiKey);
      builder.setModelName(session.model);
      // Inkling 2 accepts none/minimal/low/medium/high/xhigh/max (plus scalar 0.0-0.99); high is its default.
      builder.setReasoningLevel("medium");
      self._model = builder.build();
      self._modelSession = session;
    }
    return self._model;
  }

  /**
   * Drops the built Model, e.g. when the demos are disabled.
   */
  _reset() {
    const self = this;
    self._model = null;
    self._modelSession = null;
  }
}

/** Drives the landing page demos: the credentials form and the live demos. */
class LandingPresenter {
  /**
   * Looks up the elements the demos need and wires the event listeners.
   */
  constructor() {
    const self = this;
    self._runner = new GaiRunner();
    self._session = null;
    self._renderedToolCalls = 0;
    self._kalkContext = null;
    self._endpointInput = document.getElementById("endpoint");
    self._apikeyInput = document.getElementById("apikey");
    self._modelInput = document.getElementById("model");
    self._demoStatus = document.getElementById("demo-status");
    self._enableButton = document.getElementById("enable-demos");

    document.getElementById("demo-form").addEventListener("submit", (event) => {
      self._toggleDemos(event);
    });
    document.getElementById("chat-form").addEventListener("submit", (event) => {
      self._sendChat(event);
    });
    document.getElementById("agent-form").addEventListener("submit", (event) => {
      self._sendAgent(event);
    });
    document.getElementById("helpers-form").addEventListener("submit", (event) => {
      self._sendAgentHelpers(event);
    });
  }

  /**
   * Enables the demos from the credentials form, or disables them and clears
   * the key from memory.
   *
   * @param {Event} event The form submit event.
   */
  _toggleDemos(event) {
    const self = this;
    event.preventDefault();
    if (self._session) {
      self._session = null;
      self._runner._reset();
      self._apikeyInput.value = "";
      self._setDemoEnabled(false);
      self._setStatus("Demos disabled. The API key has been cleared from memory.", "");
    } else {
      const endpoint = self._endpointInput.value.trim().replace(/\/+$/, "");
      const apiKey = self._apikeyInput.value.trim();
      const model = self._modelInput.value.trim();
      if (!/^https?:\/\//i.test(endpoint)) {
        self._setStatus("The endpoint must be an http(s) URL.", "err");
        return;
      }
      if (!model) {
        self._setStatus("Please enter a model name.", "err");
        return;
      }
      self._session = {endpoint, apiKey, model};
      self._setDemoEnabled(true);
      self._setStatus(`Demos enabled. Your key stays in this tab and is sent only to ${endpoint}.`, "ok");
    }
  }

  /**
   * Sends the chat message and renders the reply.
   *
   * @param {Event} event The form submit event.
   */
  async _sendChat(event) {
    const self = this;
    event.preventDefault();
    const input = document.getElementById("chat-input");
    const send = document.getElementById("chat-send");
    const transcript = document.getElementById("chat-transcript");
    const text = input.value.trim();
    if (!text) {
      return;
    }
    if (!self._session) {
      return;
    }
    self._appendBubble(transcript, "user", text);
    input.value = "";
    input.disabled = true;
    send.disabled = true;
    const pending = self._appendBubble(transcript, "assistant", "");
    pending.classList.add("dots");
    try {
      const model = await self._runner._getModel(self._session);
      const reply = await model.sendMessage(text).getCompleteResponse();
      pending.remove();
      self._appendBubble(transcript, "assistant", reply);
    } catch (err) {
      pending.remove();
      self._appendBubble(transcript, "error", self._friendlyError(err));
    } finally {
      input.disabled = false;
      send.disabled = false;
      input.focus();
    }
  }

  /**
   * Sends the agent message without helper strategies.
   *
   * @param {Event} event The form submit event.
   */
  async _sendAgent(event) {
    const self = this;
    return self._runAgentDemo(event, "agent-input", "agent-send", "agent-transcript", false);
  }

  /**
   * Sends the agent message with every argument-free helper strategy stacked.
   *
   * @param {Event} event The form submit event.
   */
  async _sendAgentHelpers(event) {
    const self = this;
    return self._runAgentDemo(event, "helpers-input", "helpers-send", "helpers-transcript", true);
  }

  /**
   * Sends the agent message, renders tool call lines as they complete, and
   * renders the final reply.
   *
   * @param {Event} event The form submit event.
   * @param {string} inputId Id of the input element.
   * @param {string} sendId Id of the send button.
   * @param {string} transcriptId Id of the transcript element.
   * @param {boolean} withHelpers True to stack the argument-free helper strategies.
   */
  async _runAgentDemo(event, inputId, sendId, transcriptId, withHelpers) {
    const self = this;
    event.preventDefault();
    const input = document.getElementById(inputId);
    const send = document.getElementById(sendId);
    const transcript = document.getElementById(transcriptId);
    const text = input.value.trim();
    if (!text) {
      return;
    }
    if (!self._session) {
      return;
    }
    self._appendBubble(transcript, "user", text);
    input.value = "";
    input.disabled = true;
    send.disabled = true;
    const pending = self._appendBubble(transcript, "assistant", "");
    pending.classList.add("dots");
    try {
      const gai = await self._runner._ensureGai();
      const kalk = await self._runner._ensureKalk();
      // Fresh context per send: variable definitions must not leak between questions.
      self._kalkContext = new kalk.Context();
      self._renderedToolCalls = 0;

      const paramsBuilder = new gai.ToolObjectParamsBuilder();
      paramsBuilder.addProperty(true, "expression", "string", EXPRESSION_DESCRIPTION);
      const kalkerParams = paramsBuilder.build();

      const kalkerBuilder = new gai.ToolBuilder();
      kalkerBuilder.setName("calculate");
      kalkerBuilder.setDescription(KALKER_DESCRIPTION);
      kalkerBuilder.setParams(kalkerParams);
      kalkerBuilder.setExecute((args) => self._onKalkerExecute(args));
      kalkerBuilder.setOnError((err) => JSON.stringify({
        success: false,
        error: "Calculation failed: " + (err && err.message ? err.message : String(err)),
      }));
      const kalkerTool = kalkerBuilder.build();

      const model = await self._runner._getModel(self._session);

      const agentBuilder = new gai.AgentBuilder();
      agentBuilder.setModel(model);
      agentBuilder.addTool(kalkerTool);
      if (withHelpers) {
        new gai.HelperStore(agentBuilder).addAll();
      }
      agentBuilder.setOnToolResults((turn) => {
        self._handleToolResults(turn, transcript);
      });

      const agent = agentBuilder.build();
      const turn = agent.send(text);
      const log = await turn.getCompleteLog();
      pending.remove();
      const chats = log.filter((r) => r.getType() === "chat");
      const last = chats.length ? chats[chats.length - 1].getPayload() : "(no response)";
      self._appendBubble(transcript, "assistant", last);
    } catch (err) {
      pending.remove();
      self._appendBubble(transcript, "error", self._friendlyError(err));
    } finally {
      input.disabled = false;
      send.disabled = false;
      input.focus();
    }
  }

  /**
   * Evaluates the expression the model asked for with Kalker. Always resolves
   * to a JSON string for the model, even when evaluation fails.
   *
   * @param {{expression?: string}} args The tool arguments from the model.
   * @return {Promise<string>} JSON with success, expression and result or error.
   */
  async _onKalkerExecute(args) {
    const self = this;
    const expression = String(args && args.expression != null ? args.expression : "");
    try {
      const result = self._kalkContext.evaluate(expression);
      if (!result) {
        return JSON.stringify({success: false, expression, error: "Could not parse expression."});
      }
      return JSON.stringify({success: true, expression, result: result.toString()});
    } catch (err) {
      return JSON.stringify({success: false, expression, error: String(err && err.message ? err.message : err)});
    }
  }

  /**
   * Renders any tool call entries not yet shown in the transcript, oldest
   * first. Called on every onToolResults so lines appear per round.
   *
   * @param {object} turn The Turn passed by gai.
   * @param {HTMLElement} transcript The transcript element to append to.
   */
  _handleToolResults(turn, transcript) {
    const self = this;
    const calls = turn.getResponses().filter((r) => r.getType() === "toolCall");
    for (; self._renderedToolCalls < calls.length; self._renderedToolCalls++) {
      try {
        const payload = JSON.parse(calls[self._renderedToolCalls].getPayload());
        const args = typeof payload.arguments === "string" ? payload.arguments : JSON.stringify(payload.arguments);
        let outcome = String(payload.result);
        try {
          const parsed = JSON.parse(outcome);
          if (parsed && typeof parsed === "object" && "result" in parsed) {
            outcome = String(parsed.result);
          }
        } catch (e) { /* result was not JSON; show it raw */ }
        if (outcome.length > 140) {
          outcome = outcome.slice(0, 140) + "…";
        }
        self._appendToolLine(transcript, "→ " + payload.name + "(" + args + ") → " + (payload.error ? "error: " : "") + outcome);
      } catch (e) {
        self._appendToolLine(transcript, "→ tool call completed");
      }
    }
  }

  /**
   * Translates an error into something readable. TypeError from fetch means the
   * endpoint could not be reached or rejected the request.
   *
   * @param {Error} err The failure.
   * @return {string} A user-facing message.
   */
  _friendlyError(err) {
    const message = err && err.message ? String(err.message) : String(err);
    if (err instanceof TypeError && /fetch|network|load/i.test(message)) {
      return FAILED_ENDPOINT_ERROR_STR;
    }
    return message;
  }

  /**
   * Shows a status line under the credentials form.
   *
   * @param {string} message The text to show, or empty to clear.
   * @param {string} kind "ok", "err" or "" for neutral.
   */
  _setStatus(message, kind) {
    const self = this;
    self._demoStatus.textContent = message;
    self._demoStatus.className = "status" + (kind ? " " + kind : "");
  }

  /**
   * Appends a chat bubble and scrolls the transcript to the bottom.
   *
   * @param {HTMLElement} transcript The transcript element.
   * @param {"user"|"assistant"|"error"} kind Which side and styling.
   * @param {string} text The text to render.
   * @return {HTMLElement} The bubble that was appended.
   */
  _appendBubble(transcript, kind, text) {
    const bubble = document.createElement("div");
    bubble.className = "bubble " + kind;
    bubble.textContent = text;
    transcript.appendChild(bubble);
    transcript.scrollTop = transcript.scrollHeight;
    return bubble;
  }

  /**
   * Appends a tool call line and scrolls the transcript to the bottom.
   *
   * @param {HTMLElement} transcript The transcript element.
   * @param {string} text The tool line to render.
   */
  _appendToolLine(transcript, text) {
    const line = document.createElement("div");
    line.className = "tool-line";
    line.textContent = text;
    transcript.appendChild(line);
    transcript.scrollTop = transcript.scrollHeight;
  }

  /**
   * Toggles the demo inputs and the locked-state overlays.
   *
   * @param {boolean} enabled True to enable the demos, false to disable and lock them.
   */
  _setDemoEnabled(enabled) {
    const self = this;
    for (const id of ["chat", "agent", "helpers"]) {
      document.getElementById(id + "-overlay").hidden = enabled;
      document.getElementById(id + "-input").disabled = !enabled;
      document.getElementById(id + "-send").disabled = !enabled;
    }
    self._enableButton.textContent = enabled ? "Disable demos" : "Enable demos";
    self._enableButton.setAttribute("aria-pressed", String(enabled));
  }
}

new LandingPresenter();
