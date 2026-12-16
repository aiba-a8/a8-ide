const modelManager = {
  state: null,
  pending: false,
  pendingSwitchSession: null,
  catalog: null,
  catalogSequence: 0,
  a8CatalogPending: false,
  automaticCatalogSyncs: new Map(),
  activeProvider: "",
  modelQuery: "",
  testSequence: 0,
  tests: new Map(),
  testViews: new Map(),
  protocols: { responses: "OpenAI Responses", chat: "OpenAI Chat Completions", anthropic: "Anthropic Messages" },

  get enabled() { return !!this.state?.enabled; },
  get visible() { return !$("modelPage").classList.contains("is-hidden"); },

  modelProtocols(provider, model) {
    // Protocols belong to the model; a model that declares none supports all of them.
    const declared = model.protocols ?? Object.keys(this.protocols);
    return provider.id === this.state?.a8ProviderID
      ? this.state.a8Protocols.filter(wire => declared.includes(wire))
      : declared;
  },

  wireForClient(provider, model, client) {
    const protocols = this.modelProtocols(provider, model);
    return this.state?.clients[client]?.find(wire => protocols.includes(wire));
  },

  compatible(client, requiredWire) {
    return (this.state?.providers ?? []).flatMap(provider =>
      provider.models.flatMap(model => {
        const wire = requiredWire
          ? (this.modelProtocols(provider, model).includes(requiredWire) ? requiredWire : null)
          : this.wireForClient(provider, model, client);
        return wire ? [{ provider, model, wire }] : [];
      })
    );
  },

  selected(client, wire) {
    const id = this.state?.selections[client];
    return this.compatible(client, wire).find(entry => entry.model.id === id);
  },

  route(client, wire) {
    if (!this.state) return null;
    if (!this.enabled) return "native";
    const entry = this.selected(client, wire);
    if (!entry) return null;
    return this.entryRoute(entry);
  },

  entryRoute({ provider, model, wire }) {
    return [model.id, provider.revision, model.revision, wire].join(":");
  },

  needsNativeCodex(session) {
    return !windowsHost && !!this.state && !this.enabled &&
      session?.cli === "codex" && session.route !== "native";
  },

  canUseRoute(session) {
    if (!this.state) return false;
    if (session.route === "native") return true;
    return this.compatible(session.cli, session.modelWire).some(entry =>
      this.entryRoute(entry) === session.route && !this.needsLocalKey(entry.provider)
    );
  },

  supportsSessionModelChange(session) {
    return !windowsHost && !!session && (session.cli === "codex" || session.modelRouting === true);
  },

  isSavingModel(session) {
    return this.supportsSessionModelChange(session) && this.pendingSwitchSession === session.id;
  },

  needsModelChange(session) {
    return this.needsNativeCodex(session) || (this.supportsSessionModelChange(session) && !!session.requestedModelRoute &&
      session.requestedModelRoute !== session.route);
  },

  canContinueSession(session) {
    return this.supportsSessionModelChange(session) && !!this.route(session.cli, session.modelWire) &&
      (session.canRetryContinuation || (!session.exited &&
        (this.needsModelChange(session) || (session.route === "native" && session.encryptedHistoryError))));
  },

  chooseModel(id) {
    const client = selectedPlugin().id;
    if (this.enabled && this.compatible(client).some(entry => entry.model.id === id && !this.needsLocalKey(entry.provider))) {
      this.send("select", { client, id });
    }
  },

  problem(client) {
    if (!this.state) return "正在读取 IDE 模型设置…";
    if (!this.enabled) return "";
    if (!this.state.clients[client]) return "此 CLI 无法由 IDE 注入模型。可切换 CLI，或关闭「使用 IDE 模型」。";
    const selected = this.selected(client);
    if (!selected) return "请选择兼容的 IDE 模型，或在左侧添加 模型配置。";
    if (this.needsLocalKey(selected.provider)) {
      return selected.provider.id === this.state.a8ProviderID ? "请点击右上角头像重新登录 A8。" :
        "请在左侧「模型配置」重新填写该供应商的 API Key。";
    }
    return "";
  },

  needsLocalKey(provider) {
    return this.state?.missingLocalKeys?.includes(provider.id) ?? false;
  },

  element(tag, text, className) {
    const element = document.createElement(tag);
    element.textContent = text ?? "";
    if (className) element.className = className;
    return element;
  },

  button(text, click, primary = false) {
    const button = this.element("button", text, primary ? "git-primary" : "git-tool-button");
    button.type = "button";
    button.onclick = click;
    return button;
  },

  icons: {
    test: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
    sync: '<path d="M21 12a9 9 0 0 1-15.5 6.2M3 12A9 9 0 0 1 18.5 5.8M18 2v4h-4M6 22v-4h4"/>',
    edit: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9m-3 3 3 3"/>',
    remove: '<path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14M10 11v6m4-6v6"/>',
    add: '<path d="M12 5v14M5 12h14"/>',
    batch: '<path d="m3 6 2 2 4-4M3 14l2 2 4-4M13 6h8M13 14h8M13 20h8"/>'
  },

  iconButton(icon, label, click) {
    const button = this.button("", click);
    button.classList.add("model-icon-button");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = this.icons[icon];
    button.append(svg);
    this.setLabel(button, label);
    return button;
  },

  setLabel(button, label) {
    button.title = label;
    button.setAttribute("aria-label", label);
  },

  send(action, payload = {}) {
    if (this.pending) return;
    this.pending = true;
    const sessionID = action === "select" || action === "enable" ? activeSession : undefined;
    this.pendingSwitchSession = sessionID || null;
    bridge("updateModelSettings", { action, ...payload, ...(sessionID && { sessionID }) });
    this.renderChooser();
    this.setFormBusy(true);
  },

  receive(event) {
    const client = selectedPlugin().id;
    const previous = this.route(client);
    if (event.type === "modelSettingsError") {
      this.pending = false;
      this.pendingSwitchSession = null;
      this.renderChooser();
      this.setFormBusy(false);
      if (this.visible) $("modelFeedback").textContent = event.message;
      else notice(event.message);
      return;
    }
    let automaticSync;
    if (event.action === "saveProvider" && this.state) {
      automaticSync = event.providers.find(provider => {
        if (!provider.automaticProtocols || provider.id === event.a8ProviderID ||
            event.missingLocalKeys?.includes(provider.id)) return false;
        const previous = this.state.providers.find(item => item.id === provider.id);
        return !previous?.automaticProtocols || previous.baseURL !== provider.baseURL;
      });
      const added = event.providers.find(provider => !this.state.providers.some(item => item.id === provider.id));
      if (added) {
        this.activeProvider = added.id;
        this.modelQuery = "";
      }
    }
    if (event.action === "authorizeA8" && event.a8ProviderID) {
      this.activeProvider = event.a8ProviderID;
      this.modelQuery = "";
    }
    this.state = event;
    if (event.action) {
      this.pending = false;
      this.pendingSwitchSession = null;
      this.setFormBusy(false);
    }
    this.renderChooser();
    quickAccess.refreshModels();
    if (this.visible && (!this.editing || (event.action && !["enable", "select"].includes(event.action)))) {
      this.render();
      if (event.action === "importModels") {
        $("modelFeedback").classList.add("model-feedback-success");
        $("modelFeedback").textContent = "已导入 " + event.imported + " 个模型。";
      }
    }
    if (automaticSync) this.syncAutomaticCatalog(automaticSync);
    if (this.enabled) this.loadProviderCatalogs();
    if (!root) return;
    const session = sessions.find(item => item.id === event.selectionSession);
    if (this.supportsSessionModelChange(session) && (event.action === "enable" || event.action === "select")) {
      session.requestedModelRoute = session.cli === "codex" || this.enabled ? this.route(session.cli, session.modelWire) : null;
      delete session.modelSwitchError;
      tryRequestedModelSwitch(session);
    }
    if (previous !== this.route(client) || event.action === "enable" || event.action === "select") {
      const active = sessions.find(item => item.id === activeSession && item.cli === client);
      if (active) {
        showCLIChat(active.id);
        renderSessions();
      } else {
        ensureSelectedCLI();
      }
    }
  },

  renderChooser() {
    const client = selectedPlugin().id;
    const { enabled } = this;
    const toggle = $("useIDEModel");
    const select = $("ideModelSelect");
    toggle.checked = enabled;
    $("ideModelControls").classList.toggle("is-hidden", !enabled);
    const choices = this.compatible(client);
    const placeholder = this.element("option", "选择模型");
    placeholder.value = "";
    select.replaceChildren(placeholder, ...choices.map(({provider, model}) => {
      const option = this.element("option", provider.name + " / " + model.name);
      option.value = model.id;
      option.disabled = this.needsLocalKey(provider);
      return option;
    }));
    this.updateHint();
  },

  updateHint() {
    const client = selectedPlugin().id;
    const session = sessions.find(item => item.id === activeSession);
    const hint = $("ideModelHint");
    const current = session?.cli === client && !session.exited && !session.restoring;
    const requested = this.route(client, current ? session.modelWire : undefined);
    const mismatch = current && session.route !== requested;
    const choices = this.compatible(client);
    const configured = this.selected(client);
    const currentModel = $("codexCurrentModel");
    const routed = current && this.supportsSessionModelChange(session) && session.started;
    const routeEntry = routed ? this.compatible(client, session.modelWire).find(entry => this.entryRoute(entry) === session.route) : null;
    const modelIDOnRoute = routed && (session.routedModelID ?? routeEntry?.model.modelID ?? session.modelName);
    const routeLabel = routed ? (session.route === "native" ? "Codex 原生模型" : "IDE 模型") +
      (modelIDOnRoute ? " · " + modelIDOnRoute : "") : "";
    currentModel.textContent = routeLabel;
    currentModel.title = routeLabel;
    currentModel.classList.toggle("is-hidden", !routeLabel);
    $("ideModelControls").classList.toggle("is-hidden", !this.enabled);
    const select = $("ideModelSelect");
    const modelID = configured?.model.id ?? "";
    if (select.value !== modelID) select.value = modelID;
    select.title = configured ? configured.model.modelID + " · " + this.protocols[configured.wire] : "选择 IDE 模型";
    const continuing = this.canContinueSession(session) && session.cli === client;
    const switching = sessions.some(item => item.switching);
    const needsNative = this.needsNativeCodex(session);
    const needsChange = this.needsModelChange(session);
    const ready = !needsChange || session.canRetryContinuation || canSelectCLIModel(session);
    const switchLabel = routed && session.cli === "codex" ? "当前窗口使用 IDE 模型" : "当前窗口的新会话使用 IDE 模型";
    $("useIDEModel").disabled = this.pending || switching || !this.state;
    $("useIDEModel").setAttribute?.("aria-label", switchLabel);
    $("ideModelSwitchTooltip").textContent = switchLabel;
    select.disabled = !this.enabled || this.pending || switching || !choices.length;
    const apply = $("applyIDEModel");
    const showApply = continuing && !this.problem(client) && !switching;
    apply.classList.toggle("is-hidden", !showApply);
    apply.disabled = this.pending || !ready;
    apply.textContent = session?.canRetryContinuation ? "恢复对话" : needsNative ? "用 Codex 原生模型继续" :
      needsChange ? "切换当前模型" : "恢复对话";
    apply.title = ready ? apply.textContent : "请等 CLI 空闲并清空输入框";
    const routeHint = session?.resumeFailed && continuing ? "迁移未完成，可重试恢复对话。" :
      !current ? "" : needsChange ? [session.modelSwitchError,
        ready ? "请完成模型切换后继续发送。" : "CLI 空闲且输入框为空后即可切换模型。"].filter(Boolean).join(" ") :
      session?.encryptedHistoryError && continuing ? "可恢复对话，跳过不兼容的加密记录。" :
      session?.encryptedHistoryError ? "Codex 无法读取此会话的旧加密记录，请新建会话。" :
      !this.canUseRoute(session) ? "当前会话的模型配置已变更，会话为只读。" :
      mismatch ? "当前会话仍使用" + (session.route === "native" ? " CLI 自身配置" : " " + (session.modelName || "原 IDE 模型")) +
        (routed && this.enabled && requested ? "。选择模型可应用到当前会话。" :
          routed && this.enabled && session.modelWire && configured ?
            "。所选模型需要不同的 API 协议，新设置用于新建会话。" : "。新设置用于新建会话。") : "";
    const configurationHint = this.problem(client);
    hint.textContent = session?.switching ?
      (session.switching.recoverProvider ? "正在恢复 Codex 会话…" : "正在切换模型…") :
      [configurationHint, routeHint, session?.connectionHint || session?.providerHint].filter(Boolean).join(" ");
    $("ideModelFeedback").classList.toggle("is-hidden", !showApply && !hint.textContent);
  },

  checkCLIOutput(session) {
    if (session.cli !== "codex" || session.route === "native") return;
    const status = /unexpected status (50[234])\b/i.exec(session.log)?.[1];
    if (status && !session.connectionHint) {
      session.connectionHint = "模型网关返回 " + status + "。请确认 New API 或上游服务已启动，再在当前会话重试。";
    } else if (!session.connectionHint && /connection failed:|connection refused|error sending request/i.test(session.log)) {
      session.connectionHint = "无法连接模型服务。请确认 New API 或所配置的服务已启动，再在当前会话重试。";
    } else if (!session.providerHint && /unexpected status 404 Not Found[^\n]*\burl:\s+https?:\/\/[^\s,]+\/responses(?:[\s,]|$)/i.test(session.log)) {
      session.providerHint = "Codex 的 Responses 接口返回 404。请核对 API 基础地址和上游模型支持的协议。若上游提供的是 Chat Completions，请在 Provider 设置中选择对应协议，再使用兼容的 CLI。";
    } else if (!session.connectionHint && /"type"\s*:\s*"api_error"/i.test(session.log)) {
      session.connectionHint = "模型网关拒绝了 " + session.modelName + " 的请求。可以在当前会话切回此前可用的模型。";
    } else {
      return;
    }
    if (session.id === activeSession) this.updateHint();
  },

  open() {
    gitTools.closeMenu();
    gitTools.close();
    sourceControl.closeDiff();
    hidePluginPage();
    $("modelPage").classList.remove("is-hidden");
    activateRail("providersButton");
    this.render();
    if (!this.state) bridge("modelSettings");
    this.refreshA8Catalog();
  },

  loadProviderCatalogs() {
    for (const provider of this.state?.providers ?? []) {
      if (!provider.automaticProtocols || provider.id === this.state.a8ProviderID || this.needsLocalKey(provider)) continue;
      if (this.automaticCatalogSyncs.get(provider.id)?.revision !== provider.revision) {
        this.syncAutomaticCatalog(provider);
      }
    }
  },

  refreshA8Catalog() {
    const provider = this.state?.providers.find(item => item.id === this.state.a8ProviderID);
    if (provider && !this.needsLocalKey(provider)) bridge("syncA8Catalog");
  },

  close(restoreRail = false) {
    if (!this.visible) return;
    $("modelPage").classList.add("is-hidden");
    this.editing = false;
    this.catalog = null;
    this.testViews.clear();
    $("modelContent").replaceChildren();
    if (restoreRail) {
      activateRail(sourceControl.visible ? "gitButton" :
        $("projectSearchPanel").classList.contains("is-hidden") ? "showFiles" : "focusSearch");
    }
  },

  render() {
    this.editing = false;
    this.catalog = null;
    this.testViews.clear();
    const content = $("modelContent");
    content.replaceChildren();
    $("modelFeedback").textContent = "";
    $("modelFeedback").classList.remove("model-feedback-success");
    if (!this.state) {
      content.append(this.element("p", "正在读取模型设置…", "model-empty"));
      return;
    }
    const providers = this.state.providers;
    if (!providers.length) {
      content.append(this.element("p", "添加供应商后，即可配置和测试模型。", "model-empty"));
      return;
    }

    const provider = providers.find(item => item.id === this.activeProvider) ?? providers[0];
    if (this.activeProvider !== provider.id) this.modelQuery = "";
    this.activeProvider = provider.id;
    const workspace = this.element("div", null, "model-workspace");
    const navigation = this.element("nav", null, "model-provider-nav");
    navigation.setAttribute("aria-label", "供应商列表");
    navigation.append(this.element("h2", "供应商"));
    for (const item of providers) {
      const button = this.button("", () => {
        this.activeProvider = item.id;
        this.modelQuery = "";
        this.render();
        $("modelContent").querySelector('[aria-pressed="true"]')?.focus();
      });
      button.className = "model-provider-option";
      button.title = item.name;
      button.setAttribute("aria-pressed", String(item.id === provider.id));
      button.append(this.element("span", item.name, "model-provider-name"),
        this.element("span", String(item.models.length), "model-provider-count"));
      navigation.append(button);
    }
    const add = this.button("＋", () => this.editProvider());
    add.className = "git-icon model-provider-add";
    add.title = "添加供应商";
    add.setAttribute("aria-label", "添加供应商");
    add.disabled = this.pending;
    navigation.append(add);

    const detail = this.element("div", null, "model-provider-detail");
    const card = this.element("section", null, "model-connection-card");
    const heading = this.element("div", null, "model-card-head");
    const identity = this.element("div", null, "model-provider-identity");
    const managed = this.state.a8ProviderID === provider.id;
    const automatic = managed || provider.automaticProtocols;
    identity.append(this.element("h2", provider.name),
      this.element("span", automatic ? "自动匹配协议" : "按模型设置协议", "model-protocol"));
    const controls = this.element("div", null, "model-actions");
    const needsKey = this.needsLocalKey(provider);
    const test = this.testControl(provider);
    controls.append(test.button);
    if (managed) {
      const sync = this.iconButton("sync", this.a8CatalogPending ? "同步中…" : "同步全部模型", () => bridge("syncA8Catalog", { manual: true }));
      sync.dataset.a8Sync = "";
      sync.dataset.unavailable = String(needsKey || this.a8CatalogPending);
      sync.disabled = needsKey || this.a8CatalogPending;
      controls.append(sync);
    } else {
      const edit = this.iconButton(needsKey ? "key" : "edit", needsKey ? "填写 Key" : "编辑", () => this.editProvider(provider));
      const remove = this.iconButton("remove", "移除", () => this.confirmRemoval(provider));
      remove.classList.add("model-remove");
      if (automatic) {
        const sync = this.iconButton("sync", "同步全部模型", () => this.syncAutomaticCatalog(provider));
        sync.dataset.automaticSync = "";
        controls.append(sync);
      }
      controls.append(edit, remove);
    }
    heading.append(identity, controls);
    const endpoint = this.element("code", provider.baseURL, "model-endpoint");
    const keyStatus = managed ? (needsKey ? "请通过右上角头像重新登录" : "由 A8 账号授权") :
      needsKey ? "需要填写 API Key" : provider.hasKey ? "" : "无 API Key";
    card.append(heading, endpoint);
    if (keyStatus) card.append(this.element("p", keyStatus, "model-details"));
    if (provider.note) card.append(this.element("p", provider.note, "model-details"));
    if (!managed && automatic) {
      const syncStatus = this.element("p", null, "model-test-status");
      syncStatus.dataset.automaticSyncStatus = "";
      syncStatus.setAttribute("role", "status");
      card.append(syncStatus);
    }
    card.append(test.status);
    detail.append(card, this.renderModels(provider));
    workspace.append(navigation, detail);
    content.append(workspace);
    if (provider.automaticProtocols) this.renderAutomaticCatalogSync(provider);
    this.setFormBusy(this.pending);
  },

  receiveA8CatalogSync(pending) {
    this.a8CatalogPending = pending;
    const button = $("modelContent").querySelector("[data-a8-sync]");
    if (!button) return;
    const provider = this.state.providers.find(item => item.id === this.state.a8ProviderID);
    button.dataset.unavailable = String(pending || !provider || this.needsLocalKey(provider));
    button.disabled = this.pending || button.dataset.unavailable === "true";
    this.setLabel(button, pending ? "同步中…" : "同步全部模型");
  },

  syncAutomaticCatalog(provider) {
    const current = this.automaticCatalogSyncs.get(provider.id);
    if (current?.revision === provider.revision && current.pending) return;
    this.automaticCatalogSyncs.set(provider.id, { revision: provider.revision, pending: true });
    this.renderAutomaticCatalogSync(provider);
    bridge("syncAutomaticCatalog", { providerID: provider.id, revision: provider.revision });
  },

  receiveAutomaticCatalogSync(event) {
    const provider = this.state?.providers.find(item => item.id === event.providerID);
    if (provider?.revision !== event.revision) return;
    this.automaticCatalogSyncs.set(event.providerID, event);
    this.renderAutomaticCatalogSync(provider);
  },

  renderAutomaticCatalogSync(provider) {
    if (this.activeProvider !== provider.id) return;
    const button = $("modelContent").querySelector("[data-automatic-sync]");
    if (!button) return;
    const latest = this.automaticCatalogSyncs.get(provider.id);
    const result = latest?.revision === provider.revision ? latest : null;
    const busy = !!result?.pending;
    button.dataset.unavailable = String(busy || this.needsLocalKey(provider));
    button.disabled = this.pending || button.dataset.unavailable === "true";
    this.setLabel(button, busy ? "同步中…" : "同步全部模型");
    const status = $("modelContent").querySelector("[data-automatic-sync-status]");
    status.dataset.state = busy ? "running" : result?.error ? "error" : result && !result.dismissed ? "success" : "";
    status.textContent = busy ? "正在获取模型和协议…" : result?.error ??
      (result && !result.dismissed ? "协议已更新 · 新增 " + result.added + " 个模型" : "");
    clearTimeout(this.syncStatusTimer);
    if (result && !busy && !result.error && !result.dismissed) {
      this.syncStatusTimer = setTimeout(() => {
        result.dismissed = true;
        const current = this.state?.providers.find(item => item.id === provider.id);
        if (current) this.renderAutomaticCatalogSync(current);
      }, 1000);
    }
  },

  renderModels(provider) {
    const section = this.element("section", null, "model-connection-card model-models-card");
    const header = this.element("div", null, "model-card-head");
    const identity = this.element("div", null, "model-provider-identity");
    identity.append(this.element("h2", "模型"), this.element("span", String(provider.models.length), "model-provider-count"));
    const headerActions = this.element("div", null, "model-actions");
    header.append(identity, headerActions);
    section.append(header);
    if (!provider.models.length) {
      headerActions.append(this.iconButton("add", "添加模型", () => this.editModel(provider)));
      section.append(this.element("p", "可手动添加模型，或从供应商同步。", "model-empty"));
      return section;
    }
    const selected = new Set();
    const batchBar = this.element("div", null, "model-actions model-batch-bar is-hidden");
    const batchToggle = this.iconButton("batch", "批量管理", () => setBatch(!section.classList.contains("is-batch")));
    headerActions.append(batchToggle, this.iconButton("add", "添加模型", () => this.editModel(provider)));
    const list = this.element("div", null, "model-list");
    const filter = this.element("input", null, "model-search");
    filter.type = "search";
    filter.placeholder = "搜索模型名称或 ID";
    filter.setAttribute("aria-label", filter.placeholder);
    filter.value = this.modelQuery;
    const rows = provider.models.map(model => {
      const row = this.element("div", null, "model-row");
      const info = this.element("div", null, "model-row-info");
      info.append(this.element("strong", model.name));
      info.title = model.modelID + " · 上下文 " + model.context.toLocaleString() + " · 输出 " + model.output.toLocaleString() + " Token";
      {
        const supported = this.modelProtocols(provider, model);
        const wires = model.protocols ?? Object.keys(this.protocols);
        const badges = this.element("div", null, "model-protocols");
        for (const wire of wires) {
          const badge = this.element("span", this.protocols[wire], "model-protocol");
          if (!supported.includes(wire)) {
            badge.title = "账号未开放";
            badge.classList.add("is-unavailable");
          }
          badges.append(badge);
        }
        if (!wires.length) badges.append(this.element("span", "无可用协议", "model-details"));
        info.append(badges);
      }
      const actions = this.element("div", null, "model-actions");
      const test = this.testControl(provider, model);
      const remove = this.iconButton("remove", "删除", () => this.confirmRemoval(provider, model));
      remove.classList.add("model-remove");
      actions.append(test.button, this.iconButton("edit", "编辑", () => this.editModel(provider, model)), remove);
      const check = this.element("input", null, "model-select");
      check.type = "checkbox";
      check.setAttribute("aria-label", "选择 " + model.name);
      check.onchange = () => {
        if (check.checked) selected.add(model.id);
        else selected.delete(model.id);
        updateBatch();
      };
      row.append(check, info, actions, test.status);
      list.append(row);
      return { row, check, model, search: (model.name + " " + model.modelID).toLowerCase() };
    });
    const visibleRows = () => rows.filter(item => !item.row.classList.contains("is-hidden"));
    const selectAll = this.element("input");
    selectAll.type = "checkbox";
    selectAll.setAttribute("aria-label", "全选当前列表");
    const selectLabel = this.element("label", "全选", "model-check");
    selectLabel.append(selectAll);
    const batchCount = this.element("span", null, "model-details");
    batchCount.setAttribute("role", "status");
    const batchDelete = this.iconButton("remove", "删除所选", () => {
      const models = provider.models.filter(item => selected.has(item.id));
      if (models.length) this.confirmBatchRemoval(provider, models);
    });
    batchDelete.classList.add("model-remove");
    batchBar.append(selectLabel, batchCount, batchDelete);
    const updateBatch = () => {
      const visible = visibleRows();
      const picked = visible.filter(item => selected.has(item.model.id)).length;
      selectAll.checked = visible.length > 0 && picked === visible.length;
      selectAll.indeterminate = picked > 0 && picked < visible.length;
      batchCount.textContent = selected.size ? "已选 " + selected.size + " 个" : "";
      batchDelete.dataset.unavailable = String(selected.size === 0);
      batchDelete.disabled = this.pending || selected.size === 0;
    };
    selectAll.onchange = () => {
      for (const item of visibleRows()) {
        item.check.checked = selectAll.checked;
        if (selectAll.checked) selected.add(item.model.id);
        else selected.delete(item.model.id);
      }
      updateBatch();
    };
    const setBatch = on => {
      section.classList.toggle("is-batch", on);
      batchBar.classList.toggle("is-hidden", !on);
      batchToggle.textContent = on ? "完成" : "批量管理";
      if (!on) {
        selected.clear();
        for (const item of rows) item.check.checked = false;
      }
      updateBatch();
    };
    const empty = this.element("p", "没有匹配的模型。", "model-empty");
    const applyFilter = () => {
      this.modelQuery = filter.value;
      const query = filter.value.trim().toLowerCase();
      let count = 0;
      for (const item of rows) {
        const match = item.search.includes(query);
        item.row.classList.toggle("is-hidden", !match);
        if (match) count++;
      }
      empty.classList.toggle("is-hidden", count > 0);
      updateBatch();
    };
    filter.oninput = applyFilter;
    applyFilter();
    section.append(filter, batchBar, list, empty);
    return section;
  },

  testControl(provider, model) {
    const client = selectedPlugin().id;
    const wire = model && (this.wireForClient(provider, model, client) ?? this.modelProtocols(provider, model)[0]);
    const unavailable = !!model && !wire;
    const key = JSON.stringify([provider.id, provider.revision, model?.id, model?.revision, wire]);
    const title = model ? "测试模型" : "测试连接";
    const button = this.iconButton("test", title, () => {
      if (this.pending || this.tests.get(key)?.requestID) return;
      const requestID = ++this.testSequence;
      this.tests.set(key, { requestID });
      this.updateTest(key);
      bridge("testModelConnection", {
        requestID, providerID: provider.id, providerRevision: provider.revision,
        ...(model && { modelID: model.id, modelRevision: model.revision, client })
      });
    });
    button.classList.add("model-test-button");
    const hint = unavailable ? "无可用协议" :
      model ? "使用 " + this.protocols[wire] + " 发送测试请求，可能消耗少量 Token" : "检查模型列表接口与鉴权";
    const status = this.element("p", null, "model-test-status");
    status.setAttribute("role", "status");
    this.testViews.set(key, { button, status, title: title + " · " + hint, model: !!model, unavailable });
    this.updateTest(key);
    return { button, status };
  },

  updateTest(key) {
    const view = this.testViews.get(key);
    if (!view) return;
    const result = this.tests.get(key);
    const running = !!result?.requestID;
    this.setLabel(view.button, running ? "测试中…" : view.title);
    view.button.dataset.unavailable = String(running || view.unavailable);
    view.button.disabled = this.pending || running || view.unavailable;
    view.status.dataset.state = running ? "running" : result?.error ? "error" : result ? "success" : "";
    view.status.textContent = running ? "正在等待上游响应…" : result?.error ? result.error :
      result ? (view.model ? "模型已响应 · " + this.protocols[result.wire] : "模型列表可访问") + " · HTTP " + result.status + " · " + result.milliseconds + " ms" : "";
  },

  receiveTest(event) {
    const match = [...this.tests].find(([, result]) => result.requestID === event.requestID);
    if (!match) return;
    const [key] = match;
    this.tests.set(key, { status: event.status, milliseconds: event.milliseconds, error: event.error, wire: event.wire });
    this.updateTest(key);
  },

  form(title) {
    this.testViews.clear();
    this.editing = true;
    this.catalog = null;
    $("modelFeedback").textContent = "";
    $("modelFeedback").classList.remove("model-feedback-success");
    const form = this.element("form", null, "model-form");
    const back = this.button("‹ 返回供应商", () => this.render());
    back.classList.add("model-form-back");
    form.append(back, this.element("h2", title));
    $("modelContent").replaceChildren(form);
    return form;
  },

  field(form, text, options = {}) {
    const label = this.element("label", text, options.type === "checkbox" ? "model-check" : "");
    const input = this.element(options.choices ? "select" : "input");
    if (options.choices) {
      for (const [value, caption] of options.choices) {
        const option = this.element("option", caption);
        option.value = value;
        input.append(option);
      }
    } else {
      input.type = options.type ?? "text";
      input.spellcheck = false;
      input.autocomplete = input.type === "password" ? "new-password" : "off";
    }
    input.value = options.value ?? "";
    input.checked = options.checked ?? false;
    input.required = options.required ?? false;
    if (options.placeholder) input.placeholder = options.placeholder;
    if (options.min) input.min = options.min;
    label.append(input);
    form.append(label);
    return input;
  },

  submit(form, title, onSubmit) {
    const row = this.element("div", null, "model-actions");
    const save = this.element("button", title, "git-primary");
    save.type = "submit";
    row.append(save, this.button("取消", () => this.render()));
    form.append(row);
    form.onsubmit = event => {
      event.preventDefault();
      if (!this.pending && form.reportValidity()) onSubmit();
    };
  },

  setFormBusy(busy) {
    for (const field of $("modelContent").querySelectorAll("button,input,select")) {
      field.disabled = busy || field.dataset.unavailable === "true";
    }
  },

  editProvider(provider) {
    const form = this.form(provider ? "编辑供应商" : "添加供应商");
    const name = this.field(form, "名称", { value: provider?.name, required: true });
    const address = this.field(form, "API 基础地址", {
      type: "url", value: provider?.baseURL, required: true, placeholder: "https://api.example.com/v1"
    });
    const key = this.field(form, "API Key", {
      type: "password",
      placeholder: provider && this.needsLocalKey(provider) ? "重新填写供应商的 API Key" :
        provider?.hasKey ? "留空以保留现有密钥" : "无鉴权接口可留空"
    });
    const note = this.field(form, "备注", { value: provider?.note, placeholder: "可选，显示在供应商卡片上" });
    const clearKey = provider?.hasKey ? this.field(form, "移除已保存的 API Key", { type: "checkbox" }) : null;
    const advanced = this.element("details", null, "model-advanced");
    advanced.append(this.element("summary", "高级"));
    const auth = this.field(advanced, "Claude Code 鉴权方式", {
      choices: [["apiKey", "X-Api-Key"], ["bearer", "Authorization: Bearer"]],
      value: provider?.bearer ? "bearer" : "apiKey"
    });
    advanced.open = !!provider?.bearer;
    form.append(advanced);
    this.submit(form, "保存供应商", () => this.send("saveProvider", {
      id: provider?.id ?? "", name: name.value, baseURL: address.value,
      automaticProtocols: provider?.automaticProtocols ?? true, note: note.value, apiKey: key.value, clearKey: !!clearKey?.checked, bearer: auth.value === "bearer"
    }));
    name.focus();
  },

  editModel(provider, model) {
    const form = this.form((model ? "编辑模型" : "添加模型") + " · " + provider.name);
    const name = this.field(form, "模型显示名称", { value: model?.name, required: true });
    const id = this.field(form, "模型 ID", { value: model?.modelID, required: true, placeholder: "供应商 API 使用的模型 ID" });
    const limits = this.element("div", null, "model-form-fields");
    const context = this.field(limits, "上下文上限（Token）", { type: "number", value: model?.context ?? 128000, min: 1, required: true });
    const output = this.field(limits, "输出上限（Token）", { type: "number", value: model?.output ?? 8192, min: 1, required: true });
    const more = this.element("details", null, "model-advanced");
    more.append(this.element("summary", "更多设置（上下文、输出、协议）"), limits);
    more.open = true;
    form.append(more);
    // Protocols are per-model and multi-select. New models default to all three;
    // existing models keep their current effective set.
    const effective = model ? this.modelProtocols(provider, model) : Object.keys(this.protocols);
    const protocolGroup = this.element("div", null, "model-form-fields");
    const checks = Object.entries(this.protocols).map(([value, caption]) => {
      const label = this.element("label", caption, "model-check");
      const input = this.element("input");
      input.type = "checkbox";
      input.checked = effective.includes(value);
      label.append(input);
      protocolGroup.append(label);
      return { value, input };
    });
    more.append(this.element("p", "API 协议（可多选）。取消勾选后，使用对应协议的 CLI 将不再看到此模型。", "model-details"), protocolGroup);
    this.submit(form, "保存模型", () => {
      const protocols = checks.filter(item => item.input.checked).map(item => item.value);
      if (!protocols.length) {
        $("modelFeedback").classList.remove("model-feedback-success");
        $("modelFeedback").textContent = "请至少选择一种 API 协议。";
        return;
      }
      this.send("saveModel", {
        id: model?.id ?? "", providerID: provider.id, name: name.value, modelID: id.value,
        context: Number(context.value), output: Number(output.value), protocols
      });
    });
    if (model) {
      const remove = this.button("移除此模型", () => this.confirmRemoval(provider, model));
      remove.classList.add("model-remove");
      form.append(remove);
    } else {
      this.addCatalogControls(provider, form, name);
      if (!this.needsLocalKey(provider)) this.catalog.setMode(true);
    }
    name.focus();
  },

  addCatalogControls(provider, form, name) {
    const tabs = this.element("div", null, "model-add-tabs");
    const section = this.element("section", null, "model-catalog is-hidden");
    section.setAttribute("aria-label", "上游模型列表");
    const title = this.element("h3", provider.name);
    const status = this.element("p", null, "model-details");
    status.setAttribute("role", "status");
    const body = this.element("div", null, "is-hidden");
    const filter = this.element("input");
    filter.type = "search";
    filter.placeholder = "搜索模型名称或 ID";
    filter.setAttribute("aria-label", filter.placeholder);
    const rows = this.element("div", null, "model-catalog-rows");
    const count = this.element("span", null, "model-details");
    count.setAttribute("role", "status");
    const controls = this.element("div", null, "model-actions");
    const save = this.button("导入所选模型", () => this.importCatalog(), true);
    const refresh = this.button("重新同步", () => this.requestCatalog());
    const toolbar = this.element("div", null, "model-actions");
    toolbar.append(refresh, this.button("取消", () => this.render()));
    controls.append(save, count);
    body.append(filter, rows, controls);
    section.append(title, status, toolbar, body);
    const setMode = (sync) => {
      form.classList.toggle("is-hidden", sync);
      section.classList.toggle("is-hidden", !sync);
      manual.setAttribute("aria-pressed", String(!sync));
      online.setAttribute("aria-pressed", String(sync));
      if (sync && !this.catalog.requestID) this.requestCatalog();
      if (!sync) name.focus();
    };
    const manual = this.button("手动输入", () => setMode(false));
    const online = this.button("从上游同步", () => setMode(true));
    manual.setAttribute("aria-pressed", "true");
    online.setAttribute("aria-pressed", "false");
    this.catalog = { setMode };
    tabs.append(online, manual);
    form.before(tabs, section);
    Object.assign(this.catalog, { provider, body, status, refresh, filter, rows, save, count, requestID: null, items: [], checked: new Set() });
    filter.oninput = () => this.renderCatalog();
    this.updateCatalogCount();
  },

  requestCatalog() {
    const catalog = this.catalog;
    if (!catalog) return;
    const requestID = ++this.catalogSequence;
    catalog.requestID = requestID;
    catalog.status.textContent = "正在从上游获取模型列表…";
    catalog.refresh.dataset.unavailable = "true";
    catalog.refresh.disabled = true;
    catalog.body.classList.add("is-hidden");
    bridge("syncProviderModels", { providerID: catalog.provider.id, requestID });
  },

  receiveCatalog(event) {
    const catalog = this.catalog;
    if (!catalog || event.requestID !== catalog.requestID) return;
    catalog.refresh.dataset.unavailable = "false";
    catalog.refresh.disabled = this.pending;
    if (event.error || event.revision !== catalog.provider.revision) {
      catalog.status.textContent = event.error || "供应商配置已变更，请返回后重新同步。";
      return;
    }
    catalog.items = event.models;
    const current = new Set(catalog.items.map(model => model.modelID));
    catalog.checked = new Set([...catalog.checked].filter(id => current.has(id)));
    catalog.status.textContent = catalog.items.length ? "上游返回 " + catalog.items.length + " 个模型。" :
      "上游没有返回模型，可以手动添加。";
    catalog.body.classList.toggle("is-hidden", !catalog.items.length);
    this.renderCatalog();
  },

  renderCatalog() {
    const catalog = this.catalog;
    const query = catalog.filter.value.trim().toLowerCase();
    const existing = new Set(catalog.provider.models.map(model => model.modelID));
    const matches = catalog.items.filter(model =>
      model.modelID.toLowerCase().includes(query) || model.name.toLowerCase().includes(query)
    );
    const fragment = document.createDocumentFragment();
    for (const model of matches) {
      const added = existing.has(model.modelID);
      const row = this.element("label", null, "model-catalog-row");
      const checkbox = this.element("input");
      checkbox.type = "checkbox";
      checkbox.dataset.unavailable = String(added);
      checkbox.disabled = added || this.pending;
      checkbox.checked = added || catalog.checked.has(model.modelID);
      checkbox.onchange = () => {
        if (checkbox.checked) catalog.checked.add(model.modelID);
        else catalog.checked.delete(model.modelID);
        this.updateCatalogCount();
      };
      const description = this.element("span");
      description.append(this.element("strong", model.name));
      if (model.name !== model.modelID) description.append(this.element("span", model.modelID, "model-details"));
      if (added) description.append(this.element("span", "已添加", "model-details"));
      row.append(checkbox, description);
      fragment.append(row);
    }
    if (!matches.length) fragment.append(this.element("p", "没有匹配的模型。", "model-details"));
    catalog.rows.replaceChildren(fragment);
    this.updateCatalogCount();
  },

  updateCatalogCount() {
    const catalog = this.catalog;
    const count = catalog.checked.size;
    catalog.count.textContent = count ? "已选 " + count + " 个" : "";
    catalog.save.dataset.unavailable = String(count === 0);
    catalog.save.disabled = this.pending || count === 0;
  },

  importCatalog() {
    const catalog = this.catalog;
    const models = catalog.items.filter(model => catalog.checked.has(model.modelID));
    if (!models.length) return;
    this.send("importModels", { providerID: catalog.provider.id, revision: catalog.provider.revision, models });
  },

  confirmRemoval(provider, model) {
    const form = this.form(model ? "移除模型" : "移除供应商");
    form.append(this.element("p", model ? "移除 " + model.name + "？" :
      "移除 " + provider.name + "、其模型及已保存的 API Key？", "model-details"));
    this.submit(form, "确认移除", () => this.send(model ? "deleteModel" : "deleteProvider",
      model ? { providerID: provider.id, id: model.id } : { id: provider.id }));
  },

  confirmBatchRemoval(provider, models) {
    const form = this.form("批量删除模型");
    form.append(this.element("p", "删除所选的 " + models.length + " 个模型？", "model-details"));
    const names = this.element("p", models.slice(0, 8).map(model => model.name).join("、") +
      (models.length > 8 ? " 等" : ""), "model-details");
    form.append(names);
    this.submit(form, "确认删除", () => this.send("deleteModels",
      { providerID: provider.id, ids: models.map(model => model.id) }));
  },

  bind() {
    $("providersButton").onclick = () => this.visible ? this.close(true) : this.open();
    $("modelPageClose").onclick = () => this.close(true);
    $("useIDEModel").onchange = event => this.send("enable", { enabled: event.target.checked });
    const select = $("ideModelSelect");
    select.addEventListener("pointerdown", () => this.refreshA8Catalog());
    select.addEventListener("focus", () => this.refreshA8Catalog());
    select.onchange = event => this.chooseModel(event.target.value);
    window.addEventListener("focus", () => this.refreshA8Catalog());
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) this.refreshA8Catalog();
    });
    window.setInterval(() => {
      if (!document.hidden) this.refreshA8Catalog();
    }, 60_000);
    $("applyIDEModel").onclick = () => {
      const session = sessions.find(item => item.id === activeSession);
      if (this.canContinueSession(session)) requestCLISwitch(session);
    };
    this.renderChooser();
  }
};
