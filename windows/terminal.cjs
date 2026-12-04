const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const plugins = {
  codex: '@openai/codex', claude: '@anthropic-ai/claude-code', kimi: '@moonshot-ai/kimi-code',
  opencode: 'opencode-ai', qwen: '@qwen-code/qwen-code', kilo: '@kilocode/cli', qoder: '@qoder-ai/qodercli'
};

const isWindows = process.platform === 'win32';
const absolutePowerShell = isWindows
  ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'pwsh';
const psLiteral = value => "'" + String(value).replaceAll("'", "''") + "'";
const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
const dirs = (process.env[pathKey] ?? '').split(path.delimiter).filter(path.isAbsolute);
if (isWindows) {
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  if (process.env.ProgramFiles) dirs.push(path.join(process.env.ProgramFiles, 'nodejs'));
} else {
  dirs.push(path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/bin');
}

function isExecutable(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!isWindows) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function executable(name, extra = []) {
  if (typeof name !== 'string' || !/^[a-z0-9_.-]+$/i.test(name)) return '';
  const extensions = process.platform === 'win32' && !/\.(exe|com|cmd|bat)$/i.test(name) ? ['.exe', '.com', '.cmd', '.bat'] : [''];
  for (const directory of [...extra, ...dirs]) {
    for (const extension of extensions) {
      const file = path.join(directory, name + extension);
      if (isExecutable(file)) return file;
    }
  }
  return '';
}

function pluginExecutable(base, client, command = client) {
  if (!Object.hasOwn(plugins, client)) {
    return client === 'custom-' + command ? executable(command) : '';
  }
  const modules = path.join(base, client, 'node_modules');
  if (client === 'codex' && process.platform === 'win32') {
    const platform = process.arch === 'arm64' ? 'arm64' : 'x64';
    const target = (platform === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc';
    for (const root of [modules, ...dirs.map(directory => path.join(directory, 'node_modules'))]) {
      const vendor = path.join(root, '@openai', 'codex-win32-' + platform, 'vendor', target);
      for (const binary of [path.join(vendor, 'bin', 'codex.exe'), path.join(vendor, 'codex', 'codex.exe')]) {
        if (fs.statSync(binary, { throwIfNoEntry: false })?.isFile()) return binary;
      }
    }
  }
  return executable(client, [path.join(modules, '.bin')]);
}

function launchCommand(file, args) {
  if (!isWindows || !/\.(cmd|bat)$/i.test(file)) return { file, args };
  // npm's generated launchers can run their Node entry point directly. This keeps CLI
  // arguments intact and avoids cmd.exe metacharacter expansion.
  const script = fs.readFileSync(file, 'utf8');
  const match = script.match(/"%dp0%\\((?:\.\.\\|node_modules\\)[^"%\r\n]+)"\s+%\*/i);
  const node = executable('node', [path.dirname(file)]);
  if (match && node) {
    const entry = path.resolve(path.dirname(file), match[1]);
    if (fs.existsSync(entry)) return { file: node, args: [entry, ...args] };
  }
  if (args.length) throw new Error('此批处理启动器不支持安全传递模型参数，请安装原生 CLI 可执行文件');
  const program = '& ' + psLiteral(file);
  return { file: absolutePowerShell, args: ['-NoLogo', '-NoProfile', '-EncodedCommand', Buffer.from(program, 'utf16le').toString('base64')] };
}

async function install(base, client) {
  if (!Object.hasOwn(plugins, client)) throw new Error('未知的 CLI 插件');
  const directory = path.join(base, client);
  await fs.promises.mkdir(directory, { recursive: true });
  const npm = executable('npm');
  const node = executable('node');
  if (!npm || !node) throw new Error('请先安装 Node.js 和 npm');
  const npmCLI = path.join(path.dirname(npm), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const args = ['install', '--prefix', directory, '--no-audit', '--no-fund', plugins[client] + '@latest'];
  if (client === 'claude') args.push('@agentclientprotocol/claude-agent-acp');
  const launch = fs.existsSync(npmCLI) ? { file: node, args: [npmCLI, ...args] } : launchCommand(npm, args);
  await promisify(execFile)(launch.file, launch.args, { cwd: directory, windowsHide: true, timeout: 180_000,
    env: { ...process.env, [pathKey]: dirs.join(path.delimiter) } });
  if (!pluginExecutable(base, client)) throw new Error('安装包未提供当前平台的可执行文件');
}

function terminalLaunch(file) {
  if (isWindows) return { file: absolutePowerShell, args: ['-NoLogo'], command: file && fileCommand(file) };
  if (!file) {
    const shell = [process.env.SHELL, os.userInfo().shell, '/bin/bash', '/bin/sh']
      .find(candidate => candidate && path.isAbsolute(candidate) && isExecutable(candidate));
    if (!shell) throw new Error('找不到可用的 Shell');
    return { file: shell, args: [] };
  }

  const commands = {
    py: ['python3'], go: ['go', 'run'], js: ['node'], mjs: ['node'], cjs: ['node'],
    ts: ['npx', '--no-install', 'tsx'], tsx: ['npx', '--no-install', 'tsx'],
    ps1: ['pwsh', '-NoProfile', '-File'], sh: ['bash'], bash: ['bash'], swift: ['swift']
  };
  const extension = path.extname(file).slice(1).toLowerCase();
  if (!Object.hasOwn(commands, extension)) throw new Error('当前文件类型没有直接运行命令');
  const [name, ...args] = commands[extension];
  const program = executable(name);
  if (!program) throw new Error('找不到运行工具，请先安装 ' + name);
  return { file: program, args: [...args, file] };
}

function fileCommand(file) {
  const extension = path.extname(file).slice(1).toLowerCase();
  const commands = {
    py: 'python', pyw: 'python', go: 'go run', js: 'node', mjs: 'node', cjs: 'node',
    ts: 'npx.cmd --no-install tsx', tsx: 'npx.cmd --no-install tsx',
    ps1: 'powershell.exe -NoProfile -File', sh: 'bash', bash: 'bash', swift: 'swift'
  };
  if (!Object.hasOwn(commands, extension)) throw new Error('当前文件类型没有直接运行命令');
  // Hide the command dispatch from shell history and preserve arbitrary Unicode paths.
  const program = '& ' + commands[extension] + ' ' + psLiteral(file);
  return 'powershell.exe -NoProfile -EncodedCommand ' + Buffer.from(program, 'utf16le').toString('base64') + '\r';
}

class Terminals {
  constructor(emit) {
    this.emit = emit;
    this.items = new Map();
  }

  start(body, { cwd, cli, file, args = [], env = {}, unset = [], command, cleanup }) {
    const { id } = body;
    if (typeof id !== 'string' || !id || id.length > 200) throw new Error('终端会话 ID 无效');
    const previous = this.items.get(id);
    const launch = launchCommand(file, args);
    const childEnv = { ...process.env, [pathKey]: dirs.join(path.delimiter), TERM: 'xterm-256color', ...env };
    for (const key of unset) {
      for (const actual of Object.keys(childEnv)) if (actual.toUpperCase() === key) delete childEnv[actual];
      if (Object.hasOwn(env, key)) childEnv[key] = env[key];
    }
    const dimension = (value, fallback) => Number.isInteger(value) && value >= 2 ? Math.min(value, 500) : fallback;
    const cols = dimension(body.cols, previous?.cols ?? 100);
    const rows = dimension(body.rows, previous?.rows ?? 30);
    if (this.items.size >= 30 && !previous) throw new Error('打开的终端数量过多');
    const child = require('@lydell/node-pty').spawn(launch.file, launch.args, {
      cwd, env: childEnv, name: 'xterm-256color', cols, rows, ...(isWindows ? { useConpty: true } : {})
    });
    const session = { child, cols, rows, cli };
    this.items.set(id, session);
    child.onData(text => {
      if (this.items.get(id) !== session) return;
      const data = Buffer.from(text, 'utf8').toString('base64');
      this.emit(cli ? 'output' : 'terminalBytes', { id, data, ...(cli ? { text } : {}) });
    });
    child.onExit(({ exitCode }) => {
      cleanup?.();
      if (this.items.get(id) !== session) return;
      this.items.delete(id);
      this.emit(cli ? 'exit' : 'terminalExit', { id, code: exitCode });
    });
    if (previous) {
      try { previous.child.kill(); } catch {}
    }
    this.emit(cli ? 'started' : 'terminalStarted', { id, route: body.route, resetTerminal: !!previous });
    if (command) child.write(command);
  }

  write(id, value) {
    if (typeof value !== 'string') return;
    this.items.get(id)?.child.write(value);
  }

  submit(id, text) {
    const session = this.items.get(id);
    if (!session) return;
    const value = text.replace(/\r\n/g, '\n');
    session.child.write(value.includes('\n') ? '\x1b[200~' + value + '\x1b[201~' : value);
    setTimeout(() => {
      if (this.items.get(id) === session) session.child.write('\r');
    }, 60);
  }

  resize(id, cols, rows) {
    const session = this.items.get(id);
    if (!session || ![cols, rows].every(value => Number.isInteger(value) && value >= 2 && value <= 500)) return;
    session.child.resize(cols, rows);
    Object.assign(session, { cols, rows });
  }

  stop(id) {
    const session = this.items.get(id);
    if (!session) return;
    this.items.delete(id);
    try { session.child.kill(); } catch {}
  }

  close() {
    for (const id of this.items.keys()) this.stop(id);
  }
}

module.exports = { executable, terminalLaunch, install, launchCommand, pluginExecutable, plugins, Terminals };
