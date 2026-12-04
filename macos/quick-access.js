const quickAccess = (() => {
  const titles = { files: "快速打开文件", commands: "命令面板", shortcuts: "键盘快捷键", models: "选择 AI 模型" };
  const placeholders = {
    files: "输入文件名或路径", commands: "搜索命令", shortcuts: "搜索命令或按键", models: "搜索当前 CLI 可用的模型"
  };
  let mode, entries, selected;
  let commands = [];

  function open(nextMode) {
    const dialog = $("quickAccess");
    const input = $("quickAccessInput");
    mode = nextMode;
    $("quickAccessTitle").textContent = titles[mode];
    input.placeholder = placeholders[mode];
    input.value = "";
    if (!dialog.open) dialog.showModal();
    render();
    input.focus();
    if (mode === "models") modelManager.refreshA8Catalog();
  }

  function render(highlightedModel) {
    const input = $("quickAccessInput");
    const terms = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = value => terms.every(term => value.toLowerCase().includes(term));
    if (mode === "files") {
      entries = files.filter(path => !path.endsWith("/") && matches(path)).sort((a, b) => {
        const query = terms[0] ?? "";
        const rank = path => path.split("/").at(-1).toLowerCase().startsWith(query) ? 0 : 1;
        return rank(a) - rank(b) || a.localeCompare(b);
      }).slice(0, 80).map(path => ({
        title: path.split("/").at(-1), detail: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
        icon: A8FileIcons.file(path), path
      }));
    } else if (mode === "models") {
      entries = Array.from($("ideModelSelect").options)
        .filter(option => option.value && !option.disabled && matches(option.textContent))
        .map(option => ({ title: option.textContent, model: option.value }));
    } else {
      entries = commands.filter(command => (mode !== "shortcuts" || command.shortcut) &&
        matches([command.title, command.group, command.shortcut, command.action].join(" ")))
        .map(command => ({ ...command, detail: command.group }));
    }
    const list = $("quickAccessResults");
    list.innerHTML = entries.map((entry, index) => {
      return '<div id="quickAccessOption-' + index + '" class="quick-access-option" role="option" aria-selected="false" data-index="' + index +
        '"><span class="quick-access-entry">' + (entry.icon ?? "") + '<span><strong>' + escape(entry.title) +
        '</strong>' + (entry.detail ? '<small>' + escape(entry.detail) + '</small>' : '') + '</span></span>' +
        (entry.shortcut ? '<kbd>' + escape(entry.shortcut) + '</kbd>' : '') + '</div>';
    }).join("");
    $("quickAccessEmpty").textContent = entries.length ? "" :
      mode === "files" && !root ? "请先打开项目文件夹" : "没有匹配结果";
    const active = mode === "models" ? entries.findIndex(entry => entry.model === (highlightedModel ?? $("ideModelSelect").value)) : -1;
    highlight(entries.length ? Math.max(active, 0) : -1);
  }

  function highlight(index) {
    const list = $("quickAccessResults");
    list.children[selected]?.setAttribute("aria-selected", "false");
    selected = index;
    const option = list.children[selected];
    if (option) {
      option.setAttribute("aria-selected", "true");
      $("quickAccessInput").setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({ block: "nearest" });
    } else {
      $("quickAccessInput").removeAttribute("aria-activedescendant");
    }
  }

  function choose(index) {
    const entry = entries[index];
    if (!entry) return;
    $("quickAccess").close();
    if (entry.path) navigateToFile(entry.path);
    else if (entry.model) {
      const select = $("ideModelSelect");
      if (select.disabled || select.value === entry.model || !Array.from(select.options).some(option => option.value === entry.model)) return;
      select.value = entry.model;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    } else bridge("runMenuCommand", { action: entry.action });
  }

  function bind() {
    const input = $("quickAccessInput");
    input.oninput = () => render();
    input.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        $("quickAccess").close();
        return;
      }
      if (!entries.length) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        highlight((selected + direction + entries.length) % entries.length);
      } else if (event.key === "Enter") {
        event.preventDefault();
        choose(selected);
      }
    };
    $("quickAccessResults").onclick = event => {
      const option = event.target.closest("[data-index]");
      if (option) choose(Number(option.dataset.index));
    };
    $("quickAccessClose").onclick = () => $("quickAccess").close();
  }

  return {
    open, bind,
    refreshFiles() {
      if ($("quickAccess").open && mode === "files") render();
    },
    refreshModels() {
      if ($("quickAccess").open && mode === "models") render(entries[selected]?.model);
    },
    receive(items) {
      commands = items;
      if ($("quickAccess").open && mode !== "files") render();
    }
  };
})();
