const gitTools = {
  mode: "",
  historyId: null,
  cloning: false,
  cloneFolder: "",
  menuSection: "",
  publishDraft: null,

  element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  },

  button(text, click, primary = false) {
    const button = this.element("button", text, primary ? "git-primary" : "git-tool-button");
    button.type = "button";
    button.onclick = click;
    return button;
  },

  open(mode, title) {
    modelManager.close(true);
    sourceControl.closeDiff();
    hidePluginPage();
    this.publishDraft = null;
    this.mode = mode;
    $("gitToolsTitle").textContent = title;
    $("gitToolsContent").replaceChildren();
    this.output("");
    $("gitTools").classList.remove("is-hidden");
    return $("gitToolsContent");
  },

  close() {
    this.mode = "";
    this.historyId = null;
    this.publishDraft = null;
    $("gitTools").classList.add("is-hidden");
  },

  output(text, error = false) {
    const output = $("gitToolsOutput");
    output.textContent = text;
    output.toggleAttribute("data-error", error);
    output.scrollTop = 0;
  },

  started(action) {
    if (!this.mode) return;
    const label = { fetch: "正在获取…", pull: "正在拉取…", push: "正在推送…" }[action];
    this.output(label || "正在执行 Git 操作…");
    this.setBusy(true);
  },

  finished(event) {
    const label = { fetch: "获取完成", pull: "拉取完成", push: "推送完成",
      remoteAdd: "远程仓库已添加", remoteEdit: "远程地址已更新", remoteRename: "远程仓库已重命名",
      remoteRemove: "远程仓库已移除", setUpstream: "上游已设置", unsetUpstream: "上游已取消",
      createBranch: "分支已创建并切换", gitCommand: "Git 操作完成" }[event.action];
    if (label && !event.error) {
      $("gitFeedback").setAttribute("data-success", "");
      $("gitFeedback").textContent = label;
    }
    if (!this.mode) return;
    const output = event.error || [label, event.output].filter(Boolean).join("\n\n");
    this.output(output, Boolean(event.error));
    this.setBusy(false);
    if (!event.error && this.mode === "remoteForm") {
      this.mode = "remotes";
      $("gitToolsTitle").textContent = "远程仓库";
    }
  },

  setBusy(busy) {
    for (const control of $("gitToolsContent").querySelectorAll("button,input,textarea,select")) {
      control.disabled = busy;
    }
  },

  update(event) {
    if ((this.mode === "publishInit" && event.action === "init") ||
        (this.mode === "publishRemote" && event.action === "remoteAdd")) {
      return this.sync("push");
    }
    if (this.mode === "publish" && this.publishDraft && (event.action === "status" || event.action === "push")) {
      const output = $("gitToolsOutput").textContent;
      const failed = $("gitToolsOutput").hasAttribute("data-error");
      const draft = this.publishDraft;
      this.publishDraft = null;
      this.sync("push", draft);
      this.output(output, failed);
    }
    if (this.mode === "remotes") this.renderRemotes($("gitToolsContent"));
  },

  field(form, label, settings = {}) {
    const wrapper = this.element("label", label, settings.type === "checkbox" ? "git-check" : "");
    const input = this.element(settings.options ? "select" : settings.rows ? "textarea" : "input");
    if (settings.options) {
      for (const [value, text] of settings.options) {
        const option = this.element("option", text);
        option.value = value;
        input.append(option);
      }
    } else if (settings.rows) {
      input.rows = settings.rows;
      input.spellcheck = false;
    } else {
      input.type = settings.type || "text";
      input.autocomplete = "off";
      input.spellcheck = false;
    }
    if (settings.value !== undefined) input.value = settings.value;
    if (settings.placeholder) input.placeholder = settings.placeholder;
    if (settings.required) input.required = true;
    input.checked = !!settings.checked;
    wrapper.append(input);
    form.append(wrapper);
    return input;
  },

  form(body) {
    const form = this.element("form");
    body.append(form);
    return form;
  },

  submit(form, label, callback) {
    const button = this.element("button", label, "git-primary");
    button.type = "submit";
    form.append(button);
    form.onsubmit = event => {
      event.preventDefault();
      if (form.reportValidity()) callback();
    };
    return button;
  },

  actions(body, buttons) {
    const row = this.element("div", "", "git-tools-actions");
    row.append(...buttons);
    body.append(row);
  },

  showRemotes() {
    this.renderRemotes(this.open("remotes", "远程仓库"));
  },

  renderRemotes(body) {
    const state = sourceControl.state;
    body.replaceChildren();
    this.actions(body, [this.button("添加远程仓库", () => this.remoteForm("remoteAdd"), true)]);
    const list = this.element("div", "", "git-tools-list");
    body.append(list);
    for (const remote of state.remotes ?? []) {
      const card = this.element("article");
      card.append(this.element("strong", remote.name));
      card.append(this.element("p", remote.fetch === remote.push ? (remote.fetch || "未设置地址") :
        "获取  " + (remote.fetch || "—") + "\n推送  " + (remote.push || "—")));
      this.actions(card, [
        this.button("编辑地址", () => this.remoteForm("remoteEdit", remote)),
        this.button("重命名", () => this.remoteForm("remoteRename", remote)),
        this.button("移除", () => this.remoteForm("remoteRemove", remote))
      ]);
      list.append(card);
    }
    if (!list.children.length) list.append(this.element("p", "当前仓库还没有远程地址。"));
    const form = this.form(body);
    const tracking = state.remoteBranches ?? [];
    const upstream = this.field(form, "当前分支的上游", { options: [
      ["", "选择远程分支"], ...tracking.map(branch => [branch, branch])
    ], value: tracking.includes(state.tracking?.label) ? state.tracking.label : "", required: true });
    const button = this.submit(form, "设置上游", () => sourceControl.run("setUpstream", { upstream: upstream.value }));
    if (!tracking.length || state.detached || !state.hasHead) {
      upstream.disabled = button.disabled = true;
      form.prepend(this.element("p", "已有本地提交且 Fetch 到远程分支后，可以设置上游。"));
    }
    if (state.tracking?.remote) {
      this.actions(body, [this.button("取消上游跟踪", () => sourceControl.run("unsetUpstream"))]);
    }
  },

  remoteForm(action, remote, continuePush = false) {
    const labels = { remoteAdd: "添加远程仓库", remoteEdit: "编辑远程地址",
      remoteRename: "重命名远程仓库", remoteRemove: "移除远程仓库" };
    const body = this.open(continuePush ? "publishRemote" : "remoteForm", labels[action]);
    if (continuePush) body.append(this.element("p", "添加远程地址后，即可选择要推送的分支。"));
    const form = this.form(body);
    const name = action === "remoteAdd"
      ? this.field(form, "名称", { value: sourceControl.state.remotes?.length ? "" : "origin", required: true })
      : null;
    const newName = action === "remoteRename"
      ? this.field(form, "新名称", { value: remote.name, required: true }) : null;
    const address = ["remoteAdd", "remoteEdit"].includes(action)
      ? this.field(form, "仓库地址", { value: remote?.fetch ?? "", required: true,
          placeholder: "https://… 或 git@主机:仓库路径" })
      : null;
    const kind = action === "remoteEdit"
      ? this.field(form, "要修改的地址", { options: [["fetch", "获取地址"], ["push", "推送地址"]] }) : null;
    if (kind) kind.onchange = () => { address.value = remote[kind.value] || ""; };
    if (action === "remoteRemove") {
      form.append(this.element("p", "移除本地配置中的 " + remote.name + " 和它的远程跟踪引用？"));
    }
    this.submit(form, continuePush ? "添加并继续推送" : labels[action], () => sourceControl.run(action, {
      remote: remote?.name ?? name.value.trim(), url: address?.value.trim() ?? "",
      newName: newName?.value.trim() ?? "", pushURL: kind?.value === "push"
    }));
    this.actions(body, [this.button("返回远程仓库", () => this.showRemotes())]);
  },

  sync(action, draft = {}) {
    const state = sourceControl.state;
    if (!state?.repository && action === "push") {
      const body = this.open("publishInit", "发布本地代码");
      body.append(this.element("p", "先将当前项目初始化为本地 Git 仓库，再添加远程地址并推送。"));
      this.actions(body, [this.button("初始化本地仓库并继续", () => sourceControl.run("init"), true)]);
      return;
    }
    if (!state.remotes?.length) {
      return action === "push" ? this.remoteForm("remoteAdd", null, true) : this.showRemotes();
    }
    const labels = { fetch: "Fetch · 获取", pull: "Pull · 拉取", push: "Push · 推送" };
    const firstCommit = action === "push" && !state.hasHead;
    const body = this.open(firstCommit ? "publish" : "sync", labels[action]);
    if (action !== "fetch" && state.detached) {
      body.append(this.element("p", "请先切换到本地分支。"));
      return;
    }
    if (firstCommit && (!state.changes.length || state.changes.some(change => change.conflict))) {
      const message = state.changes.length ? "请先解决合并冲突，再提交并推送。" : "项目中还没有可提交的文件。";
      body.append(this.element("p", message));
      return;
    }
    const form = this.form(body);
    const tracking = state.tracking;
    const names = state.remotes.map(remote => remote.name);
    const defaultRemote = names.includes(draft.remote) ? draft.remote :
      names.includes(tracking?.remote) ? tracking.remote : names.includes("origin") ? "origin" : names[0];
    const remote = this.field(form, "远程仓库", { options: names.map(name => [name, name]), value: defaultRemote });
    const address = this.element("p");
    form.append(address);
    const branch = action === "fetch" ? null : this.field(form, action === "push" ? "目标分支名称" : "远程分支", { required: true });
    const branchChoices = branch ? this.field(form, "从已获取的分支选择", { options: [["", "选择分支"]] }) : null;
    const strategy = action === "pull" ? this.field(form, "拉取策略", { options: [
      ["ff", "仅快进"], ["merge", "合并"], ["rebase", "变基"]
    ] }) : null;
    const upstream = action === "push" ? this.field(form, "将目标设为上游分支", {
      type: "checkbox", checked: draft.setUpstream ?? !tracking?.remote
    }) : null;
    const prune = action === "fetch" ? this.field(form, "清理远程已删除的跟踪分支", { type: "checkbox" }) : null;
    const refreshTarget = () => {
      const selected = state.remotes.find(item => item.name === remote.value);
      address.textContent = (action === "push" ? selected?.push : selected?.fetch) || "";
      if (!branch) return;
      branch.value = tracking?.remote === remote.value ? tracking.branch : state.branch;
      const prefix = remote.value + "/";
      const choices = (state.remoteBranches ?? []).filter(ref => ref.startsWith(prefix)).map(ref => ref.slice(prefix.length));
      branchChoices.replaceChildren(this.element("option", "选择分支"));
      branchChoices.firstElementChild.value = "";
      for (const name of choices) {
        const option = this.element("option", name);
        option.value = name;
        branchChoices.append(option);
      }
      branchChoices.parentElement.classList.toggle("is-hidden", !choices.length);
    };
    remote.onchange = refreshTarget;
    if (branchChoices) branchChoices.onchange = () => {
      if (branchChoices.value) branch.value = branchChoices.value;
    };
    refreshTarget();
    if (branch && draft.remote === remote.value && draft.branch) branch.value = draft.branch;
    if (action === "push") {
      form.prepend(this.element("p", "推送本地分支 " + state.branch + "。如果远程尚无目标分支，首次推送会创建它。"));
    }
    const staged = firstCommit ? state.changes.filter(change => sourceControl.hasChange(change, "staged")).length : 0;
    const message = firstCommit ? this.field(form, "首次提交信息", {
      rows: 2, required: true, value: draft.message ?? $("gitMessage").value, placeholder: "例如：首次提交"
    }) : null;
    if (staged) form.append(this.element("p", "首次提交将包含 " + staged + " 项已暂存的变更。"));
    const stageAll = firstCommit && !staged ? this.field(form, "暂存工作区全部 " + state.changes.length + " 项变更", {
      type: "checkbox", required: true
    }) : null;
    this.submit(form, firstCommit ? "创建首次提交并推送" : action === "push" && !tracking?.remote ?
      "推送分支" : labels[action], () => {
      const payload = {
        remote: remote.value, branch: branch?.value.trim() ?? "", strategy: strategy?.value ?? "",
        setUpstream: upstream?.checked ?? false, prune: prune?.checked ?? false
      };
      if (firstCommit) {
        const text = message.value.trim();
        if (!text) { this.output("请输入首次提交信息。", true); message.focus(); return; }
        if (stageAll && !stageAll.checked) return;
        this.publishDraft = { ...payload, message: text };
        payload.initialCommit = stageAll ? { message: text, stageAllCount: state.changes.length } :
          { message: text, stagedCount: staged };
      }
      sourceControl.run(action, payload);
    });
  },

  showHistory() {
    const body = this.open("history", "提交历史");
    body.textContent = "正在读取提交历史…";
    this.historyId = sourceControl.request("history");
  },

  receiveHistory(event) {
    if (this.mode !== "history" || event.id !== this.historyId) return;
    const body = $("gitToolsContent");
    body.replaceChildren();
    if (event.error) return this.output(event.error, true);
    const entries = (event.history || "").split("\n").filter(Boolean);
    if (!entries.length) body.append(this.element("p", "还没有提交记录。"));
    for (const entry of entries) {
      const [hash, date, author, refs, message] = entry.split("\0");
      const row = this.element("div", "", "git-log-entry");
      row.append(this.element("strong", message || "(无提交信息)"),
        this.element("small", [hash, date, author, refs?.trim()].filter(Boolean).join(" · ")));
      this.actions(row, [
        this.button("查看提交", () => this.showCommit(hash)),
        this.button("拣选", () => this.showPreset("拣选提交", "提交哈希", value => ["cherry-pick", value], hash)),
        this.button("撤销提交", () => this.showPreset("创建撤销提交", "提交哈希", value => ["revert", "--no-edit", value], hash))
      ]);
      body.append(row);
    }
  },

  showCommit(hash) {
    this.open("preset", "提交 " + hash);
    sourceControl.run("gitCommand", { arguments: ["show", "--stat", "--patch", hash] });
  },

  showPreset(title, field, argumentsFor, initial = "", action = "gitCommand", note = "") {
    const body = this.open("preset", title);
    if (note) body.append(this.element("p", note));
    const form = this.form(body);
    const input = field ? this.field(form, field, { value: initial, required: true }) : null;
    this.submit(form, title, () => {
      const value = input?.value.trim();
      if (input && (!value || value.startsWith("-"))) return this.output("请输入有效的值。", true);
      sourceControl.run(action, action === "gitCommand" ? { arguments: argumentsFor(value) } : { branch: value });
    });
    input?.focus();
  },

  presetGroups() {
    return [
      ["分支", [
        ["新建本地分支", "分支名称", null, "", "createBranch"],
        ["检出远程分支", "远程分支，如 origin/main", value => ["switch", "--track", "refs/remotes/" + value]],
        ["重命名当前分支", "新名称", value => ["branch", "-m", "--", value]],
        ["删除已合并的本地分支", "分支名称", value => ["branch", "-d", "--", value]],
        ["合并分支", "分支或提交", value => ["merge", "--no-edit", "--", value]],
        ["变基到分支", "分支或提交", value => ["rebase", "--", value]]
      ]],
      ["暂藏与冲突", [
        ["暂藏工作区（含未跟踪文件）", null, () => ["stash", "push", "--include-untracked"]],
        ["列出暂藏", null, () => ["stash", "list"]],
        ["应用暂藏", "暂藏引用", value => ["stash", "apply", value], "stash@{0}"],
        ["弹出暂藏", "暂藏引用", value => ["stash", "pop", value], "stash@{0}"],
        ["继续变基", null, () => ["rebase", "--continue"]],
        ["中止变基", null, () => ["rebase", "--abort"]],
        ["完成合并", null, () => ["merge", "--continue"]],
        ["中止合并", null, () => ["merge", "--abort"]],
        ["继续拣选", null, () => ["cherry-pick", "--continue"]],
        ["中止拣选", null, () => ["cherry-pick", "--abort"]],
        ["继续撤销提交", null, () => ["revert", "--continue"]],
        ["中止撤销提交", null, () => ["revert", "--abort"]]
      ]],
      ["标签与其他操作", [
        ["创建标签", "标签名称", value => ["tag", "--", value]],
        ["列出标签", null, () => ["tag", "--list"]],
        ["推送标签", "远程名和标签（以空格隔开）", value => {
          const [remote, tag] = value.split(/\s+/, 2);
          return ["push", "--", remote, "refs/tags/" + (tag || "")];
        }],
        ["删除本地标签", "标签名称", value => ["tag", "--delete", "--", value]],
        ["回退工作区中指定文件的修改", "相对于仓库根目录的文件路径",
          value => ["--literal-pathspecs", "restore", "--", value], "", "gitCommand", "用暂存区的版本覆盖所填文件的工作区内容。"],
        ["重置提交并保留暂存内容", "目标提交", value => ["reset", "--soft", value, "--"]],
        ["拣选提交", "提交哈希", value => ["cherry-pick", value]],
        ["创建撤销提交", "提交哈希", value => ["revert", "--no-edit", value]]
      ]]
    ];
  },

  showSwitchBranch() {
    const state = sourceControl.state;
    const choices = state.branches.filter(branch => branch !== state.branch);
    if (!choices.length) return;
    const body = this.open("switchBranch", "切换本地分支");
    const form = this.form(body);
    const branch = this.field(form, "分支", { options: choices.map(name => [name, name]) });
    this.submit(form, "切换分支", () => sourceControl.run("switch", { branch: branch.value }));
    branch.focus();
  },

  rootMenu() {
    const state = sourceControl.state;
    const refresh = { label: "刷新变更", select: () => sourceControl.refresh() };
    const clone = { label: "克隆 Git 仓库…", select: () => this.showClone() };
    const entries = (title, section = title) => ({ label: title, section });
    if (!root) return [clone];
    if (!state?.repository) {
      return [refresh, {
        label: "发布本地代码…", select: () => this.sync("push"), disabled: state?.repository !== false
      }, {
        label: "初始化仓库", select: () => sourceControl.run("init"), disabled: state?.repository !== false
      }, clone];
    }
    return [
      { label: "Fetch · 获取…", select: () => this.sync("fetch") },
      { label: "Pull · 拉取…", select: () => this.sync("pull") },
      { label: "Push · 推送…", select: () => this.sync("push") },
      { label: "远程仓库…", select: () => this.showRemotes() },
      { label: "提交历史…", select: () => this.showHistory() },
      null,
      entries("提交与暂存"),
      ...this.presetGroups().map(([name]) => entries(name)),
      null,
      refresh,
      clone,
      { label: "运行 Git 命令…", select: () => this.advanced() }
    ];
  },

  sectionMenu(section) {
    const state = sourceControl.state;
    const items = section === "提交与暂存" ? [
      { label: "提交暂存变更", select: () => { this.close(); sourceControl.commit(); } },
      { label: "暂存全部", select: () => { this.close(); sourceControl.run("stage"); },
        disabled: !state.changes.some(change => sourceControl.hasChange(change, "working")) },
      { label: "取消暂存全部", select: () => { this.close(); sourceControl.run("unstage"); },
        disabled: !state.changes.some(change => sourceControl.hasChange(change, "staged")) }
    ] : this.presetGroups().find(([name]) => name === section)[1].map(item => ({
      label: item[0], select: () => this.showPreset(...item), disabled: item[4] === "createBranch" && !state.hasHead
    }));
    if (section === "分支") items.unshift({
      label: "切换本地分支…", select: () => this.showSwitchBranch(),
      disabled: !state.branches.some(branch => branch !== state.branch)
    });
    return [{ label: "‹  返回全部操作", select: () => this.openMenu() }, null, ...items];
  },

  openMenu(section = "", focusLast = false) {
    const menu = $("gitMenu");
    this.menuSection = section;
    const entries = section ? this.sectionMenu(section) : this.rootMenu();
    menu.replaceChildren(...entries.map(entry => {
      if (!entry) {
        const separator = this.element("div", "", "git-menu-separator");
        separator.setAttribute("role", "separator");
        return separator;
      }
      const item = this.element("button", entry.label, "git-menu-item");
      item.type = "button";
      item.tabIndex = -1;
      item.setAttribute("role", "menuitem");
      item.disabled = !!entry.disabled;
      if (entry.section) {
        item.dataset.section = entry.section;
        item.setAttribute("aria-haspopup", "menu");
        const arrow = this.element("span", "›");
        arrow.setAttribute("aria-hidden", "true");
        item.append(arrow);
      }
      item.onclick = () => {
        if (entry.section) return this.openMenu(entry.section);
        this.closeMenu(true);
        entry.select();
      };
      return item;
    }));
    menu.classList.remove("is-hidden");
    $("gitMore").setAttribute("aria-expanded", "true");
    this.positionMenu();
    menu.scrollTop = 0;
    const items = [...menu.querySelectorAll("button:not(:disabled)")];
    (focusLast ? items.at(-1) : items[0])?.focus();
  },

  closeMenu(focusTrigger = false) {
    $("gitMenu").classList.add("is-hidden");
    $("gitMore").setAttribute("aria-expanded", "false");
    this.menuSection = "";
    if (focusTrigger) $("gitMore").focus();
  },

  positionMenu() {
    const menu = $("gitMenu");
    if (menu.classList.contains("is-hidden")) return;
    const anchor = $("gitMore").getBoundingClientRect();
    const edge = 8;
    const top = anchor.bottom + 5;
    const left = Math.max(edge, Math.min(anchor.right - menu.offsetWidth, innerWidth - menu.offsetWidth - edge));
    menu.style.left = left + "px";
    menu.style.top = top + "px";
    menu.style.maxHeight = Math.max(0, innerHeight - top - edge) + "px";
  },

  menuKey(event) {
    if (event.key === "Escape" || event.key === "ArrowLeft") {
      event.preventDefault();
      if (this.menuSection) {
        const section = this.menuSection;
        this.openMenu();
        [...$("gitMenu").querySelectorAll("[data-section]")].find(item => item.dataset.section === section)?.focus();
      } else {
        this.closeMenu(true);
      }
      return;
    }
    if (event.key === "Tab") return this.closeMenu(true);
    if (event.key === "ArrowRight" && event.target.dataset.section) {
      event.preventDefault();
      this.openMenu(event.target.dataset.section);
      return;
    }
    const items = [...$("gitMenu").querySelectorAll("button:not(:disabled)")];
    const index = items.indexOf(document.activeElement);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
        (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }
  },

  showClone() {
    const body = this.open("clone", "克隆 Git 仓库");
    if (this.cloning) return this.output("正在克隆仓库…");
    this.cloneFolder = "";
    const form = this.form(body);
    const address = this.field(form, "仓库地址", { required: true, placeholder: "https://… 或 git@主机:仓库路径" });
    const name = this.field(form, "新建文件夹名称", { required: true });
    address.onchange = () => {
      if (name.value) return;
      name.value = address.value.trim().replace(/\/+$/, "").split(/[:/]/).at(-1)?.replace(/\.git$/, "") || "";
    };
    form.append(this.button("选择目标文件夹的上一级目录…", () => bridge("chooseGitCloneFolder")));
    const destination = this.element("p", "还未选择目录。");
    destination.id = "gitCloneDestination";
    form.append(destination);
    this.submit(form, "克隆并打开", () => {
      if (this.cloning) return;
      if (!this.cloneFolder) return this.output("请先选择目标文件夹的上一级目录。", true);
      this.cloning = true;
      this.output("正在克隆仓库…");
      this.setBusy(true);
      bridge("gitClone", { address: address.value.trim(), name: name.value.trim(), folder: this.cloneFolder });
    });
  },

  receiveClone(event) {
    if (event.type === "gitCloneFolder") {
      if (this.mode !== "clone" || !$("gitCloneDestination")) return;
      this.cloneFolder = event.path;
      $("gitCloneDestination").textContent = event.path;
      return;
    }
    this.cloning = false;
    if (event.error) {
      if (this.mode !== "clone") return notice(event.error);
      if (!$("gitCloneDestination")) this.showClone();
      this.setBusy(false);
      this.output(event.error, true);
    } else {
      this.close();
      notice("仓库已克隆");
    }
  },

  advanced() {
    const body = this.open("advanced", "运行 Git 命令");
    body.append(this.element("p", "第一行填写子命令，其余每行一个参数。空格会保留在同一个参数中。"));
    const form = this.form(body);
    const input = this.field(form, "命令和参数", { rows: 5, required: true, placeholder: "log\n--oneline\n-10" });
    this.submit(form, "运行", () => {
      const args = input.value.split(/\r?\n/).filter(line => line.length);
      if (!args.length) return this.output("请输入 Git 子命令及参数。", true);
      sourceControl.run("gitCommand", { arguments: args });
    });
    this.actions(body, [this.button("交互运行（打开终端）", () => {
      if (sourceControl.operation) return;
      const args = input.value.split(/\r?\n/).filter(line => line.length);
      if (!args.length) return this.output("请输入 Git 子命令及参数。", true);
      const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
      this.close();
      terminalUI.runCommand(["git", "-C", sourceControl.state.directory, ...args].map(quote).join(" "));
    })]);
  },

  bind() {
    const trigger = $("gitMore");
    const menu = $("gitMenu");
    trigger.onclick = () => menu.classList.contains("is-hidden") ? this.openMenu() : this.closeMenu();
    trigger.onkeydown = event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      this.openMenu("", event.key === "ArrowUp");
    };
    menu.onkeydown = event => this.menuKey(event);
    document.addEventListener("pointerdown", event => {
      if (!menu.contains(event.target) && !trigger.contains(event.target)) this.closeMenu();
    });
    window.addEventListener("resize", () => this.positionMenu());
    $("gitToolsClose").onclick = () => this.close();
    $("gitTools").onkeydown = event => { if (event.key === "Escape") this.close(); };
  }
};
