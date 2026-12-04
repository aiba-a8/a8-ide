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
    manager.receive({ ...manager.state, type: 'modelSettings', action: 'enable', enabled,
      selectionSession: context.activeSession });
  }
  return { calls, context, controls, oldSession, sessions, toggle };
}

for (const [name, options] of [['Windows', { windowsHost: true }], ['Claude', { client: 'claude' }]]) {
  test(name + ' starts the CLI with its own config and keeps the old IDE session', () => {
    const { calls, context, oldSession, sessions, toggle } = setup(options);
    toggle(false);
    assert.equal(sessions[0], oldSession);
    assert.equal(vm.runInContext('canWriteCLI(sessions[0])', context), false);
    assert.equal(sessions[1].id, context.activeSession);
    assert.equal(sessions[1].route, 'native');
    assert.deepEqual(calls.map(call => call.op), ['startProcess']);
    assert.equal(calls[0].command, "'/bin/" + oldSession.cli + "'");
    assert.equal(calls[0].route, 'native');
  });
}

test('macOS migrates the selected Codex thread in place in both directions', () => {
  const { calls, context, oldSession, sessions, toggle } = setup();
  toggle(false);
  assert.equal(sessions.length, 1);
  assert.equal(oldSession.id, context.activeSession);
  assert.equal(oldSession.route, 'model:provider-revision:model-revision:responses');
  assert.equal(vm.runInContext('sendText("Keep this draft")', context), false);
  assert.deepEqual(calls, [{ op: 'switchProcessModel', id: oldSession.id, route: 'native',
    repairHistory: false, busy: false }]);
  vm.runInContext('receiveCLIEvent({ id: activeSession, type: "started", route: "native" })', context);
  assert.equal(oldSession.route, 'native');
  toggle(true);
  assert.equal(calls[1].op, 'switchProcessModel');
  assert.equal(calls[1].id, oldSession.id);
  assert.equal(calls[1].route, 'model:provider-revision:model-revision:responses');
});

test('selecting the first IDE model starts migration of the native Codex tab', () => {
  const { calls, context, oldSession, toggle } = setup();
  vm.runInContext('modelManager.state.enabled = false; modelManager.state.selections = {}; sessions[0].route = "native"', context);
  toggle(true);
  assert.deepEqual(calls, []);
  vm.runInContext('modelManager.receive({ ...modelManager.state, type: "modelSettings", action: "select", ' +
    'selectionSession: activeSession, selections: { codex: "model" } })', context);
  assert.deepEqual(calls, [{ op: 'switchProcessModel', id: oldSession.id,
    route: 'model:provider-revision:model-revision:responses', repairHistory: false, busy: false }]);
});

test('a failed macOS migration keeps the same tab and offers a retry', () => {
  const { calls, context, controls, oldSession, sessions, toggle } = setup();
  toggle(false);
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
