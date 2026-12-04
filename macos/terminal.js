// xterm marks every keydown (including a lone Shift) as "seen" until keyup, and ignores IME
// input events while that flag is set. Under a Chinese IME the full-width punctuation for
// Shift+key (？！：) is inserted while Shift is still held, so the first one was dropped.
// Clearing the flag on modifier-only keydowns lets that input through.
function a8AllowIMEAfterModifier(term) {
  term.attachCustomKeyEventHandler(event => {
    if (event.type === "keydown" && ["Shift", "Control", "Alt", "Meta"].includes(event.key) && term._core) {
      term._core._keyDownSeen = false;
    }
    return true;
  });
}

function a8TerminalTheme(chat = false) {
  const palette = document.documentElement.dataset.theme;
  if (palette === "light") {
    return {
      background: "#fbfcfe", foreground: "#1d2b3d", cursor: "#234f91", selectionBackground: "#bfd4f3",
      black: "#222e40", red: "#a4263c", green: "#2e6635", yellow: "#815116",
      blue: "#2358a0", magenta: "#8043a5", cyan: "#286678", white: "#536479",
      brightBlack: "#536479", brightRed: "#a4263c", brightGreen: "#2e6635", brightYellow: "#815116",
      brightBlue: "#2358a0", brightMagenta: "#8043a5", brightCyan: "#286678", brightWhite: "#1d2b3d"
    };
  }
  const theme = {
    background: palette === "navy" ? "#132030" : chat ? "#1b1c20" : "#1a1b1f",
    foreground: "#d5d9e1", cursor: "#dbe4f3", selectionBackground: "#4a638c88"
  };
  if (chat) return theme;
  return {
    ...theme, black: "#24262b", red: "#e2777a", green: "#a8c994", yellow: "#dfc189",
    blue: "#8eb9ef", magenta: "#c7a2e5", cyan: "#82c5cc", white: "#d5d9e1"
  };
}

class A8TerminalUI {
  constructor(bridge, showProjectHint, platform) {
    this.bridge = bridge;
    this.sessions = new Map();
    this.active = "";
    this.splitId = "";
    this.project = "";
    this.sequence = 0;
    this.profile = platform === "win32" ? "powershell" : platform === "linux" ? "shell" : "zsh";
    this.panel = document.getElementById("terminal");
    this.tabs = document.getElementById("terminalTabs");
    this.views = document.getElementById("terminalViews");
    this.tabs.onclick = event => {
      const close = event.target.closest("[data-close-terminal]");
      if (close) { this.kill(close.dataset.closeTerminal); return; }
      const tab = event.target.closest("[data-terminal]");
      if (tab) this.activate(tab.dataset.terminal);
    };
    document.getElementById("newTerminal").onclick = () => {
      if (!this.project) return showProjectHint("newTerminal");
      this.add(this.project);
    };
    const profileMenu = document.getElementById("terminalProfileMenu");
    if (platform === "win32" || platform === "linux") {
      const profiles = profileMenu.querySelectorAll("[data-shell]");
      profiles[0].dataset.shell = this.profile;
      profiles[0].textContent = platform === "linux" ? "默认 Shell" : "PowerShell";
      profiles[1].classList.add("is-hidden");
    }
    document.getElementById("terminalProfileButton").onclick = () => {
      if (!this.project) return showProjectHint("terminalProfileButton");
      profileMenu.classList.toggle("is-hidden");
    };
    profileMenu.onclick = event => {
      const option = event.target.closest("[data-shell]");
      if (!option) return;
      this.profile = option.dataset.shell;
      profileMenu.classList.add("is-hidden");
      this.add(this.project, this.profile);
    };
    document.getElementById("splitTerminal").onclick = () => {
      if (!this.project) return showProjectHint("splitTerminal");
      this.split();
    };
    document.getElementById("killTerminal").onclick = () => this.kill(this.active);
    document.getElementById("clearTerminal").onclick = () => this.clearActive();
    document.getElementById("maximizeTerminal").onclick = () => this.maximize();
    document.getElementById("hideTerminal").onclick = () => this.hide();
    new ResizeObserver(() => this.fitAll()).observe(this.views);
  }

