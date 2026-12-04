const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { executable, launchCommand, pluginExecutable, plugins } = require('./terminal.cjs');

class ConversationProcesses {
  constructor(emit) {
    this.emit = emit;
    this.items = new Map();
  }

  async start(id, { project, client, route, models, pluginsFolder }) {
    if (!Object.hasOwn(plugins, client) || this.items.has(id) || this.items.size >= 8) {
      throw new Error('无法启动此对话进程。');
    }
    let file = pluginExecutable(pluginsFolder, client);
    if (!file) throw new Error('请先安装所选 CLI。');
    const options = models.route(client, route, { conversation: true });
    let args;
    let folder;
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (options.unset?.includes(key.toUpperCase())) delete env[key];
    Object.assign(env, options.env);
    if (client === 'codex') {
      args = ['app-server'];
      for (const argument of options.args) {
        if (argument.startsWith('--model=')) args.push('-c', 'model=' + JSON.stringify(argument.slice(8)));
        else args.push(argument);
      }
    } else if (client === 'claude') {
      const adapter = executable('claude-agent-acp', [path.join(pluginsFolder, 'claude', 'node_modules', '.bin')]);
      if (!adapter) throw new Error('请在 CLI 插件面板安装或更新 Claude Code 对话适配器。');
      if (/\.exe$/i.test(file)) env.CLAUDE_CODE_EXECUTABLE = file;
      file = adapter;
      args = [];
    } else if (client === 'qwen' || client === 'qoder') {
      args = ['--acp', ...options.args];
    } else {
      args = ['acp'];
    }
    const program = launchCommand(file, args);
    const entry = {};
    this.items.set(id, entry);
    try {
      if (options.settings) {
        folder = await fs.mkdtemp(path.join(os.tmpdir(), 'a8-conversation-'));
        env.QWEN_CODE_SYSTEM_SETTINGS_PATH = path.join(folder, 'settings.json');
        await fs.writeFile(env.QWEN_CODE_SYSTEM_SETTINGS_PATH, JSON.stringify(options.settings), { mode: 0o600 });
      }
      if (this.items.get(id) !== entry) return;
      const child = spawn(program.file, program.args, { cwd: project, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      entry.child = child;
      child.stdin.on('error', () => {});
      const emit = (phase, fields) => {
        if (this.items.get(id) !== entry) return;
        this.emit('conversationProcess', { id, phase, ...fields });
      };
      child.stdout.on('data', data => emit('data', { data: data.toString('base64') }));
      child.once('spawn', () => emit('started'));
      child.once('error', () => emit('error', { message: '无法启动 CLI 对话进程。' }));
      child.once('close', code => {
        emit('exit', { code });
        if (this.items.get(id) === entry) this.items.delete(id);
        if (folder) void fs.rm(folder, { recursive: true, force: true }).catch(() => {});
      });
    } catch (error) {
      this.items.delete(id);
      throw error;
    } finally {
      if (folder && !entry.child) await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
    }
  }

  write(id, data) {
    if (typeof data === 'string' && Buffer.byteLength(data) <= 4 * 1024 * 1024) this.items.get(id)?.child?.stdin.write(data);
  }

  stop(id) {
    const child = this.items.get(id)?.child;
    this.items.delete(id);
    child?.stdin.end();
    child?.kill();
  }

  close() {
    for (const id of this.items.keys()) this.stop(id);
  }
}

module.exports = { ConversationProcesses };
