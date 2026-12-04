const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function waitFor(description, probe) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + description);
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a8-ubuntu-smoke-'));
  let app, socket;
  try {
    const project = path.join(root, '项目');
    const config = path.join(root, 'config');
    const profile = path.join(config, 'A8 IDE');
    await fs.mkdir(project);
    await fs.mkdir(profile, { recursive: true });
    await fs.writeFile(path.join(project, 'check.sh'), "printf 'A8_PACKAGED_%s\\n' READY\n");
    await fs.writeFile(path.join(profile, 'settings.json'), JSON.stringify({ projects: [project] }));
    const env = { ...process.env, XDG_CONFIG_HOME: config };
    app = spawn('a8-ide', ['--remote-debugging-port=0', '--user-data-dir=' + profile], { env, stdio: 'inherit' });
    let spawnError;
    app.once('error', error => { spawnError = error; });
    const server = await waitFor('the Electron DevTools port', async () => {
      if (spawnError) throw spawnError;
      if (app.exitCode !== null || app.signalCode) throw new Error('A8 IDE exited during startup');
      const portFile = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      return portFile && 'http://127.0.0.1:' + portFile.split('\n')[0];
    });
    const page = await waitFor('the workbench page', async () => {
      const pages = await (await fetch(server + '/json/list', { signal: AbortSignal.timeout(2000) })).json();
      return pages.find(target => target.type === 'page' && target.url.endsWith('/workbench/index.html'));
    });
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let id = 0;
    function evaluate(expression) {
      return new Promise((resolve, reject) => {
        const request = ++id;
        const timer = setTimeout(() => {
          socket.removeEventListener('message', receive);
          reject(new Error('Workbench evaluation timed out'));
        }, 5000);
        function receive(event) {
          const response = JSON.parse(event.data);
          if (response.id !== request) return;
          clearTimeout(timer);
          socket.removeEventListener('message', receive);
          if (response.error || response.result?.exceptionDetails) {
            reject(new Error(JSON.stringify(response.error ?? response.result.exceptionDetails)));
          } else resolve(response.result.result.value);
        }
        socket.addEventListener('message', receive);
        socket.send(JSON.stringify({ id: request, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
      });
    }

    await waitFor('the Linux workbench bridge', () => evaluate('window.a8Windows?.platform === "linux" && typeof absoluteProjectPath === "function"'));
    assert.equal(await evaluate('absoluteProjectPath("/home/a8", "项目/check.sh")'), '/home/a8/项目/check.sh');
    await evaluate(`window.a8Windows.send({ op: "openSavedProject", path: ${JSON.stringify(project)} })`);
    await waitFor('the project to open', () => evaluate(`root === ${JSON.stringify(project)}`));
    await evaluate('terminalUI.runFile(root, "check.sh")');
    await waitFor('output from the packaged Linux PTY', () => evaluate(`
      [...terminalUI.sessions.values()].some(({ term, exited }) => exited &&
        Array.from({ length: term.buffer.active.length }, (_, i) =>
          term.buffer.active.getLine(i).translateToString()).join("\\n").includes("A8_PACKAGED_READY"))
    `));
    assert.equal(execFileSync('xdg-mime', ['query', 'default', 'x-scheme-handler/chat.aiba.a8ide'], {
      env, encoding: 'utf8'
    }).trim(), 'a8-ide.desktop');
    console.log('Installed Ubuntu workbench, login protocol and packaged PTY verified');
  } finally {
    socket?.close();
    if (app?.pid && app.exitCode === null && !app.signalCode) {
      const exited = new Promise(resolve => app.once('exit', resolve));
      app.kill();
      if (await Promise.race([exited.then(() => false), delay(2000, true, { ref: false })])) {
        app.kill('SIGKILL');
        await exited;
      }
    }
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
