const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const managerSource = readFileSync(path.join(__dirname, '../model-manager.js'), 'utf8');
const workbench = readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const sessionFunctions = workbench.slice(workbench.indexOf('function canWriteCLI('), workbench.indexOf('function renderA8Account('));
const historyPicker = workbench.slice(workbench.indexOf('const codexHistoryDialog ='), workbench.indexOf('$("sessions").onclick'));

function setup({ windowsHost = false, client = 'codex' } = {}) {
  const plugin = { id: client, name: client };
  const oldSession = { id: 'original', cli: client, route: 'model:provider-revision:model-revision:responses',
    started: true, log: '' };
  const sessions = [oldSession];
  const calls = [];
  const terminal = { term: { write() {}, writeln() {} } };
  const controls = new Map();
  const context = vm.createContext({
    $: id => {
      if (!controls.has(id)) {
        const classes = new Set(['is-hidden']);
        controls.set(id, {
          classList: {
            contains: name => classes.has(name),
            toggle: (name, hidden) => hidden ? classes.add(name) : classes.delete(name)
          },
          addEventListener() {}
        });
      }
      return controls.get(id);
    },
    activeSession: oldSession.id,
    busy: {},
    cliInstalling: new Set(),
    cliPlugins: [plugin],
    cliSessionSequence: 1,
    cliStatus: { [client]: { path: '/bin/' + client } },
    root: '/project',
    sessions,
    windowsHost,
    selectedPlugin: () => plugin,
    manuallyClosedCLI: new Set(),
    quickAccess: { refreshModels() {} },
    bridge: (op, body) => calls.push({ op, ...body }),
    renderSessions: () => vm.runInContext('modelManager.updateHint()', context),
    showCLIChat() {},
    showCLIMessage() {},
    notice() {},
    cliTerminal: () => terminal,
    clearTimeout() {},
    setTimeout() {},
    idleTimers: {},
    cleanOutput: text => text,
    window: { addEventListener() {}, setInterval() {} },
    document: { addEventListener() {} }
  });
  vm.runInContext(managerSource + '\n' + sessionFunctions, context);
  const manager = vm.runInContext('modelManager', context);
  manager.renderChooser = () => {};
  manager.setFormBusy = () => {};
  manager.state = {
    enabled: true,
    clients: { [client]: ['responses'] },
    providers: [{ id: 'provider', revision: 'provider-revision', models: [{ id: 'model', revision: 'model-revision' }] }],
    selections: { [client]: 'model' }
  };
  manager.bind();
  controls.set('cli', { value: client });
  function toggle(enabled) {
    manager.receive({ ...manager.state, type: 'modelSettings', action: 'enable', enabled });
  }
  return { calls, context, controls, oldSession, sessions, toggle };
}

for (const [name, options] of [['Windows Codex', { windowsHost: true }],
  ['Claude', { client: 'claude' }]]) {
  test(name + ' keeps the live session writable when IDE models are enabled or disabled', () => {
    const { calls, context, controls, oldSession, sessions, toggle } = setup(options);
    const ideRoute = oldSession.route;
    context.updateCLIProgramStatus(oldSession, 'working');
    toggle(false);
    context.ensureSelectedCLI();
    assert.deepEqual(sessions, [oldSession]);
    assert.equal(context.activeSession, oldSession.id);
    assert.equal(oldSession.route, ideRoute);
    assert.equal(oldSession.programStatus, 'working');
    assert.match(controls.get('ideModelHint').textContent, /新设置用于新建会话/);
    assert.deepEqual(calls, []);
    assert.equal(context.sendText('Continue in the IDE session'), true);
    assert.deepEqual(calls.shift(), { op: 'sendProcess', id: oldSession.id, text: 'Continue in the IDE session' });

    context.startCLI();
    const nativeSession = sessions[1];
    assert.equal(nativeSession.route, 'native');
    assert.equal(calls.shift().route, 'native');
    toggle(true);
    context.ensureSelectedCLI();
    assert.equal(sessions.length, 2);
    assert.equal(context.activeSession, nativeSession.id);
    assert.deepEqual(calls, []);
    assert.equal(context.sendText('Continue in the native session'), true);
    assert.deepEqual(calls.shift(), { op: 'sendProcess', id: nativeSession.id, text: 'Continue in the native session' });
  });
}

