const conversationPanel = {
  requests: new Map(),
  sequence: 0,
  viewRequest: 0,
  visible: false,
  project: '',
  records: [],
  current: null,
  memory: null,
  worker: null,
  permission: null,
  operation: null,
  writes: new WeakMap(),
  get pending() { return this.operation !== null; },

  async show(newConversation = false, focus = true) {
    if (!root) return showProjectHint('newSession');
    if (this.project !== root) {
      this.leave();
      this.project = root;
    }
    const request = ++this.viewRequest;
    const wasVisible = this.visible;
    this.present();
    if (newConversation && !this.pending) {
      void this.flush().catch(error => this.status(error.message));
      this.setHistory(false);
      this.create();
      if (focus) $('conversationPrompt').focus();
    } else if (!wasVisible && this.current) this.render(true);
    this.ready = this.refresh();
    try {
      await this.ready;
      if (request !== this.viewRequest || !this.visible) return;
      if (!this.current) {
        const record = this.records.find(item => !item.archived);
        if (record) await this.openRecord(record.id);
        else this.create();
      }
      if (focus && $('conversationHistory').hidden) $('conversationPrompt').focus();
    } catch (error) {
      if (request === this.viewRequest) this.status(error.message);
    }
  },

  present() {
    this.visible = true;
    activeSession = '';
    $('cli').disabled = this.pending;
    $('conversationPanel').hidden = false;
    $('chatMessage').classList.add('is-hidden');
    for (const item of cliTerminals.values()) item.element.classList.add('is-hidden');
  },

  hide() {
    this.visible = false;
    this.viewRequest++;
    $('conversationPanel').hidden = true;
    $('cli').disabled = false;
    $('newSession').disabled = false;
    this.setHistory(false);
  },

  setHistory(open) {
    $('conversationHistory').hidden = !open;
    $('conversationOpen').setAttribute('aria-expanded', String(open));
  },

  toggleHistory() {
    if (this.visible && !$('conversationHistory').hidden) {
      this.setHistory(false);
      $('conversationPrompt').focus();
      return;
    }
    if (!root) return showProjectHint('newSession');
    void this.show(false, false);
    this.setHistory(true);
  },

  leave() {
    this.cancel();
    this.stop();
    this.operation = null;
    this.project = '';
    this.records = [];
    this.current = null;
    this.memory = null;
    this.hide();
  },

  store(action, details = {}, project = this.project) {
    const request = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requests.delete(request);
        reject(new Error('读取本地对话超时。'));
      }, 6000);
      this.requests.set(request, { resolve, reject, timer });
      bridge('conversationStore', { project, request, action, ...details });
    });
  },

  receive(event) {
    if (event.type === 'conversationStore') {
      const request = this.requests.get(event.request);
      if (!request) return;
      clearTimeout(request.timer);
      this.requests.delete(event.request);
      if (event.error) request.reject(new Error(event.error));
      else request.resolve(event.result);
      return;
    }
    const worker = this.worker;
    if (event.id !== worker?.id) return;
    if (event.phase === 'data') {
      const bytes = Uint8Array.from(atob(event.data), character => character.charCodeAt(0));
      worker.agent.rpc.accept(worker.decoder.decode(bytes, { stream: true }));
    } else if (event.phase === 'started') {
      worker.started.resolve();
    } else if (event.phase === 'error' || event.phase === 'exit') {
      const message = event.message || 'CLI 对话进程已退出（' + event.code + '）。';
      worker.started.reject(new Error(message));
      worker.agent.close();
      this.worker = null;
    }
  },

  async refresh() {
    const project = this.project;
    const [list, saved] = await Promise.all([this.store('list'), this.store('get', { id: 'memory' })]);
    if (project !== this.project) return;
    this.records = list.records.filter(item => item.id !== 'memory');
    this.memory = saved.record ? { revision: saved.revision, ...JSON.parse(saved.record) } : { revision: 0, enabled: true, text: '' };
    $('conversationMemory').value = this.memory.text;
    $('conversationMemoryEnabled').checked = this.memory.enabled;
    $('conversationUsage').textContent = '本项目的 A8 记录 ' + this.formatSize(list.records.reduce((sum, item) => sum + item.bytes, 0));
    this.renderList();
  },

  formatSize(size) {
    const unit = size >= 1024 * 1024 ? 1024 * 1024 : 1024;
    return (size / unit).toFixed(1) + (unit === 1024 ? ' KB' : ' MB');
  },

  create() {
    this.stop();
    const client = A8ConversationProtocol.supportedClients.has(selectedPlugin().id) ? selectedPlugin().id : 'codex';
    const route = this.current?.client === client ? this.current.route : modelManager.route(client);
    this.current = { id: crypto.randomUUID(), revision: 0, title: '新对话', client,
      route: route || 'native',
      messages: [], draft: '', draftRevision: 0, archived: false };
    this.render();
  },

  async openRecord(id) {
    if (this.pending) return;
    const project = this.project;
    const request = this.viewRequest;
    const result = await this.store('get', { id });
    if (this.project !== project || request !== this.viewRequest || !result.record) return;
    this.stop();
    const record = JSON.parse(result.record);
    this.current = { ...record, id, revision: result.revision };
    if (!this.current.route) {
      this.current.route = record.model === 'ide' ? (modelManager.route(record.client) || 'native') : 'native';
      delete this.current.model;
    }
    // A saved pending turn may have run tools before the application stopped.
    // Leave it visible as interrupted and let the user decide what to send next.
    for (const message of this.current.messages) {
      if (message.state === 'pending' && !result.busy) message.state = 'interrupted';
    }
    this.render();
    this.setHistory(false);
    if (result.busy) this.status('此对话正在另一个窗口运行。');
  },

  async persist(record = this.current) {
    if (!record) return;
    const project = this.project;
    const previous = this.writes.get(record) || Promise.resolve();
    const writing = previous.then(async () => {
      const { id, revision, ...data } = record;
      const result = await this.store('put', { id, revision, record: JSON.stringify(data) }, project);
      record.revision = result.revision;
    });
    this.writes.set(record, writing);
    try { await writing; }
    finally { if (this.writes.get(record) === writing) this.writes.delete(record); }
  },

  status(text = '') { $('conversationStatus').textContent = text; },

  renderList() {
    const list = $('conversationList');
    list.replaceChildren(...this.records.map(record => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'conversation-entry';
      button.textContent = record.title + (record.archived ? ' · 已归档' : '');
      button.setAttribute('aria-current', String(record.id === this.current?.id));
      button.disabled = this.pending;
      button.onclick = () => void this.openRecord(record.id).catch(error => this.status(error.message));
      return button;
    }));
  },

  render(keepComposer = false) {
    const record = this.current;
    if (!record) return;
    if (this.visible) {
      const select = $('cli');
      if (![...select.options].some(option => option.value === record.client)) {
        const plugin = cliPlugins.find(item => item.id === record.client);
        if (plugin) select.add(new Option(plugin.name, plugin.id));
      }
      select.value = record.client;
    }
    if (!keepComposer) {
      $('conversationPrompt').value = record.draft;
      $('conversationAttachments').value = '';
      this.renderAttachments();
    }
    $('conversationArchive').textContent = record.archived ? '取消归档' : '归档';
    this.status();
    this.renderList();
    this.renderMessages();
    this.updateControls();
    modelManager.renderChooser();
    renderSessions();
  },

  updateInstallState() {
    const client = this.current?.client;
    const state = client && cliStatus[client];
    const button = $('conversationInstall');
    button.hidden = !client || !!state?.conversationReady;
    button.disabled = this.pending || cliInstalling.has(client);
    button.textContent = cliInstalling.has(client) ? '正在安装…' :
      (client === 'claude' && state?.path ? '安装 Claude 对话适配器' : '安装所选 CLI');
  },

  renderMessages() {
    const log = $('conversationMessages');
    const wasAtEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    log.replaceChildren(...this.current.messages.map(message => {
      const row = document.createElement(message.role === 'tool' ? 'details' : 'section');
      row.className = 'conversation-message';
      row.dataset.role = message.role;
      const label = document.createElement(message.role === 'tool' ? 'summary' : 'strong');
      label.textContent = ({ user: '你', assistant: '助手', summary: '会话摘要' }[message.role] || message.title || '工具')
        + (message.state === 'interrupted' ? ' · 已中断' : '');
      const text = document.createElement('div');
      text.textContent = message.text;
      row.append(label, text);
      if (message.role === 'user' && message.state === 'interrupted') {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = '复制到输入框';
        retry.disabled = this.pending || this.current.archived;
        retry.onclick = () => {
          const prompt = $('conversationPrompt');
          prompt.value = message.text;
          prompt.dispatchEvent(new Event('input'));
          prompt.focus();
        };
        row.append(retry);
      }
      if (message.attachments?.length) {
        const detail = document.createElement('small');
        detail.textContent = message.attachments.map(image =>
          image.name + (this.attachmentData(this.current, image) ? '' : '（原件已清理）')).join('、');
        row.append(detail);
      }
      return row;
    }));
    if (wasAtEnd) log.scrollTop = log.scrollHeight;
  },

  updateControls() {
    for (const id of ['conversationNew', 'conversationPrompt', 'conversationSend',
      'conversationArchive', 'conversationDelete', 'conversationMemorySave', 'conversationClean', 'conversationCleanAttachments',
      'conversationCleanTools', 'conversationAttachments']) $(id).disabled = this.pending;
    $('conversationStop').disabled = !this.pending;
    $('conversationStop').hidden = !this.pending;
    $('conversationSend').disabled = this.pending || this.current?.archived;
    this.updateInstallState();
    this.renderList();
    if (this.visible) {
      $('cli').disabled = this.pending;
      $('newSession').disabled = this.pending;
      modelManager.updateHint();
    }
  },

  async change(field, value) {
    if (!this.current || this.pending || this.current[field] === value) return;
    const record = this.current;
    const before = { client: record.client, route: record.route, latestIDERoute: record.latestIDERoute };
    this.stop();
    record[field] = value;
    if (field === 'client' && record.route !== 'native') {
      const oldID = record.route.split(':')[0];
      const match = modelManager.compatible(value).find(entry => entry.model.id === oldID);
      record.route = match ? modelManager.entryRoute(match) : 'native';
    }
    if (field === 'route') record.latestIDERoute = value === 'native' ? before.route : value;
    const route = record.route;
    this.render(true);
    try {
      if (record.revision) await this.persist(record);
    } catch (error) {
      if (this.current === record && record[field] === value && record.route === route && !this.pending) {
        Object.assign(record, before);
        this.render(true);
      }
      throw error;
    }
  },

  useIDEModel(enabled) {
    const record = this.current;
    if (!record) return;
    const choices = modelManager.compatible(record.client);
    const last = choices.find(entry => modelManager.entryRoute(entry) === record.latestIDERoute);
    const selected = last || modelManager.selected(record.client) || choices[0];
    if (enabled && !selected) return modelManager.updateHint();
    const changing = this.change('route', enabled ? modelManager.entryRoute(selected) : 'native');
    $('conversationPrompt').focus();
    return changing;
  },

  renderAttachments() {
    $('conversationAttachmentNames').textContent = [...$('conversationAttachments').files].map(file => file.name).join('、');
  },

  requireRoute(record) {
    if (record.route !== 'native' &&
        !modelManager.compatible(record.client).some(entry => modelManager.entryRoute(entry) === record.route)) {
      throw new Error('请选择可用的模型。');
    }
    return record.route;
  },

  async attachments() {
    const files = [...$('conversationAttachments').files];
    if (files.length > 2) throw new Error('每条消息最多可附带两张图片。');
    return Promise.all(files.map(async file => {
      if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type) || file.size > 1024 * 1024) {
        throw new Error('每张图片需为 PNG、JPEG、WebP 或 GIF，且不超过 1 MB。');
      }
      const data = new Uint8Array(await file.arrayBuffer());
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
      const digest = [...hash].map(value => value.toString(16).padStart(2, '0')).join('');
      let text = '';
      for (let index = 0; index < data.length; index += 8192) text += String.fromCharCode(...data.subarray(index, index + 8192));
      return { name: file.name, mimeType: file.type, digest, data: btoa(text) };
    }));
  },

  attachmentData(record, image) {
    return image.data || record.media?.[image.digest];
  },

  async send() {
    const record = this.current;
    if (!record || this.pending || record.archived) return;
    const input = $('conversationPrompt').value.trim();
    if (!input) return;
    if (new TextEncoder().encode(input).length > 48_000) throw new Error('当前输入过长，请拆成几条消息。');
    const route = this.requireRoute(record);
    const project = this.project;
    const operation = { cancelled: false };
    this.operation = operation;
    this.updateControls();
    clearTimeout(this.draftTimer);
    const check = () => {
      if (operation.cancelled || this.operation !== operation || project !== this.project || record !== this.current) {
        throw new Error('已停止发送。');
      }
    };
    let claimed = false;
    let leaseTimer;
    let responseTimer;
    let user, assistant;
    try {
      if (!this.memory) await this.ready;
      const attachments = await this.attachments();
      check();
      const context = A8ConversationProtocol.portableContext(record.messages, this.memory?.enabled ? this.memory.text : '');
      record.draft = $('conversationPrompt').value;
      if (!record.messages.length) {
        record.title = input.slice(0, 50);
        renderSessions();
      }
      await this.store('claim', { id: record.id }, project);
      claimed = true;
      leaseTimer = setInterval(() => {
        void this.store('claim', { id: record.id }, project).catch(() => this.cancel());
      }, 25_000);
      check();
      await this.persist(record);
      check();
      if (this.worker?.route !== route || this.worker?.client !== record.client || this.worker?.initializeOnly) this.stop();
      if (!this.worker) await this.start(record.client, route, context, project);
      check();
      if (attachments.length && !this.worker.agent.images) throw new Error('目标 CLI 不支持图片，请移除图片或切换 CLI。');
      const imageKeys = new Set(attachments.map(image => image.digest));
      const earlierImages = this.worker.hasTurn ? [] : record.messages.slice().reverse().flatMap(message => message.attachments || [])
        .map(image => ({ ...image, data: this.attachmentData(record, image) })).filter(image => {
          const key = image.digest || image.data;
          if (!image.data || imageKeys.has(key)) return false;
          imageKeys.add(key);
          return true;
        });
      const previousImages = this.worker.agent.images ? earlierImages.slice(0, 2 - attachments.length) : [];
      this.status(context.shortened || earlierImages.length > previousImages.length ?
        '正在继续对话。部分较早内容或图片保留在记录里。' : '正在生成回复…');
      const references = attachments.map(({ data, ...image }) => {
        record.media ??= {};
        record.media[image.digest] ??= data;
        return image;
      });
      user = { role: 'user', text: input, attachments: references, state: 'pending' };
      assistant = { role: 'assistant', text: '', state: 'pending' };
      record.messages.push(user, assistant);
      record.draft = '';
      await this.persist(record);
      check();
      this.renderMessages();
      $('conversationPrompt').value = '';
      $('conversationAttachments').value = '';
      this.renderAttachments();
      this.worker.onDelta = data => {
        if (typeof data !== 'string' || record !== this.current) return;
        assistant.text += data;
        if (!responseTimer) responseTimer = setTimeout(() => {
          responseTimer = null;
          if (this.operation === operation && this.current === record) {
            void this.persist(record).catch(error => { this.cancel(); this.status(error.message); });
          }
        }, 600);
        this.renderMessages();
      };
      this.worker.onTool = (title, text) => {
        if (record !== this.current) return;
        const tool = { role: 'tool', title: String(title || '工具').slice(0, 250), text: String(text ?? '').slice(0, 12000) };
        record.messages.splice(record.messages.indexOf(assistant), 0, tool);
        this.renderMessages();
      };
      const prompt = previousImages.length ? input + '\n\n此前对话附图：' + previousImages.map(image => image.name).join('、') : input;
      await this.worker.agent.prompt(prompt, [...attachments, ...previousImages]);
      check();
      if (this.worker) this.worker.hasTurn = true;
      user.state = assistant.state = 'complete';
      await this.persist(record);
      if (this.current === record) {
        this.renderMessages();
        this.status();
        await this.refresh();
      }
    } catch (error) {
      if (this.current !== record) return;
      this.stop();
      if (user && assistant) {
        user.state = assistant.state = 'interrupted';
        await this.persist(record).catch(() => {});
        this.renderMessages();
      }
      this.status(/authentication required|requires login|not logged in/i.test(error.message) ?
        '请在所选 CLI 的终端中登录，再回到此对话继续。' : error.message);
    } finally {
      clearTimeout(responseTimer);
      clearInterval(leaseTimer);
      if (claimed) await this.store('release', { id: record.id }, project).catch(() => {});
      if (this.operation === operation) {
        this.operation = null;
        this.updateControls();
        if (record === this.current) this.renderMessages();
      }
    }
  },

  async start(client, route, context, project, initializeOnly = false) {
    const id = crypto.randomUUID();
    let resolve, reject;
    const started = new Promise((yes, no) => { resolve = yes; reject = no; });
    const worker = { id, route, client, initializeOnly, decoder: new TextDecoder(), started: { resolve, reject }, hasTurn: false };
    worker.agent = new A8ConversationProtocol.Agent(client,
      data => bridge('conversationProcess', { action: 'write', id, data }),
      { delta: data => worker.onDelta?.(data), tool: (title, text) => worker.onTool?.(title, text),
        permission: (title, options) => this.requestPermission(title, options) });
    this.worker = worker;
    const timer = setTimeout(() => reject(new Error('CLI 对话进程启动超时。')), 15000);
    bridge('conversationProcess', { action: 'start', id, project, client, route });
    try {
      await started;
      if (initializeOnly) await worker.agent.initialize();
      else await worker.agent.open(project, route, context);
    } finally { clearTimeout(timer); }
  },

  async showImports() {
    if (!this.current || this.pending) return;
    const record = this.current;
    const route = this.requireRoute(record);
    const operation = { cancelled: false };
    this.operation = operation;
    this.updateControls();
    this.stop();
    $('conversationImports').hidden = true;
    try {
      await this.start(record.client, route, null, this.project, true);
      const rows = await this.worker.agent.list(this.project);
      if (!rows.length) throw new Error('此 CLI 未找到当前项目的可导入会话。');
      $('conversationImportList').replaceChildren(...rows.map(item => new Option(item.title || item.id, item.id)));
      this.imports = { worker: this.worker, rows, record };
      $('conversationImports').hidden = false;
      this.status('选择一段 CLI 历史，导入为新的 A8 对话。');
    } catch (error) {
      if (this.operation === operation) this.stop();
      throw error;
    } finally {
      if (this.operation === operation) { this.operation = null; this.updateControls(); }
    }
  },

  async importRecord() {
    const selection = this.imports;
    if (!selection || selection.worker !== this.worker || selection.record !== this.current || this.pending) return;
    const item = selection.rows.find(item => item.id === $('conversationImportList').value);
    if (!item) return;
    const operation = { cancelled: false };
    this.operation = operation;
    this.updateControls();
    try {
      const messages = await selection.worker.agent.transcript(this.project, item.id);
      if (this.operation !== operation || operation.cancelled) return;
      if (!messages.some(message => message.role === 'user' && message.text)) throw new Error('原会话没有返回可导入的消息。');
      const { client, route } = this.current;
      const record = { id: crypto.randomUUID(), revision: 0, title: String(item.title || '导入对话').slice(0, 100),
        client, route, messages, draft: '', archived: false };
      await this.persist(record);
      if (this.operation !== operation) return;
      this.current = record;
      await this.refresh();
      this.render();
      this.status('已导入可读取的文字历史和工具结果。');
    } finally {
      if (this.worker === selection.worker) this.stop();
      if (this.operation === operation) { this.operation = null; this.updateControls(); }
    }
  },

  stop() {
    this.permission?.(null);
    const worker = this.worker;
    if (!worker) return;
    if (this.imports?.worker === worker) {
      this.imports = null;
      $('conversationImports').hidden = true;
    }
    this.worker = null;
    worker.started.reject(new Error('CLI 对话已停止。'));
    worker.agent.close();
    bridge('conversationProcess', { action: 'stop', id: worker.id });
  },

  cancel() {
    if (this.operation) this.operation.cancelled = true;
    const worker = this.worker;
    if (worker && this.pending) {
      this.permission?.(null);
      worker.agent.interrupt();
      setTimeout(() => { if (this.worker === worker) this.stop(); }, 250);
    } else this.stop();
  },

  requestPermission(title, options) {
    if (!options.length || !this.current) return Promise.resolve(null);
    this.permission?.(null);
    const host = $('conversationPermission');
    const label = document.createElement('p');
    label.textContent = 'CLI 请求批准 · ' + (title || '工具操作');
    host.replaceChildren(label);
    host.hidden = false;
    return new Promise(resolve => {
      const finish = id => {
        this.permission = null;
        host.hidden = true;
        resolve(id);
      };
      this.permission = finish;
      for (const option of [...options, { id: null, label: '取消' }]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = option.label;
        button.onclick = () => finish(option.id);
        host.append(button);
      }
    });
  },

  async saveMemory() {
    const memory = this.memory;
    const text = $('conversationMemory').value.trim();
    if (new TextEncoder().encode(text).length > 12_000) throw new Error('项目记忆过长。');
    const enabled = $('conversationMemoryEnabled').checked;
    if (!text && memory.revision && enabled) await this.store('delete', { id: 'memory', revision: memory.revision });
    else {
      await this.store('put', { id: 'memory', revision: memory.revision, record: JSON.stringify({ title: '项目记忆', enabled, text }) });
    }
    this.stop();
    await this.refresh();
    this.status('项目记忆已保存。');
  },

  async archive() {
    if (!this.current) return;
    this.current.archived = !this.current.archived;
    this.stop();
    await this.persist();
    await this.refresh();
    this.render();
  },

  async remove() {
    const record = this.current;
    if (!record || !confirm('永久删除此对话的 A8 本地记录和附件？CLI 自己的存档需要从 CLI 管理。')) return;
    this.stop();
    if (record.revision) await this.store('delete', { id: record.id, revision: record.revision });
    await this.refresh();
    await this.create();
  },

  async cleanAttachments() {
    if (!this.current || !confirm('清理当前对话已保存的图片原件？消息和附件名称仍会保留。')) return;
    for (const message of this.current.messages) for (const attachment of message.attachments || []) delete attachment.data;
    delete this.current.media;
    this.stop();
    await this.persist();
    await this.store('clean');
    await this.refresh();
    this.renderMessages();
    this.status('图片原件已清理。');
  },

  async cleanTools() {
    if (!this.current || !confirm('缩减当前对话的大段工具输出？工具名称和输出片段仍会保留。')) return;
    for (const message of this.current.messages) {
      if (message.role !== 'tool' || message.text.length <= 1400) continue;
      message.text = message.text.slice(0, 900) + '\n[较长输出已清理]\n' + message.text.slice(-400);
    }
    this.stop();
    await this.persist();
    await this.store('clean');
    await this.refresh();
    this.renderMessages();
    this.status('较长工具输出已清理。');
  },

  async flush() {
    clearTimeout(this.draftTimer);
    const record = this.current;
    if (record && !this.pending && (record.revision || record.draft.trim())) await this.persist(record);
  },

  bind() {
    const perform = (id, action) => { $(id).onclick = () => Promise.resolve().then(action).catch(error => this.status(error.message)); };
    perform('conversationOpen', () => this.toggleHistory());
    perform('conversationNew', () => this.show(true));
    perform('conversationInstall', () => {
      if (this.current && !this.pending) bridge('installCLIPlugin', { id: this.current.client });
    });
    perform('conversationClose', () => {
      this.setHistory(false);
      $('conversationPrompt').focus();
    });
    perform('conversationStop', () => this.cancel());
    perform('conversationTerminal', () => {
      const plugin = cliPlugins.find(plugin => plugin.id === this.current?.client);
      if (!plugin) return;
      if (this.pending) return;
      this.hide();
      modelManager.renderChooser();
      startCLI(plugin);
    });
    perform('conversationFindImports', () => this.showImports());
    perform('conversationImport', () => this.importRecord());
    perform('conversationSend', () => this.send());
    perform('conversationMemorySave', () => this.saveMemory());
    perform('conversationArchive', () => this.archive());
    perform('conversationDelete', () => this.remove());
    perform('conversationExport', () => {
      if (!this.current) return;
      const { id, title, messages, media } = this.current;
      bridge('copyText', { text: JSON.stringify({ id, title, messages, media }, null, 2) });
      this.status('对话已复制到剪贴板。');
    });
    perform('conversationCleanAttachments', () => this.cleanAttachments());
    perform('conversationCleanTools', () => this.cleanTools());
    perform('conversationClean', async () => { await this.store('clean'); this.status('本地数据库空间已回收。'); });
    $('conversationAttachments').onchange = () => this.renderAttachments();
    $('conversationPrompt').oninput = event => {
      if (!this.current) return;
      this.current.draft = event.target.value;
      clearTimeout(this.draftTimer);
      const record = this.current;
      const project = this.project;
      this.draftTimer = setTimeout(() => {
        if (this.current === record && this.project === project && !this.pending && (record.revision || record.draft.trim())) {
          void this.persist(record).catch(error => this.status(error.message));
        }
      }, 200);
    };
    $('conversationPrompt').onkeydown = event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        $('conversationSend').click();
      }
    };
    $('conversationHistory').addEventListener('keydown', event => {
      if (event.key === 'Escape') $('conversationClose').click();
    });
  },
};