  add(project, shell = this.profile, cwd = "", runFile) {
    if (!project) return;
    this.project = project;
    this.show();
    const id = `terminal-${Date.now()}-${++this.sequence}`;
    const element = document.createElement("div");
    element.className = "terminal-view";
    this.views.append(element);
    const term = new Terminal({
      cursorBlink: true, cursorStyle: "block", fontSize: 13,
      fontFamily: "SFMono-Regular, Menlo, Consolas, monospace",
      lineHeight: 1.2, scrollback: 5000, allowTransparency: false,
      macOptionClickForcesSelection: true, theme: a8TerminalTheme()
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(element);
    term.attachCustomKeyEventHandler(event => {
      if (event.type === "keydown" && ["Shift", "Control", "Alt", "Meta"].includes(event.key) && term._core) {
        term._core._keyDownSeen = false;
      }
      const split = !event.altKey && (
        (event.metaKey && !event.ctrlKey && !event.shiftKey && (event.code === "Backslash" || event.key === "\\")) ||
        (event.ctrlKey && event.shiftKey && !event.metaKey && event.code === "Digit5")
      );
      if (!split) return true;
      event.preventDefault();
      if (event.type === "keydown" && !event.repeat) this.split();
      return false;
    });
    term.onData(data => {
      const session = this.sessions.get(id);
      if (session?.started) this.bridge("terminalInput", { id, data });
      else if (session) session.pendingInput += data;
    });
    this.sessions.set(id, { id, shell, name: `${shell} ${this.sequence}`, term, fit, element, exited: false,
                            started: false, pendingInput: "" });
    this.active = id;
    this.render();
    requestAnimationFrame(() => {
      if (!this.sessions.has(id)) return;
      fit.fit();
      this.bridge("startTerminal", { project, id, shell, cwd, cols: term.cols, rows: term.rows, ...(runFile ? { runFile } : {}) });
      term.focus();
    });
    return id;
  }

  showOrCreate(project) {
    this.show();
    if (!project) return;
    if (!this.sessions.size) this.add(project);
    else this.sessions.get(this.active)?.term.focus();
  }

  activate(id) {
    if (!this.sessions.has(id)) return;
    this.active = id;
    this.render();
    this.sessions.get(id).term.focus();
  }

  split() {
    if (!this.project) return;
    if (this.splitId) {
      this.splitId = "";
      this.render();
      return;
    }
    const first = this.active;
    const second = this.add(this.project, this.sessions.get(first)?.shell ?? this.profile);
    this.splitId = first;
    this.active = second;
    this.render();
  }

  kill(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    if (!session.exited) this.bridge("terminalTerminate", { id });
    session.term.dispose();
    session.element.remove();
    this.sessions.delete(id);
    if (this.splitId === id) this.splitId = "";
    if (this.active === id) this.active = [...this.sessions.keys()].at(-1) || "";
    this.render();
  }

  clearActive() {
    const session = this.sessions.get(this.active);
    if (!session) return;
    // Clear after output already queued in xterm, so it cannot reappear after clearing.
    session.term.write("", () => {
      if (this.sessions.has(session.id)) session.term.clear();
    });
  }

  stopAll() {
    for (const id of [...this.sessions.keys()]) this.kill(id);
    this.project = "";
    this.splitId = "";
  }

  write(id, base64) {
    const session = this.sessions.get(id);
    if (!session) return;
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    session.term.write(bytes);
  }

  exit(id, code) {
    const session = this.sessions.get(id);
    if (!session) return;
    session.exited = true;
    session.term.write(`\r\n[进程已退出，代码 ${code}]\r\n`);
    this.render();
  }

  typeCommand(text) {
    this.showOrCreate(this.project);
    const session = this.sessions.get(this.active);
    if (!session) return;
    if (session.started) this.bridge("terminalInput", { id: this.active, data: text });
    else session.pendingInput += text;
  }

  runFile(project, file) {
    this.add(project, this.profile, "", file);
  }

  runCommand(text) {
    this.typeCommand(text + "\r");
  }

  started(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    session.started = true;
    if (session.pendingInput) {
      this.bridge("terminalInput", { id, data: session.pendingInput });
      session.pendingInput = "";
    }
  }

  fitAll() {
    if (this.panel.classList.contains("is-hidden")) return;
    for (const session of this.sessions.values()) {
      if (session.element.classList.contains("is-hidden")) continue;
      session.fit.fit();
      this.bridge("terminalResize", { id: session.id, cols: session.term.cols, rows: session.term.rows });
    }
  }

  render() {
    this.tabs.innerHTML = [...this.sessions.values()].map(session =>
      `<button class="terminal-tab ${session.id === this.active ? "active" : ""}" data-terminal="${session.id}">` +
      `<span class="term-icon">›_</span><span>${session.name}${session.exited ? " · 已退出" : ""}</span>` +
      `<span class="terminal-tab-close" data-close-terminal="${session.id}">×</span></button>`
    ).join("");
    for (const session of this.sessions.values()) {
      const visible = session.id === this.active || session.id === this.splitId;
      session.element.classList.toggle("is-hidden", !visible);
      session.element.classList.toggle("split", !!this.splitId);
    }
    requestAnimationFrame(() => this.fitAll());
  }

  show() {
    this.panel.classList.remove("is-hidden");
    requestAnimationFrame(() => this.fitAll());
  }

  hide() {
    this.panel.classList.add("is-hidden");
    this.panel.classList.remove("maximized");
  }

  toggle(project) {
    if (this.panel.classList.contains("is-hidden")) this.showOrCreate(project);
    else this.hide();
  }

  maximize() {
    this.show();
    this.panel.classList.toggle("maximized");
    requestAnimationFrame(() => this.fitAll());
  }
}