test('disabling IDE models offers native continuation in the current window', () => {
    const { calls, context, controls, oldSession, sessions, toggle } = setup();
  context.cliTerminal = () => ({ term: { write() {}, buffer: { active: {
    cursorX: 2, baseY: 0, cursorY: 0, getLine: () => ({ translateToString: () => '› Ask Codex to do anything' })
  } } } });
  context.updateCLIProgramStatus(oldSession, 'working');
  toggle(false);
  assert.equal(controls.get('applyIDEModel').disabled, true);
  assert.equal(context.sendText('Do not send to the old provider'), false);
  assert.deepEqual(calls, []);
  assert.match(controls.get('codexCurrentModel').textContent, /^IDE 模型/);
  context.updateCLIProgramStatus(oldSession, 'done');
  assert.equal(controls.get('applyIDEModel').disabled, false);
  assert.equal(controls.get('applyIDEModel').textContent, '用 Codex 原生模型继续');
  controls.get('applyIDEModel').onclick();
  assert.deepEqual(calls.shift(), { op: 'switchProcessModel', id: oldSession.id, route: 'native',
    repairHistory: false, busy: false, composerEmpty: true });
  assert.equal(context.sendText('Wait for native Codex'), false);
  context.receiveCLIEvent({ id: oldSession.id, type: 'started', route: 'native', resetTerminal: true });
  assert.deepEqual(sessions, [oldSession]);
  assert.equal(controls.get('codexCurrentModel').textContent, 'Codex 原生模型');
  assert.equal(context.sendText('Continue with Codex'), true);
  assert.deepEqual(calls, [{ op: 'sendProcess', id: oldSession.id, text: 'Continue with Codex' }]);
});

test('changing the IDE model in one window leaves the other window session writable', () => {
  const first = setup();
  const second = setup();
  second.context.root = '/other-project';
  first.toggle(false);
  assert.equal(first.context.sendText('Wait for native route'), false);
  assert.equal(second.context.sendText('Continue in the other window'), true);
  assert.deepEqual(second.calls.shift(), { op: 'sendProcess', id: second.oldSession.id, text: 'Continue in the other window' });
  assert.equal(second.context.activeSession, second.oldSession.id);
  assert.deepEqual(second.sessions, [second.oldSession]);
  second.context.startCLI();
  assert.equal(second.calls.shift().route, second.oldSession.route);
});

function setComposer(context, session, line = '› Ask Codex to do anything') {
  const buffer = { cursorX: 2, baseY: 0, cursorY: 0,
    getLine: () => ({ translateToString: () => line }) };
  context.cliTerminal = () => ({ term: { write() {}, writeln() {}, buffer: { active: buffer } } });
  context.updateCLIProgramStatus(session, 'done');
}

function expectSwitch(calls, session, route) {
  assert.deepEqual(calls.shift(), { op: 'switchProcessModel', id: session.id, route,
    repairHistory: false, busy: false, composerEmpty: true });
}

for (const [client, cursorX, border, draft, empty] of [
  ['claude', 2, '────────', '❯ draft', '❯'],
  ['qwen', 4, '  ────────', '  > draft', '  >   Type your message or @path/to/file'],
]) test(`${client} changes the upstream only after its composer is idle and empty`, () => {
  const { calls, context, controls, oldSession, sessions } = setup({ client });
  context.receiveCLIEvent({ id: oldSession.id, type: 'started', route: oldSession.route,
    modelRouting: true, modelID: 'model-a' });
  vm.runInContext(`
    modelManager.state.clients['${client}'] = ['anthropic'];
    sessions[0].route = modelManager.route('${client}');
    modelManager.state.providers.push({ id: 'provider-b', revision: 'pb', models: [
      { id: 'other', name: 'Provider B', modelID: 'model-b', revision: 'v2' }
    ] });
  `, context);
  const route = 'other:pb:v2:anthropic';
  const generation = oldSession.processGeneration;
  const rows = [border, draft, border];
  const buffer = { cursorX, baseY: 0, cursorY: 1,
    getLine: row => ({ translateToString: () => rows[row] ?? '' }) };
  context.cliTerminal = () => ({ term: { buffer: { active: buffer } } });
  context.updateCLIProgramStatus(oldSession, 'working');
  vm.runInContext(`
    modelManager.receive({ ...modelManager.state, action: 'select',
      selectionSession: activeSession, selections: { '${client}': 'other' } });
  `, context);
  assert.equal(controls.get('applyIDEModel').disabled, true);
  assert.equal(context.sendText('Do not send while switching'), false);
  assert.deepEqual(calls, []);
  context.updateCLIProgramStatus(oldSession, 'idle');
  context.refreshCLIModelAvailability(oldSession);
  assert.deepEqual(calls, []);
  assert.match(controls.get('codexCurrentModel').textContent, /model-a$/);
  rows[1] = empty;
  context.refreshCLIModelAvailability(oldSession);
  expectSwitch(calls, oldSession, route);
  context.receiveCLIEvent({ id: oldSession.id, type: 'processModelSelected', route, modelID: 'model-b' });
  assert.deepEqual(sessions, [oldSession]);
  assert.equal(oldSession.processGeneration, generation);
  assert.match(controls.get('codexCurrentModel').textContent, /model-b$/);
  assert.equal(context.sendText('Continue after switching'), true);
  assert.deepEqual(calls, [{ op: 'sendProcess', id: oldSession.id, text: 'Continue after switching' }]);
});

