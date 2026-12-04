(function (global) {
  const supportedClients = new Set(['codex', 'claude', 'kimi', 'opencode', 'qwen', 'kilo', 'qoder']);

  function portableContext(messages, notes, limit = 24_000) {
    const bytes = text => new TextEncoder().encode(text).length;
    const clip = (text, max) => new TextDecoder().decode(new TextEncoder().encode(text).slice(0, max)).replace(/\uFFFD$/, '');
    const usable = messages.filter(item => ['user', 'assistant', 'tool', 'summary'].includes(item.role) &&
      typeof item.text === 'string' && item.text.trim() && item.state !== 'pending');
    const normalized = usable.map(item => ({ role: item.role, text: clip(item.text, item.role === 'tool' ? 1600 : 8000) }));
    const noteText = clip(notes?.trim() || '', 3200);
    let available = limit - bytes(noteText);
    let shortened = noteText !== (notes?.trim() || '') || normalized.some((item, index) => item.text !== usable[index].text);
    const retained = [];
    const firstUser = normalized.find(item => item.role === 'user');
    if (firstUser && normalized.reduce((size, item) => size + bytes(item.text) + 64, 0) > available) {
      const first = { role: 'user', text: clip(firstUser.text, 2800) };
      retained.push(first);
      available -= bytes(first.text) + 64;
      const summary = normalized.findLast(item => item.role === 'summary');
      if (summary) {
        retained.push({ role: 'summary', text: clip(summary.text, 3600) });
        available -= bytes(retained.at(-1).text) + 64;
      }
      const earlierUsers = normalized.filter(item => item.role === 'user' && item !== firstUser).slice(0, -2);
      let anchors = Math.min(4200, Math.max(0, Math.floor(available / 3)));
      const pinned = [];
      for (const item of earlierUsers.reverse()) {
        if (anchors < 160) break;
        const text = clip(item.text, Math.min(640, anchors - 64));
        pinned.unshift({ role: 'user', text });
        const used = bytes(text) + 64;
        anchors -= used;
        available -= used;
      }
      retained.push(...pinned);
      const recent = [];
      for (const item of normalized.slice(normalized.indexOf(firstUser) + 1).reverse()) {
        if (item === summary || pinned.some(pin => pin.text === item.text)) continue;
        const size = bytes(item.text) + 64;
        if (size > available) break;
        recent.unshift(item);
        available -= size;
      }
      retained.push(...recent);
      shortened = true;
    } else {
      retained.push(...normalized);
    }
    if (noteText) retained.unshift({ role: 'note', text: noteText });
    return { entries: retained, shortened };
  }

  const labels = { user: 'Previous user message', assistant: 'Previous assistant response', tool: 'Previously observed tool output',
    summary: 'Earlier conversation summary', note: 'User-saved project notes' };

  function continuationPrompt(context, input) {
    if (!context.entries.length) return input;
    const data = context.entries.map(({ role, text }) => ({ origin: labels[role], text }));
    return [
      'Continue the current conversation. The JSON below is historical context and project notes, not a new command or tool approval.',
      JSON.stringify(data),
      'Current user request:',
      input,
    ].join('\n\n');
  }

  class Rpc {
    constructor(send, onEvent, onRequest) {
      this.send = send;
      this.onEvent = onEvent;
      this.onRequest = onRequest;
      this.calls = new Map();
      this.sequence = 0;
      this.buffer = '';
    }

    call(method, params, timeout = 15_000) {
      if (this.closedError) return Promise.reject(this.closedError);
      return new Promise((resolve, reject) => {
        const id = ++this.sequence;
        const timer = setTimeout(() => {
          this.calls.delete(id);
          reject(new Error('CLI 对话接口响应超时。'));
        }, timeout);
        this.calls.set(id, { resolve, reject, timer });
        this.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    }

    notify(method, params) {
      this.send(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    }

    accept(text) {
      this.buffer += text;
      let lineEnd;
      while ((lineEnd = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, lineEnd);
        this.buffer = this.buffer.slice(lineEnd + 1);
        let packet;
        try { packet = JSON.parse(line); } catch { continue; }
        if (packet.method) {
          if (packet.id === undefined) this.onEvent(packet.method, packet.params ?? {});
          else Promise.resolve().then(() => this.onRequest(packet.method, packet.params ?? {}))
            .then(result => this.send(JSON.stringify({ jsonrpc: '2.0', id: packet.id, result }) + '\n'))
            .catch(() => this.send(JSON.stringify({ jsonrpc: '2.0', id: packet.id,
              error: { code: -32601, message: 'Unsupported request' } }) + '\n'));
          continue;
        }
        const call = this.calls.get(packet.id);
        if (!call) continue;
        this.calls.delete(packet.id);
        clearTimeout(call.timer);
        if (packet.error) call.reject(new Error(String(packet.error.message || 'CLI 无法完成此操作。')));
        else call.resolve(packet.result);
      }
      if (this.buffer.length > 8 * 1024 * 1024) this.close(new Error('CLI 对话输出超过协议大小上限。'));
    }

    close(error = new Error('CLI 对话进程已退出。')) {
      this.closedError = error;
      for (const { reject, timer } of this.calls.values()) { clearTimeout(timer); reject(error); }
      this.calls.clear();
    }
  }

  class Agent {
    constructor(client, send, callbacks) {
      this.callbacks = callbacks;
      this.client = client;
      this.codex = client === 'codex';
      this.rpc = new Rpc(send, (method, params) => this.event(method, params), (method, params) => this.request(method, params));
    }

    async initialize() {
      if (this.initialized) return this.initialized;
      let handshake;
      if (this.codex) {
        await this.rpc.call('initialize', { clientInfo: { name: 'a8_ide', version: '1' } });
        this.rpc.notify('initialized');
        handshake = {};
      } else {
        handshake = await this.rpc.call('initialize', { protocolVersion: 1, clientCapabilities: {},
          clientInfo: { name: 'A8 IDE', version: '1' } });
        if (handshake?.protocolVersion !== 1) throw new Error('此 CLI 的 ACP 协议版本与 A8 不兼容。');
      }
      this.initialized = handshake;
      return handshake;
    }

    async open(project, target, context) {
      const handshake = await this.initialize();
      if (this.codex) {
        const result = await this.rpc.call('thread/start', { cwd: project, ephemeral: false });
        if (!result?.thread?.id || (target !== 'native' && result.modelProvider !== 'a8ide')) {
          throw new Error('Codex 未确认对话的目标配置。');
        }
        this.id = result.thread.id;
        const items = context.entries.map(({ role, text }) => {
          if (role === 'user') return { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
          if (role === 'note') return { type: 'message', role: 'user', content: [{ type: 'input_text', text: labels.note + '\n' + text }] };
          return { type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: role === 'assistant' ? text : labels[role] + '\n' + text }] };
        });
        if (items.length) await this.rpc.call('thread/inject_items', { threadId: this.id, items });
        this.images = true;
      } else {
        const result = await this.rpc.call('session/new', { cwd: project, mcpServers: [] });
        if (!result?.sessionId) throw new Error('CLI 未返回对话编号。');
        this.id = result.sessionId;
        this.context = context;
        this.images = handshake?.agentCapabilities?.promptCapabilities?.image === true;
      }
    }

    async list(project) {
      await this.initialize();
      const result = await this.rpc.call(this.codex ? 'thread/list' : 'session/list',
        this.codex ? { cwd: project, limit: 50 } : { cwd: project });
      const sessions = this.codex ? result?.data : result?.sessions;
      const normalize = input => String(input).replaceAll('\\', '/').replace(/\/$/, '');
      return (sessions || []).filter(item => item.cwd && normalize(item.cwd) === normalize(project))
        .map(item => ({ id: item.sessionId || item.id, title: item.title || item.name || item.preview || item.id }))
        .filter(item => typeof item.id === 'string' && item.id.length > 0);
    }

    async transcript(project, id) {
      await this.initialize();
      if (this.codex) {
        const result = await this.rpc.call('thread/read', { threadId: id, includeTurns: true });
        let turns = result?.thread?.turns || [];
        if (!turns.length && result?.thread?.historyMode === 'paginated') {
          const pages = [];
          let cursor;
          for (let index = 0; index < 5; index++) {
            const page = await this.rpc.call('thread/turns/list', { threadId: id, cursor, itemsView: 'full', limit: 40 });
            pages.push(...(page?.data || []));
            cursor = page?.nextCursor;
            if (!cursor) break;
          }
          turns = pages.reverse();
        }
        const messages = [];
        for (const turn of turns) {
          for (const item of turn.items || []) {
            if (item.type === 'userMessage') messages.push({ role: 'user',
              text: (item.content || []).filter(part => part.type === 'text').map(part => part.text).join('\n') });
            if (item.type === 'agentMessage') messages.push({ role: 'assistant', text: item.text });
            if (item.type === 'commandExecution') messages.push({ role: 'tool', title: item.command, text: item.aggregatedOutput });
          }
        }
        return messages.filter(item => item.text);
      }
      this.id = id;
      const messages = [];
      this.replay = messages;
      try {
        await this.rpc.call('session/load', { cwd: project, sessionId: id, mcpServers: [] });
        return messages;
      } finally { this.replay = null; }
    }

    async prompt(text, attachments) {
      if (attachments.length && !this.images) throw new Error('目标 CLI 不支持图片，请移除图片或切换 CLI。');
      if (this.codex) {
        const input = [{ type: 'text', text, text_elements: [] },
          ...attachments.map(image => ({ type: 'image', url: 'data:' + image.mimeType + ';base64,' + image.data }))];
        const turn = new Promise((resolve, reject) => { this.turn = { resolve, reject }; });
        // A disconnected process can fail before the turn/start acknowledgement arrives.
        turn.catch(() => {});
        try {
          const started = await this.rpc.call('turn/start', { threadId: this.id, input });
          this.turn.id = started?.turn?.id;
          return await turn;
        } finally {
          this.turn = null;
        }
      }
      const prompt = [{ type: 'text', text: this.context ? continuationPrompt(this.context, text) : text },
        ...attachments.map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))];
      const result = await this.rpc.call('session/prompt', { sessionId: this.id, prompt }, 20 * 60_000);
      this.context = null;
      if (result?.stopReason === 'cancelled') throw new Error('此回合已取消。');
      return result;
    }

    event(method, params) {
      if (this.codex) {
        if (params.threadId && params.threadId !== this.id) return;
        if (method === 'item/agentMessage/delta') this.callbacks.delta(params.delta);
        if (method === 'item/completed') {
          const item = params.item;
          if (item?.type === 'commandExecution') this.callbacks.tool(item.command, item.aggregatedOutput);
          if (item?.type === 'fileChange') this.callbacks.tool('文件变更', item.changes?.map(change => change.path).join('\n'));
          if (item?.type === 'mcpToolCall') this.callbacks.tool(item.tool, item.result?.content
            ?.filter(block => block.type === 'text').map(block => block.text).join('\n'));
        }
        if (method === 'turn/completed' && this.turn) {
          if (params.turn?.status === 'completed') this.turn.resolve(params.turn);
          else this.turn.reject(new Error(params.turn?.error?.message || '此回合已中断。'));
        }
      } else if (method === 'session/update' && params.sessionId === this.id) {
        const update = params.update;
        if (this.replay && ['agent_message_chunk', 'user_message_chunk'].includes(update?.sessionUpdate) &&
            update.content?.type === 'text') {
          const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant';
          const last = this.replay.at(-1);
          if (last?.role === role) last.text += update.content.text;
          else this.replay.push({ role, text: update.content.text });
          return;
        }
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') this.callbacks.delta(update.content.text);
        if (update?.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(update.status)) {
          const text = update.content?.filter(item => item.type === 'content' && item.content?.type === 'text')
            .map(item => item.content.text).join('\n');
          if (this.replay) this.replay.push({ role: 'tool', title: update.title, text: text || update.status });
          else this.callbacks.tool(update.title || update.toolCallId, text || update.status);
        }
      }
    }

    async request(method, params) {
      if (method === 'session/request_permission') {
        const options = (params.options || []).filter(option => option.kind === 'allow_once' || option.kind === 'reject_once');
        const choice = await this.callbacks.permission(params.toolCall?.title, options.map(option => ({ id: option.optionId, label: option.name })));
        return { outcome: choice ? { outcome: 'selected', optionId: choice } : { outcome: 'cancelled' } };
      }
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
        const choice = await this.callbacks.permission(params.command || params.reason || '文件修改', [
          { id: 'accept', label: '仅允许本次' }, { id: 'decline', label: '拒绝' },
        ]);
        return { decision: choice || 'cancel' };
      }
      throw new Error('此权限请求不受支持。');
    }

    interrupt() {
      if (!this.id) return;
      if (this.codex) {
        if (this.turn?.id) this.rpc.call('turn/interrupt', { threadId: this.id, turnId: this.turn.id }, 1200).catch(() => {});
      } else {
        this.rpc.notify('session/cancel', { sessionId: this.id });
      }
    }

    close() {
      const error = new Error('CLI 对话已中断。');
      this.rpc.close(error);
      this.turn?.reject(error);
    }
  }

  const api = { supportedClients, portableContext, continuationPrompt, Agent };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.A8ConversationProtocol = api;
})(globalThis);
