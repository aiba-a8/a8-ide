const { app, autoUpdater, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, safeStorage, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fileURLToPath, pathToFileURL } = require('node:url');
const workspace = require('./workspace.cjs');
const git = require('./git.cjs');
const { Models, catalog, clients, testConnection } = require('./models.cjs');
const { Account, scheme } = require('./account.cjs');
const { Terminals, executable, terminalLaunch, install, pluginExecutable, plugins } = require('./terminal.cjs');
const { commands, menuTemplate } = require('./menu.cjs');
const { createUpdater } = require('./updater.cjs');
const { ConversationStore } = require('./conversations.cjs');
const { ConversationProcesses } = require('./conversation-process.cjs');

const resourcePath = app.isPackaged ? path.join(process.resourcesPath, 'workbench') : path.resolve(__dirname, '../macos');
const workbench = path.join(resourcePath, 'index.html');
const trustedURL = pathToFileURL(workbench).href;
const build = app.getVersion();
const windows = new Map();
const themes = new Set(['system', 'dark', 'navy', 'light']);
const installing = new Set();
const fileOps = new Set(['readFile', 'saveFile', 'createFile', 'createFolder', 'renameFile', 'copyItems', 'pasteItems', 'deleteFile']);
const editActions = new Set(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']);
const fileClipboardType = 'text/uri-list';
const cutClipboardType = 'web application/x-a8-cut';
let cutFile;
let settings, settingsFile, pluginsFolder, models, account, conversationStore;
let settingsQueue = Promise.resolve();
let gitQueue = Promise.resolve();
let fileQueue = Promise.resolve();
const updates = createUpdater({
  app, dialog, BrowserWindow,
  lastCheck: () => settings.lastUpdateCheck,
  recordCheck: when => queueSettings(next => { next.lastUpdateCheck = when; }),
  prepareInstall: async () => {
    await Promise.all([...windows.values()].filter(state => state.ready).map(async ({ win }) => {
      try {
        await win.webContents.executeJavaScript('window.flushPendingSave()');
      } catch (error) {
        if (!win.isDestroyed()) throw error;
      }
    }));
    await fileQueue;
  },
});
if (process.platform === 'win32') autoUpdater.on('before-quit-for-update', () => {
  for (const state of windows.values()) state.allowClose = true;
});

function broadcast(type, payload) {
  for (const state of windows.values()) {
    state.emit(type, type === 'modelSettings' ? { ...payload, ...models.snapshot(state.modelPreferences) } : payload);
  }
}

function queueSettings(change) {
  const next = settingsQueue.then(async () => {
    const nextSettings = structuredClone(settings);
    change(nextSettings);
    await workspace.atomicWrite(settingsFile, JSON.stringify(nextSettings));
    settings = nextSettings;
  });
  settingsQueue = next.catch(() => {});
  return next;
}

async function select(state, value) {
  const project = await workspace.folder(value);
  const previous = state.project;
  await queueSettings(next => {
    next.projects = [project, ...next.projects.filter(item => path.relative(item, project) !== '')].slice(0, 30);
  });
  if (previous !== project) {
    state.terminals.close();
    state.conversationProcesses.close();
    conversationStore?.release(state.conversationOwner);
  }
  state.project = project;
  broadcast('projects', { items: settings.projects });
  state.emit('projects', { items: settings.projects, selected: project });
  return project;
}

function cliStatus() {
  return Object.keys(plugins).map(id => {
    const file = pluginExecutable(pluginsFolder, id);
    const conversationReady = !!file && (id !== 'claude' ||
      !!executable('claude-agent-acp', [path.join(pluginsFolder, 'claude', 'node_modules', '.bin')]));
    return { id, path: file, installed: !!file, conversationReady };
  });
}

async function installPlugin(id) {
  if (!Object.hasOwn(plugins, id) || installing.has(id)) return;
  installing.add(id);
  broadcast('cliPluginInstalling', { id });
  try {
    await install(pluginsFolder, id);
    broadcast('cliPluginInstallFinished', { id, success: true });
  } catch (error) {
    broadcast('cliPluginInstallFinished', { id, success: false });
    broadcast('notice', { message: error.message });
  } finally {
    installing.delete(id);
    broadcast('cliPlugins', { items: cliStatus() });
  }
}

async function choose(state, properties, defaultPath, title) {
  const result = await dialog.showOpenDialog(state.win, { properties, defaultPath, title });
  return result.canceled ? undefined : result.filePaths[0];
}

async function menuAction(state, action) {
  if (!commands.some(command => command.action === action)) return;
  const { win, emit } = state;
  if (action === 'newWindow') await createWindow();
  else if (action === 'about') await dialog.showMessageBox(win, { type: 'info', title: '关于 A8 IDE', message: 'A8 IDE · ' + build });
  else if (action === 'checkForUpdates') await updates.check(win);
  else if (action === 'minimize') win.minimize();
  else if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
  else if (['zoomIn', 'zoomOut', 'zoomReset'].includes(action)) {
    const zoom = win.webContents.getZoomFactor();
    win.webContents.setZoomFactor(action === 'zoomReset' ? 1 : Math.max(0.7, Math.min(1.8, zoom + (action === 'zoomIn' ? 0.1 : -0.1))));
  } else if (editActions.has(action)) {
    const handled = await win.webContents.executeJavaScript('window.workbenchEdit(' + JSON.stringify(action) + ')');
    if (!handled && !win.isDestroyed()) win.webContents[action]();
  } else emit('menuAction', { action });
}

async function projectSetup(state, body) {
  const event = { id: body.id, action: body.action };
  try {
    if (body.action === 'initial') event.path = state.project ? path.dirname(state.project) : app.getPath('home');
    else if (body.action === 'pick') event.path = await choose(state, ['openDirectory', 'createDirectory'], body.path, '选择项目存放目录');
    else if (body.action === 'create') {
      const parent = await workspace.folder(body.path);
      event.path = path.join(parent, workspace.segment(String(body.name ?? '').trim()));
      await fs.mkdir(event.path);
    }
    state.emit('projectSetup', event);
    if (body.action === 'create' && event.path) await select(state, event.path);
  } catch (error) {
    state.emit('projectSetup', { ...event, path: undefined, error: error.code === 'EEXIST' ? '此位置已有同名文件或文件夹' : error.message });
  }
}

async function handleProject(state, body) {
  const { op, path: relative, project } = body;
  const { emit } = state;
  if (op === 'projectSetup') return projectSetup(state, body);
  if (op === 'openSavedProject') {
    if (settings.projects.includes(body.path)) await select(state, body.path);
    return;
  }
  if (op === 'chooseProject' || op === 'chooseGitCloneFolder') {
    const selected = await choose(state, ['openDirectory', 'createDirectory'], state.project);
    if (selected && op === 'chooseProject') await select(state, selected);
    if (selected && op === 'chooseGitCloneFolder') {
      state.cloneFolder = await workspace.folder(selected);
      emit('gitCloneFolder', { path: state.cloneFolder });
    }
    return;
  }
  if (op === 'openResource') {
    const selected = await choose(state, ['openFile'], state.project);
    if (!selected) return;
    const file = await fs.realpath(selected);
    const root = state.project && workspace.inside(state.project, file) ? state.project : await select(state, path.dirname(file));
    emit('openResource', { project: root, path: workspace.relativeName(root, file) });
    return;
  }
  if (op === 'gitClone') {
    const result = {};
    try {
      const parent = await workspace.folder(body.folder);
      if (parent !== state.cloneFolder && parent !== state.project && !settings.projects.includes(parent)) {
        throw new Error('请选择克隆目录');
      }
      result.path = await git.clone(body.address, parent, body.name);
      emit('gitCloneResult', result);
      await select(state, result.path);
    } catch (error) {
      emit('gitCloneResult', { error: error.message });
    }
    return;
  }
  const root = state.project;
  if (!root || (op !== 'switchProcessModel' && project !== root)) return;
  const event = { project, path: relative };
  if (op === 'git') {
    const response = { project, action: body.action, id: body.id };
    try {
      Object.assign(response, await git.perform(root, body));
    } catch (error) {
      response.error = error.message;
    }
    emit('git', response);
    return;
  }
  if (op === 'listFiles') {
    emit('files', { project, items: await workspace.list(root) });
    return;
  }
  if (op === 'searchProject') {
    emit('searchResults', { project, query: String(body.query ?? '').trim(), items: await workspace.search(root, body.query) });
    return;
  }
  if (op === 'resolveDefinition') {
    const result = await workspace.definition(root, body);
    if (result) emit('definition', { ...result, project, source: relative });
    return;
  }
  if (op === 'copyItems') {
    const source = await workspace.entry(root, relative);
    await fs.lstat(source);
    const payload = { [fileClipboardType]: pathToFileURL(source).href };
    const moving = body.mode === 'cut';
    const token = moving ? randomUUID() : null;
    if (moving) payload[cutClipboardType] = token;
    await clipboard.write([new ClipboardItem(payload)]);
    cutFile = moving ? { project, relative, token } : undefined;
    emit('notice', { message: (moving ? '已剪切 ' : '已复制 ') + path.basename(source) });
    return;
  }
  if (op === 'pasteItems') {
    let request = body;
    let clipboardPaths;
    let usingCutClipboard = false;
    if (!Array.isArray(body.paths)) {
      const item = (await clipboard.read()).find(item => item.types.includes(fileClipboardType));
      if (!item) {
        emit('notice', { message: '剪贴板里没有文件' });
        return;
      }
      usingCutClipboard = cutFile?.project === project && item.types.includes(cutClipboardType) &&
        await (await item.getType(cutClipboardType)).text() === cutFile.token;
      request = { target: body.target, mode: usingCutClipboard ? 'cut' : 'copy' };
      if (usingCutClipboard) {
        request.paths = [cutFile.relative];
      } else {
        const uris = await (await item.getType(fileClipboardType)).text();
        clipboardPaths = uris.split(/\r?\n/).map(uri => uri.trim())
          .filter(uri => /^file:\/\//i.test(uri)).map(uri => fileURLToPath(uri));
        if (!clipboardPaths.length) {
          emit('notice', { message: '剪贴板里没有文件' });
          return;
        }
      }
    }
    const moves = [];
    try {
      await workspace.paste(root, request, moves, clipboardPaths);
    } finally {
      if (usingCutClipboard && moves.length) cutFile = undefined;
      emit('pasted', { project, moves });
    }
    return;
  }
  if (op === 'readFile') {
    try {
      const { type, ...data } = await workspace.read(await workspace.entry(root, relative));
      emit(type, { ...event, ...data });
    } catch (error) {
      emit('fileUnavailable', { ...event, message: error.message });
    }
    return;
  }
  if (op === 'startTerminal' || op === 'startProcess' || op === 'switchProcessModel') {
    try {
      if (op === 'startTerminal') {
        const cwd = await workspace.entry(root, body.cwd ?? '', true);
        const file = body.runFile ? await workspace.entry(root, body.runFile) : null;
        if (file && !(await fs.stat(file)).isFile()) throw new Error('请选择要运行的文件');
        if (state.project === root && !state.win.isDestroyed() && !state.cancelled.delete(body.id)) {
          state.terminals.start(body, { cwd, ...terminalLaunch(file) });
        }
      } else {
        const { id, route } = body;
        const switching = op === 'switchProcessModel';
        const previous = state.terminals.items.get(id);
        const client = switching ? previous?.cli : body.client;
        const command = client?.startsWith('custom-') ? client.slice('custom-'.length) : undefined;
        if (switching && !client) throw new Error('CLI 会话已退出');
        if (switching && body.busy) throw new Error('请等当前操作结束，再切换模型。');
        const file = pluginExecutable(pluginsFolder, client, command);
        if (!file) throw new Error('未找到 CLI，请先在 CLI 插件页面安装');
        const options = models.route(client, route, { preferences: state.modelPreferences });
        if (options.settings) {
          const folder = path.join(app.getPath('sessionData'), 'model-launch');
          await fs.mkdir(folder, { recursive: true });
          const config = path.join(folder, randomUUID() + '.json');
          await workspace.atomicWrite(config, JSON.stringify(options.settings));
          options.env.QWEN_CODE_SYSTEM_SETTINGS_PATH = config;
          options.cleanup = () => fs.rm(config, { force: true }).catch(() => {});
        }
        try {
          if (state.project === root && !state.win.isDestroyed() && !state.cancelled.delete(id)) {
            state.terminals.start(body, { cwd: root, cli: client, file, ...options });
            if (op === 'switchProcessModel') emit('notice', { message: '已用新模型重新启动 CLI 会话' });
          } else options.cleanup?.();
        } catch (error) {
          options.cleanup?.();
          throw error;
        }
      }
    } catch (error) {
      if (op === 'startTerminal') {
        emit('terminalBytes', { id: body.id, data: Buffer.from('\r\n' + error.message + '\r\n').toString('base64') });
        emit('terminalExit', { id: body.id, code: 1 });
      } else emit(op === 'switchProcessModel' ? 'modelSwitchFailed' : 'startFailed', { id: body.id, message: error.message });
    }
    return;
  }
  if (!fileOps.has(op) && op !== 'revealInFinder') return;
  const file = await workspace.entry(root, relative, op === 'revealInFinder');
  if (op === 'saveFile') {
    if (typeof body.content !== 'string' || body.content.length > 2_000_000) throw new Error('文件内容无效或过大');
    await workspace.save(file, body.content);
    emit('saved', event);
  } else if (op === 'createFile' || op === 'createFolder') {
    if (await workspace.exists(file)) throw new Error('目标文件或文件夹已存在');
    await fs.mkdir(path.dirname(file), { recursive: true });
    if (op === 'createFile') await fs.writeFile(file, '', { flag: 'wx' });
    else await fs.mkdir(file);
    emit(op === 'createFile' ? 'fileCreated' : 'folderCreated', event);
  } else if (op === 'renameFile') {
    const destination = await workspace.entry(root, body.newPath);
    if (await workspace.exists(destination) && path.relative(file, destination) !== '') throw new Error('目标文件已存在');
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.rename(file, destination);
    emit('renamed', { ...event, newPath: body.newPath });
  } else if (op === 'deleteFile') {
    await shell.trashItem(file);
    emit('deleted', event);
  } else if (op === 'revealInFinder') shell.showItemInFolder(file);
}

async function handleModels(state, body) {
  const { emit } = state;
  if (body.op === 'modelSettings') {
    emit('modelSettings', models.snapshot(state.modelPreferences));
    return;
  }
  if (body.op === 'updateModelSettings') {
    try {
      const windowChange = body.action === 'enable' || body.action === 'select';
      let imported;
      if (windowChange) models.updateWindow(state.modelPreferences, body);
      else imported = await models.update(body);
      emit('modelSettings', { ...models.snapshot(state.modelPreferences), action: body.action, imported });
      if (!windowChange) {
        for (const other of windows.values()) {
          if (other !== state) other.emit('modelSettings', models.snapshot(other.modelPreferences));
        }
      }
    } catch (error) {
      emit('modelSettingsError', { message: error.message });
    }
    return;
  }
  const types = { syncProviderModels: 'providerModels', testModelConnection: 'modelConnectionTest', syncAutomaticCatalog: 'providerCatalogSync' };
  const result = { requestID: body.requestID, providerID: body.providerID, revision: body.revision };
  try {
    const provider = models.provider(body.providerID);
    const key = models.key(provider.id);
    if (body.op === 'syncAutomaticCatalog') {
      if (provider.id === models.state.a8ProviderID || !provider.automaticProtocols || provider.revision !== body.revision) {
        throw new Error('供应商已变更，请重新同步模型');
      }
      const items = await catalog(provider, key);
      if (!items.length) throw new Error('上游没有返回模型，可手动添加');
      result.added = await models.sync(provider, items);
      broadcast('modelSettings', models.snapshot());
    } else if (body.op === 'syncProviderModels') {
      result.models = await catalog(provider, key);
      result.revision = provider.revision;
    } else {
      if (provider.revision !== body.providerRevision) throw new Error('供应商配置已变更，请重新测试');
      const model = provider.models.find(item => item.id === body.modelID);
      if (body.modelID && (!model || model.revision !== body.modelRevision)) throw new Error('模型配置已变更，请重新测试');
      const supported = model?.protocols ?? ['responses', 'chat', 'anthropic'];
      const wire = !model ? 'chat' : (Object.hasOwn(clients, body.client) ? clients[body.client].find(value => supported.includes(value)) : supported[0]) ?? 'chat';
      Object.assign(result, await testConnection(provider, key, model, wire));
    }
  } catch (error) {
    result.error = error.message;
  }
  emit(types[body.op], result);
}

async function dispatch(state, body) {
  const { emit, terminals, win } = state;
  const { op, id } = body;
  if (op.startsWith('debug') || op === 'jsError') return;
  if (op === 'conversationStore') {
    try {
      if (!state.project || body.project !== state.project) throw new Error('项目已切换。');
      conversationStore ??= new ConversationStore(path.join(app.getPath('userData'), 'conversations.sqlite'));
      emit(op, { request: body.request, result: conversationStore.request(state.project, state.conversationOwner, body) });
    } catch (error) {
      emit(op, { request: body.request, error: error.message });
    }
  } else if (op === 'conversationProcess') {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) return;
    if (body.action === 'stop') state.conversationProcesses.stop(id);
    else if (body.action === 'write') state.conversationProcesses.write(id, body.data);
    else if (body.action === 'start') {
      try {
        if (!state.project || body.project !== state.project) throw new Error('项目已切换。');
        await state.conversationProcesses.start(id, { project: state.project, client: body.client,
          route: body.route, models, pluginsFolder });
      } catch (error) {
        emit(op, { id, phase: 'error', message: error.message });
      }
    }
  } else if (op === 'copyText') {
    if (typeof body.text === 'string') await clipboard.writeText(body.text);
  } else if (op === 'runMenuCommand') await menuAction(state, body.action);
  else if (op === 'openLogin' || op === 'reloginA8') await account.begin();
  else if (op === 'refreshA8Account') await account.profile();
  else if (op === 'syncA8Catalog') await account.sync(body.manual === true);
  else if (op === 'rechargeA8') await account.action('recharge', emit);
  else if (op === 'a8AccountAction') {
    if (themes.has(body.action)) {
      await queueSettings(next => { next.theme = body.action; });
      broadcast('appTheme', { theme: settings.theme });
    } else if (body.action === 'update') await menuAction(state, 'checkForUpdates');
    else await account.action(body.action, emit);
  } else if (op === 'submitA8Feedback') {
    try {
      emit('a8FeedbackResult', { id: await account.feedback(body.message, build) });
    } catch (error) {
      emit('a8FeedbackResult', { error: error.message });
    }
  } else if (['modelSettings', 'updateModelSettings', 'syncProviderModels', 'testModelConnection', 'syncAutomaticCatalog'].includes(op)) {
    await handleModels(state, body);
  } else if (op === 'listCLIPlugins') emit('cliPlugins', { items: cliStatus() });
  else if (op === 'checkCLIExecutable') emit('customCLIStatus', { name: body.name, path: executable(body.name) });
  else if (op === 'installCLIPlugin') await installPlugin(id);
  else if (op === 'terminalInput' || op === 'processInput') terminals.write(id, body.data);
  else if (op === 'sendProcess') {
    if (terminals.items.get(id)?.cli && typeof body.text === 'string') {
      terminals.submit(id, body.text);
    } else emit('processInputFailed', { id, message: 'CLI 会话已退出，请重新打开' });
  } else if (op === 'terminalResize' || op === 'resizeProcess') terminals.resize(id, body.cols, body.rows);
  else if (op === 'terminalTerminate' || op === 'terminateProcess') {
    if (!terminals.items.has(id) && state.cancelled.size < 100) state.cancelled.add(id);
    terminals.stop(id);
  } else if (op === 'closeReady') {
    await fileQueue;
    if (!win.isDestroyed()) {
      state.allowClose = true;
      win.close();
    }
  } else if (op === 'git' || op === 'gitClone') {
    const next = gitQueue.then(() => handleProject(state, body));
    gitQueue = next.catch(() => {});
    await next;
  } else if (fileOps.has(op) || op === 'startTerminal') {
    const next = fileQueue.then(() => handleProject(state, body));
    fileQueue = next.catch(() => {});
    await next;
  } else await handleProject(state, body);
}

async function createWindow() {
  const win = new BrowserWindow({
    width: 1360, height: 880, minWidth: 760, minHeight: 480, show: false, backgroundColor: '#1a1b1f',
    icon: path.join(resourcePath, 'A8-Icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  const emit = (type, payload = {}) => {
    if (!win.isDestroyed() && win.webContents.getURL() === trustedURL) win.webContents.send('a8:event', { type, ...payload });
  };
  const state = { win, emit, project: '', terminals: new Terminals(emit), modelPreferences: models.windowPreferences(),
    conversationProcesses: new ConversationProcesses(emit), conversationOwner: randomUUID(), cancelled: new Set() };
  windows.set(win.webContents.id, state);
  const id = win.webContents.id;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  win.webContents.session.setPermissionCheckHandler(() => false);
  win.on('close', event => {
    if (state.allowClose || !state.ready || win.webContents.isCrashed()) return;
    event.preventDefault();
    if (state.closing) return;
    state.closing = setTimeout(async () => {
      await fileQueue;
      if (win.isDestroyed()) return;
      state.allowClose = true;
      win.close();
    }, 3000);
    emit('prepareClose');
  });
  win.on('closed', () => {
    clearTimeout(state.closing);
    state.terminals.close();
    state.conversationProcesses.close();
    conversationStore?.release(state.conversationOwner);
    windows.delete(id);
  });
  win.once('ready-to-show', () => win.show());
  await win.loadFile(workbench);
  state.ready = true;
  emit('commandCatalog', { commands });
  emit('appBuild', { version: build });
  emit('appTheme', { theme: settings.theme });
  emit('a8Account', { signedIn: !!models.state.account });
  emit('modelSettings', models.snapshot(state.modelPreferences));
  emit('projects', { items: settings.projects });
  emit('cliPlugins', { items: cliStatus() });
}

function receiveCallback(value) {
  if (!value || !account) return;
  account.callback(value).catch(error => broadcast('error', { message: error.message }));
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_event, argv) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win?.isMinimized()) win.restore();
    win?.focus();
    receiveCallback(argv.find(arg => arg.startsWith(scheme + '://')));
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(async () => {
    const directory = app.getPath('userData');
    settingsFile = path.join(directory, 'settings.json');
    pluginsFolder = path.join(directory, 'CLI Plugins');
    await fs.mkdir(directory, { recursive: true });
    settings = { projects: [], theme: 'dark' };
    try {
      const saved = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
      if (Array.isArray(saved.projects)) settings.projects = saved.projects.filter(item => typeof item === 'string');
      if (themes.has(saved.theme)) settings.theme = saved.theme;
      if (Number.isFinite(saved.lastUpdateCheck)) settings.lastUpdateCheck = saved.lastUpdateCheck;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    models = new Models(path.join(directory, 'model-settings.json'), safeStorage);
    await models.load();
    account = new Account(models, url => shell.openExternal(url), broadcast);
    if (process.platform === 'win32') {
      if (app.isPackaged) app.setAsDefaultProtocolClient(scheme);
      else app.setAsDefaultProtocolClient(scheme, process.execPath, [__dirname]);
    } else if (process.platform === 'linux' && app.isPackaged &&
               !app.isDefaultProtocolClient(scheme)) {
      app.setAsDefaultProtocolClient(scheme);
    }
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(action => {
      const state = windows.get(BrowserWindow.getFocusedWindow()?.webContents.id);
      if (state) menuAction(state, action).catch(error => state.emit('error', { message: error.message }));
    })));
    ipcMain.on('a8:operation', (event, body) => {
      const state = windows.get(event.sender.id);
      if (!state || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== trustedURL ||
          !body || typeof body.op !== 'string') return;
      dispatch(state, body).catch(error => state.emit('error', { message: error.message }));
    });
    await createWindow();
    updates.start();
    void account.sync();
    void account.profile();
  }).catch(error => {
    dialog.showErrorBox('A8 IDE 无法启动', error.message);
    app.quit();
  });
}