test('Kimi keeps the session protocol when the selected model supports multiple protocols', () => {
  const { calls, context, controls, oldSession } = setup({ client: 'kimi' });
  oldSession.modelRouting = true;
  oldSession.modelWire = 'anthropic';
  oldSession.route = 'model:provider-revision:model-revision:anthropic';
  const rows = [' ╭───────╮', ' │ >     │', ' ╰───────╯'];
  const buffer = { cursorX: 5, baseY: 0, cursorY: 1,
    getLine: row => ({ translateToString: () => rows[row] ?? '' }) };
  context.cliTerminal = () => ({ term: { buffer: { active: buffer } } });
  context.updateCLIProgramStatus(oldSession, 'idle');
  vm.runInContext(`
    modelManager.state.clients.kimi = ['chat', 'anthropic'];
    modelManager.state.providers[0].models.push(
      { id: 'chat-only', revision: 'v2', protocols: ['chat'] },
      { id: 'both', revision: 'v3', protocols: ['chat', 'anthropic'] },
    );
    modelManager.receive({ ...modelManager.state, action: 'select',
      selectionSession: activeSession, selections: { kimi: 'chat-only' } });
  `, context);
  assert.deepEqual(calls, []);
  assert.match(controls.get('ideModelHint').textContent, /不同的 API 协议/);
  vm.runInContext(`
    modelManager.receive({ ...modelManager.state, action: 'select',
      selectionSession: activeSession, selections: { kimi: 'both' } });
  `, context);
  expectSwitch(calls, oldSession, 'both:provider-revision:v3:anthropic');
});

test('a switch failure keeps the previous route and blocks sending until retry succeeds', () => {
  const { calls, context, controls, oldSession } = setup();
  const originalRoute = oldSession.route;
  setComposer(context, oldSession);
  vm.runInContext('modelManager.state.providers[0].models.push({ id: "other", revision: "v2", ' +
    'modelID: "model-b", name: "Model B" }); modelManager.receive({ ...modelManager.state, ' +
    'action: "select", selectionSession: activeSession, selections: { codex: "other" } })', context);
  const route = 'other:provider-revision:v2:responses';
  expectSwitch(calls, oldSession, route);
  context.receiveCLIEvent({ id: oldSession.id, type: 'modelSwitchFailed', message: 'Model unavailable' });
  assert.equal(oldSession.route, originalRoute);
  assert.match(controls.get('ideModelHint').textContent, /Model unavailable/);
  assert.equal(context.sendText('Do not use the previous route'), false);
  context.refreshCLIModelAvailability(oldSession);
  assert.deepEqual(calls, []);
  controls.get('applyIDEModel').onclick();
  expectSwitch(calls, oldSession, route);
  context.receiveCLIEvent({ id: oldSession.id, type: 'processModelSelected', route, modelID: 'model-b' });
  assert.equal(context.sendText('Continue'), true);
});

test('changing the default keeps a manually closed CLI closed', () => {
  const { calls, context, oldSession, sessions, toggle } = setup();
  sessions.length = 0;
  context.activeSession = '';
  context.manuallyClosedCLI.add(oldSession.cli);
  toggle(false);
  assert.deepEqual(calls, []);
  assert.deepEqual(sessions, []);
});

