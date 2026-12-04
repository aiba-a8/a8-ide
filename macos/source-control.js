const sourceControl = {
  sequence: 0,
  state: null,
  statusId: null,
  operation: null,
  diffId: null,
  reloadProject: null,

  get visible() { return !$("gitPanel").classList.contains("is-hidden"); },
  get switching() { return this.operation?.updatesFiles || this.reloadProject === root; },

  open() {
    modelManager.close();
    hidePluginPage();
    revealExplorer();
    activateRail("gitButton");
    $("sidebarTitle").textContent = "源代码管理";
    for (const id of ["files", "fileActions", "projectSearchPanel"]) $(id).classList.add("is-hidden");
    for (const id of ["gitPanel", "gitActions"]) $(id).classList.remove("is-hidden");
    if (!root) {
      this.render();
      return showProjectHint("gitButton");
    }
    this.refresh();
  },

  hide() {
    $("gitPanel").classList.add("is-hidden");
    $("gitActions").classList.add("is-hidden");
    this.closeDiff();
    this.closeCommitConfirmation();
    gitTools.closeMenu();
    gitTools.close();
  },

  reset() {
    this.state = this.operation = this.statusId = this.reloadProject = null;
    $("editor").readOnly = false;
    $("gitMessage").value = "";
    $("gitFeedback").textContent = "";
    this.hide();
    this.render();
  },

  request(action, payload = {}) {
    if (!root) return null;
    const id = ++this.sequence;
    flushPendingSave();
    bridge("git", { project: root, action, id, ...payload });
    return id;
  },

  refresh() {
    if (!root || !this.visible || this.operation || this.statusId) return;
    this.statusId = this.request("status");
    if (!this.state) this.render();
  },

  run(action, payload) {
    if (this.operation) return;
    const updatesFiles = ["switch", "pull", "gitCommand"].includes(action);
    if (updatesFiles) $("editor").readOnly = true;
    this.operation = { action, id: this.request(action, payload), updatesFiles };
    this.closeCommitConfirmation();
    $("gitFeedback").removeAttribute("data-success");
    $("gitFeedback").textContent = "";
    this.closeDiff();
    this.updateControls();
    gitTools.started(action);
  },

  openDiff(change, group) {
    if (this.operation) return;
    gitTools.close();
    hidePluginPage();
    $("gitDiff").classList.remove("is-hidden");
    $("gitDiffTitle").textContent = change.path;
    $("gitDiffGroup").textContent = group === "staged" ? "已暂存" : "工作区";
    $("gitDiffContent").textContent = "正在读取差异…";
    $("gitDiffContent").scrollTop = 0;
    $("gitDiffContent").focus();
    this.diffId = this.request("diff", { path: change.path, group });
  },

  closeDiff() {
    this.diffId = null;
    $("gitDiff").classList.add("is-hidden");
  },

  receive(event) {
    if (event.project !== root) return;
    if (event.action === "history") return gitTools.receiveHistory(event);
    if (event.action === "diff") {
      if (event.id === this.diffId) this.renderDiff(event);
      return;
    }
    const operation = this.operation?.id === event.id ? this.operation : null;
    if (!operation && event.id !== this.statusId) return;
    if (operation) {
      this.operation = null;
      if (operation.updatesFiles) {
        $("editor").readOnly = false;
        this.reloadProject = root;
        $("editor").disabled = true;
        bridge("listFiles", { project: root });
      }
    } else {
      this.statusId = null;
      if (this.operation) return;
    }
    if (event.error) {
      if (operation) gitTools.finished(event);
      $("gitFeedback").removeAttribute("data-success");
      $("gitFeedback").textContent = event.error;
      this.render();
      if (operation) this.refresh();
      return;
    }
    if (operation || !this.state) $("gitFeedback").textContent = "";
    if (operation) gitTools.finished(event);
    const { id, project, action, type, output, ...state } = event;
    const keys = ["repository", "directory", "branch", "branches", "hasHead", "head", "changes",
      "path", "oldPath", "staged", "working", "conflict", "detached", "remotes",
      "name", "fetch", "push", "tracking", "remote", "label", "distance", "remoteBranches"];
    const unchanged = !operation && JSON.stringify(state, keys) === JSON.stringify(this.state, keys);
    if (unchanged) return;
    this.closeCommitConfirmation();
    const firstPush = event.action === "push" && this.state?.hasHead === false;
    this.state = state;
    if (firstPush) $("gitMessage").value = "";
    if (event.action === "commit") {
      $("gitMessage").value = "";
      $("gitFeedback").setAttribute("data-success", "");
      $("gitFeedback").textContent = event.head ? "提交成功 · " + event.head : "提交成功";
    }
    if (event.action === "switch" || event.action === "createBranch") {
      $("gitFeedback").textContent = "当前分支 · " + event.branch;
    }
    this.render();
    gitTools.update(event);
  },

  refreshOpenFiles() {
    if (this.reloadProject !== root) return;
    this.reloadProject = null;
    openedTabs = openedTabs.filter(path => files.includes(path));
    navigationHistory = [];
    forwardHistory = [];
    pendingJump = null;
    const next = openedTabs.includes(current) ? current : openedTabs.at(-1);
    current = "";
    imageData = "";
    $("editor").value = "";
    if (next) openFile(next, false);
    else {
      fileKind = "code";
      $("tab").textContent = "未打开文件";
      $("info").textContent = "选择文件开始编辑";
      selectView("edit");
      renderFiles();
      renderTabs();
    }
  },

  updateControls() {
    const busy = Boolean(this.operation);
    const committing = this.operation?.action === "commit";
    $("gitCommit").disabled = busy;
    $("gitCommit").textContent = committing ? "正在提交…" : "提交暂存变更";
    $("gitMessage").readOnly = committing;
    const hint = this.commitIssue()?.message ?? "";
    if ($("gitCommitHint").textContent !== hint) $("gitCommitHint").textContent = hint;
    $("gitMore").disabled = busy;
    for (const button of $("gitChanges").querySelectorAll("button")) button.disabled = busy;
  },

  commitIssue() {
    if (!this.state?.repository || this.operation) return null;
    const changes = this.state.changes;
    if (changes.some(change => change.conflict)) {
      return { message: "请先解决合并冲突，再暂存并提交。" };
    }
    if (!changes.length) return { message: "工作区没有可提交的变更。" };
    if (!$("gitMessage").value.trim()) return { message: "请输入提交信息。", focusMessage: true };
    if (!changes.some(change => this.hasChange(change, "staged"))) {
      return { message: "暂存区为空。可逐个暂存，或点击提交后确认暂存全部。", stageAll: true };
    }
    return null;
  },

  commit() {
    if (!this.state?.repository || this.operation) return;
    const issue = this.commitIssue();
    if (issue) {
      this.updateControls();
      if (issue.focusMessage) $("gitMessage").focus();
      else if (issue.stageAll) this.openCommitConfirmation();
      else {
        $("gitFeedback").removeAttribute("data-success");
        $("gitFeedback").textContent = issue.message;
      }
      return;
    }
    this.run("commit", { message: $("gitMessage").value.trim() });
  },

  openCommitConfirmation() {
    const count = this.state.changes.length;
    $("gitCommitQuestion").textContent = "将工作区的 " + count + " 项变更全部暂存并提交？";
    $("gitCommitConfirm").classList.remove("is-hidden");
    $("gitCommitAll").focus();
  },

  closeCommitConfirmation() {
    $("gitCommitConfirm").classList.add("is-hidden");
  },

  hasChange(change, group) {
    return group === "staged" ? !change.conflict && ![" ", "?"].includes(change.staged) : change.working !== " ";
  },

  group(group, title, action, label) {
    const entries = this.state.changes.filter(change => this.hasChange(change, group));
    const details = document.createElement("details");
    details.dataset.group = group;
    details.open = this.groupVisibility[group] ?? true;
    const summary = document.createElement("summary");
    const heading = document.createElement("span");
    heading.textContent = title + " · " + entries.length;
    summary.append(heading);
    details.append(summary);
    if (entries.length) {
      const toggleAll = this.actionButton(group === "staged" ? "−" : "+", label + "全部");
      toggleAll.onclick = event => { event.preventDefault(); this.run(action); };
      summary.append(toggleAll);
    }
    for (const change of entries) {
      const row = document.createElement("div");
      row.className = "git-row";
      const open = document.createElement("button");
      open.className = "git-file";
      open.title = change.oldPath ? change.oldPath + " → " + change.path : change.path;
      open.onclick = () => this.openDiff(change, group);
      const slash = change.path.lastIndexOf("/");
      const name = document.createElement("span");
      name.className = "git-file-name";
      name.textContent = change.path.slice(slash + 1);
      const directory = document.createElement("span");
      directory.className = "git-file-directory";
      directory.textContent = slash < 0 ? "" : change.path.slice(0, slash);
      const code = document.createElement("span");
      code.className = "git-code";
      code.dataset.code = change[group];
      code.textContent = change.conflict ? "!" : change[group] === "?" ? "U" : change[group];
      if (change.conflict) code.title = "合并冲突";
      open.append(name, directory, code);
      const toggle = this.actionButton(group === "staged" ? "−" : "+", label + " " + change.path);
      toggle.onclick = () => this.run(action, { path: change.path });
      row.append(open, toggle);
      details.append(row);
    }
    return details;
  },

  actionButton(text, label) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "git-icon";
    button.textContent = text;
    button.title = label;
    button.setAttribute("aria-label", label);
    return button;
  },

  render() {
    const repo = this.state?.repository;
    $("gitRepo").classList.toggle("is-hidden", !repo);
    $("gitEmpty").classList.toggle("is-hidden", !!repo);
    $("gitEmpty").textContent = !root ? "请选择项目，或从「…」菜单克隆仓库。" :
      repo === false ? "这个项目尚未初始化 Git 仓库" :
      this.statusId ? "正在读取 Git 状态…" : "";
    this.groupVisibility = Object.fromEntries(
      Array.from($("gitChanges").querySelectorAll("details"), details => [details.dataset.group, details.open])
    );
    const scrollTop = $("gitChanges").scrollTop;
    $("gitChanges").replaceChildren();
    if (repo) {
      const branch = $("gitBranch");
      branch.textContent = this.state.branch;
      branch.title = this.state.branch + " · " + this.state.directory;
      const { label, remote, branch: upstream, distance } = this.state.tracking ?? {};
      $("gitTracking").textContent = label || remote
        ? "上游 " + (label || remote + "/" + upstream) + (distance ? " " + distance : "")
        : this.state.detached ? "已分离 HEAD" : "当前分支尚未设置上游";
      if (this.state.changes.length) {
        $("gitChanges").append(
          this.group("staged", "已暂存", "unstage", "取消暂存"),
          this.group("working", "工作区", "stage", "暂存")
        );
      }
    }
    $("gitChanges").scrollTop = scrollTop;
    this.updateControls();
  },

  renderDiff(event) {
    const content = $("gitDiffContent");
    if (event.error || !event.diff) {
      content.textContent = event.error || "没有可显示的文本差异";
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const line of event.diff.split("\n")) {
      const row = document.createElement("span");
      row.className = "git-diff-line";
      if (line.startsWith("@@")) row.classList.add("context");
      else if (line.startsWith("+") && !line.startsWith("+++")) row.classList.add("added");
      else if (line.startsWith("-") && !line.startsWith("---")) row.classList.add("removed");
      row.textContent = line || " ";
      fragment.append(row);
    }
    if (event.truncated) fragment.append("差异较大，仅显示前 350,000 个字符。");
    content.replaceChildren(fragment);
  },

  bind() {
    $("gitButton").onclick = () => this.open();
    $("gitMessage").oninput = () => {
      this.closeCommitConfirmation();
      this.updateControls();
    };
    $("gitCommit").onclick = () => this.commit();
    $("gitCommitAll").onclick = () => {
      if ($("gitCommitConfirm").classList.contains("is-hidden") || !this.commitIssue()?.stageAll) return;
      this.run("commit", { message: $("gitMessage").value.trim(), stageAllCount: this.state.changes.length });
    };
    $("gitCommitCancel").onclick = () => {
      this.closeCommitConfirmation();
      $("gitCommit").focus();
    };
    $("gitDiffClose").onclick = () => this.closeDiff();
    $("gitDiff").onkeydown = event => {
      if (event.key === "Escape") this.closeDiff();
    };
    window.addEventListener("focus", () => this.refresh());
    setInterval(() => {
      if (!document.hidden) this.refresh();
    }, 5000);
  }
};