test('a failed macOS migration keeps the same tab and offers a retry', () => {
  const { calls, context, controls, oldSession, sessions, toggle } = setup();
  toggle(false);
  oldSession.route = 'native';
  oldSession.encryptedHistoryError = true;
  vm.runInContext('modelManager.updateHint()', context);
  controls.get('applyIDEModel').onclick();
  vm.runInContext('receiveCLIEvent({ id: activeSession, type: "startFailed", message: "Migration failed", canRetry: true })', context);
  assert.equal(sessions.length, 1);
  assert.equal(controls.get('applyIDEModel').textContent, '恢复对话');
  controls.get('applyIDEModel').onclick();
  assert.equal(calls[1].op, 'switchProcessModel');
  assert.equal(calls[1].id, oldSession.id);
});

test('an existing native Codex encryption error offers to migrate the same conversation', () => {
  const { calls, context, controls, oldSession } = setup();
  vm.runInContext('modelManager.state.enabled = false; sessions[0].route = "native"', context);
  context.receiveCLIEvent({ id: oldSession.id, type: 'output', text: '{"code":"invalid_encrypted_' });
  context.receiveCLIEvent({ id: oldSession.id, type: 'output', text: 'content"}' });
  assert.equal(controls.get('applyIDEModel').textContent, '恢复对话');
  controls.get('applyIDEModel').onclick();
  assert.deepEqual(calls, [{ op: 'switchProcessModel', id: oldSession.id, route: 'native',
    repairHistory: true, busy: false }]);
});

test('a rejected /resume in an IDE tab restarts with the selected ID from the error', () => {
  const { calls, context, oldSession, sessions } = setup();
  const selectedThread = '6ade674b-dc0c-40a8-be89-efda010447fa';
  const lines = [
    '■ Failed to resume session from /path/to/codex/',
    'sessions/rollout-2026-12-01T09-00-00-6ade674b-dc0c-',
    '40a8-be89-efda010447fa.jsonl: thread/resume failed during TUI bootstrap:',
    "Cannot change this thread's model provider from `openai` to `a8ide` on resume."
  ];
  paintResumePicker(context, oldSession.id);
  context.busy[oldSession.id] = true;
  paintCodexScreen(context, oldSession.id, lines);
  assert.deepEqual(calls, [{ op: 'switchProcessModel', id: oldSession.id, route: oldSession.route,
    repairHistory: false, busy: true, recoverProvider: true, selectedThread }]);
  assert.equal(sessions.length, 1);
  assert.equal(vm.runInContext('canWriteCLI(sessions[0])', context), false);
  context.receiveCLIEvent({ id: oldSession.id, type: 'started', route: oldSession.route, resetTerminal: true });
  assert.equal(context.activeSession, oldSession.id);
  assert.equal(vm.runInContext('canWriteCLI(sessions[0])', context), true);
  paintCodexScreen(context, oldSession.id, lines);
  assert.equal(calls.length, 1);
  paintResumePicker(context, oldSession.id);
  paintCodexScreen(context, oldSession.id, lines);
  assert.equal(calls.length, 2);
});

function paintResumePicker(context, id) {
  paintCodexScreen(context, id, ['Resume a previous session', 'Filter: Cwd  Sort: Updated']);
}

function paintCodexScreen(context, id, lines) {
  const terminal = {
    rows: lines.length,
    buffer: { active: { baseY: 0, getLine: row => ({ translateToString: () => lines[row] }) } },
    write() {}
  };
  context.cliTerminal = () => ({ term: terminal });
  context.writeCLIOutput = (sessionID, data, done) => done();
  context.receiveCLIEvent({ id, type: 'output', data: 'bytes', text: '' });
}

test('a provider-unavailable screen restarts native Codex using the selected thread from the exit footer', () => {
  const { calls, context, oldSession } = setup();
  vm.runInContext('modelManager.state.enabled = false; sessions[0].route = "native"', context);
  paintResumePicker(context, oldSession.id);
  paintCodexScreen(context, oldSession.id, [
    'Model', 'provider unavailable', 'c continue in new chat · n start fresh'
  ]);
  assert.deepEqual(calls, [{ op: 'switchProcessModel', id: oldSession.id, route: 'native',
    repairHistory: false, busy: false, recoverProvider: true, selectedThread: undefined }]);
});

test('unidentified provider messages do not restart the current thread', () => {
  const { calls, context, oldSession } = setup();
  paintCodexScreen(context, oldSession.id, [
    "Cannot change this thread's model provider from `openai` to `a8ide` on resume."
  ]);
  paintCodexScreen(context, oldSession.id, ['Model provider unavailable']);
  assert.deepEqual(calls, []);
});

test('a command center error without a selected ID leaves navigation in Codex', () => {
  const { calls, context, oldSession } = setup();
  let historyOpens = 0;
  context.$('codexHistoryButton').click = () => { historyOpens++; };
  const lines = [
    'Unable to complete action',
    'Failed to attach to task: thread/resume failed during TUI bootstrap:',
    "thread/resume failed: failed to load configuration: Cannot change this thread's",
    'model provider from `openai` to `a8ide` on resume. (code -32600)',
    '❯ 1. Return to command center'
  ];
  paintCodexScreen(context, oldSession.id, lines);
  paintCodexScreen(context, oldSession.id, lines);
  assert.equal(historyOpens, 0);
  assert.deepEqual(calls, []);
});

test('a command center rejection recovers the confirmed selection in the same tab', () => {
  const { calls, context, oldSession, sessions } = setup();
  paintCodexScreen(context, oldSession.id, ['Agent command center', '› Target conversation']);
  paintCodexScreen(context, oldSession.id, [
    'Unable to complete action',
    'Failed to attach to task: thread/resume failed during TUI bootstrap:',
    "Cannot change this thread’s model provider from `openai` to `a8ide` on resume.",
    '❯ 1. Return to command center'
  ]);
  assert.deepEqual(calls, [{ op: 'switchProcessModel', id: oldSession.id, route: oldSession.route,
    repairHistory: false, busy: false, recoverProvider: true, selectedThread: undefined,
    fromCommandCenter: true, dismissPicker: true }]);
  context.receiveCLIEvent({ id: oldSession.id, type: 'started', route: oldSession.route, resetTerminal: true });
  assert.equal(sessions.length, 1);
  assert.equal(context.activeSession, oldSession.id);
});

test('a provider recovery startup failure retains the selected thread for retry', () => {
  const { calls, context, controls, oldSession } = setup();
  paintResumePicker(context, oldSession.id);
  paintCodexScreen(context, oldSession.id, ['Model provider unavailable', 'c continue in new chat · n start fresh']);
  const terminal = { term: { writeln() {} } };
  context.cliTerminal = () => terminal;
  context.receiveCLIEvent({ id: oldSession.id, type: 'startFailed', message: 'Start failed', canRetry: true });
  assert.equal(controls.get('applyIDEModel').textContent, '恢复对话');
  controls.get('applyIDEModel').onclick();
  assert.equal(calls[1].id, oldSession.id);
  assert.equal(calls[1].route, oldSession.route);
});

test('the picker restores a native Codex session with the selected IDE model', () => {
  const { calls, context, controls, oldSession, sessions } = setup();
  const dialog = context.$('codexHistoryDialog');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const list = context.$('codexHistoryList');
  const options = [];
  list.replaceChildren = () => { options.length = 0; };
  list.add = option => options.push(option.text);
  list.focus = () => {};
  context.Option = class { constructor(text) { this.text = text; } };
  vm.runInContext(historyPicker, context);

  controls.get('codexHistoryButton').onclick();
  assert.deepEqual(calls[0], { op: 'codexHistory', project: '/project', request: 1 });
  const id = '6ade674b-dc0c-40a8-be89-efda010447fa';
  context.receiveCodexHistory({ request: 1, rows: [{ id, title: 'Native session', provider: 'openai', loginShell: true }] });
  assert.deepEqual(options, ['Native session · openai']);

  controls.get('confirmCodexHistory').onclick();
  const restored = sessions[1];
  assert.equal(sessions[0], oldSession);
  assert.equal(context.activeSession, restored.id);
  assert.equal(calls[1].op, 'startProcess');
  assert.equal(calls[1].route, oldSession.route);
  assert.equal(calls[1].recovery.id, id);
  assert.equal(calls[1].recovery.loginShell, true);
  assert.equal(vm.runInContext('canWriteCLI(sessions[1])', context), false);
  context.receiveCLIEvent({ id: restored.id, type: 'started', route: oldSession.route });
  assert.equal(vm.runInContext('canWriteCLI(sessions[1])', context), true);
});

for (const nativeModelRouting of [false, true]) {
  test(`switches after a native turn through A8, custom and native (native router: ${nativeModelRouting})`, () => {
    const { calls, context, controls, oldSession, sessions } = setup();
    vm.runInContext(`modelManager.state.enabled = false;
      modelManager.state.selections = {};
      modelManager.state.providers[0].models[0].modelID = 'deepseek-v3';
      modelManager.state.providers.push({ id: 'custom-provider', revision: 'p2',
        models: [{ id: 'custom-model', revision: 'm2', name: 'Custom', modelID: 'vendor/custom' }] });`, context);
    oldSession.route = 'native';
    context.receiveCLIEvent({ id: oldSession.id, type: 'started', route: 'native',
      nativeModelRouting, modelID: 'gpt-6.2-sol' });
    assert.equal(context.sendText('First native turn'), true);
    assert.equal(calls.shift().op, 'sendProcess');
    setComposer(context, oldSession);

    function setEnabled(enabled) {
      controls.get('useIDEModel').onchange({ target: { checked: enabled } });
      assert.deepEqual(calls.shift(), { op: 'updateModelSettings', action: 'enable', enabled, sessionID: oldSession.id });
      vm.runInContext(`modelManager.receive({ ...modelManager.state, action: "enable",
        enabled: ${enabled}, selectionSession: activeSession })`, context);
    }
    function pick(id) {
      controls.get('ideModelSelect').onchange({ target: { value: id } });
      assert.deepEqual(calls.shift(), { op: 'updateModelSettings', action: 'select',
        client: 'codex', id, sessionID: oldSession.id });
      vm.runInContext(`modelManager.receive({ ...modelManager.state, action: 'select',
        selections: { codex: '${id}' }, selectionSession: activeSession })`, context);
    }
    function confirm(route, modelID) {
      expectSwitch(calls, oldSession, route);
      assert.equal(context.sendText('Wait for switch'), false);
      context.receiveCLIEvent({ id: oldSession.id, type: nativeModelRouting ? 'processModelSelected' : 'started',
        route, modelID, resetTerminal: !nativeModelRouting });
      assert.equal(oldSession.route, route);
      assert.match(controls.get('codexCurrentModel').textContent,
        route === 'native' ? /Codex 原生模型 · gpt-6\.2-sol/ : /IDE 模型 · (deepseek-v3|vendor\/custom)/);
      assert.deepEqual(sessions, [oldSession]);
      assert.equal(context.sendText('New turn'), true);
      assert.equal(calls.shift().op, 'sendProcess');
      setComposer(context, oldSession);
    }
    setEnabled(true);
    assert.deepEqual(calls, []);
    pick('model');
    confirm('model:provider-revision:model-revision:responses', 'deepseek-v3');
    pick('custom-model');
    confirm('custom-model:p2:m2:responses', 'vendor/custom');
    setEnabled(false);
    confirm('native', 'gpt-6.2-sol');
    setEnabled(true);
    confirm('custom-model:p2:m2:responses', 'vendor/custom');
  });
}

test('a switch chosen with a draft or during a turn waits for the empty composer', () => {
  const { calls, context, controls, oldSession } = setup();
  setComposer(context, oldSession, '› draft');
  vm.runInContext('modelManager.receive({ ...modelManager.state, action: "enable", enabled: false, ' +
    'selectionSession: activeSession })', context);
  assert.equal(controls.get('applyIDEModel').disabled, true);
  assert.equal(context.sendText('Do not use the old provider'), false);
  context.refreshCLIModelAvailability(oldSession);
  assert.deepEqual(calls, []);
  setComposer(context, oldSession);
  context.updateCLIProgramStatus(oldSession, 'working');
  context.refreshCLIModelAvailability(oldSession);
  assert.deepEqual(calls, []);
  context.updateCLIProgramStatus(oldSession, 'done');
  context.refreshCLIModelAvailability(oldSession);
  expectSwitch(calls, oldSession, 'native');
});
