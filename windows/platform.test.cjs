const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Account } = require('./account.cjs');
const git = require('./git.cjs');
const { Models } = require('./models.cjs');
const { Terminals, terminalLaunch } = require('./terminal.cjs');
const { releasePayload, verifyRelease, verifyInstaller } = require('./update-signature.cjs');
const workspace = require('./workspace.cjs');

async function temporary(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'a8-windows-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  return workspace.folder(folder);
}

test('binds a Windows update to its signed version and installer', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const installer = Buffer.from('test installer');
  const filename = path.join(await temporary(t), 'installer.exe');
  const file = {
    url: 'A8-IDE-Windows-0.2.1-x64-Setup.exe',
    size: installer.length,
    sha512: createHash('sha512').update(installer).digest('base64'),
  };
  const release = { version: '0.2.1', files: [file] };
  release.a8Signature = sign(null, releasePayload(release), privateKey).toString('base64');
  verifyRelease(release, key);
  assert.throws(() => verifyRelease({
    ...release, version: '0.2.2', files: [{ ...file, url: 'A8-IDE-Windows-0.2.2-x64-Setup.exe' }],
  }, key), /signature/);
  await fs.writeFile(filename, installer);
  await verifyInstaller(filename, release);
  await fs.writeFile(filename, Buffer.alloc(installer.length));
  await assert.rejects(verifyInstaller(filename, release), /does not match/);
});

test('opens, searches and saves a Unicode file while retaining CRLF and BOM', async t => {
  const root = await temporary(t);
  const file = await workspace.entry(root, '工作区/示例.txt');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, '\uFEFF第一行\r\n旧行\r\n');
  assert.deepEqual(await workspace.list(root), ['工作区/', '工作区/示例.txt']);
  assert.equal((await workspace.read(file)).content, '第一行\r\n旧行\r\n');
  await workspace.save(file, '第一行\n第二行\n');
  assert.equal(await fs.readFile(file, 'utf8'), '\uFEFF第一行\r\n第二行\r\n');
  assert.deepEqual(await workspace.search(root, '第二'), [
    { path: '工作区/示例.txt', line: 2, column: 1, preview: '第二行' }
  ]);
  await assert.rejects(workspace.entry(root, '../外部.txt'));
  if (process.platform !== 'linux') await assert.rejects(workspace.entry(root, '工作区/CON.txt'));
});

test('lists source files before a large nested release fills the explorer', async t => {
  const root = await temporary(t);
  const generated = path.join(root, 'releases', 'package', 'dependencies');
  await fs.mkdir(generated, { recursive: true });
  for (let index = 0; index < 3_000; index++) {
    await fs.writeFile(path.join(generated, `${index}.txt`), '');
  }
  await fs.mkdir(path.join(root, 'sources'));
  await fs.writeFile(path.join(root, 'sources', '项目.js'), '');
  await fs.mkdir(path.join(root, 'build'));

  const files = await workspace.list(root);
  assert.equal(files.length, 3_000);
  assert.ok(files.includes('sources/'));
  assert.ok(files.includes('sources/项目.js'));
  assert.ok(files.includes('releases/package/dependencies/'));
  assert.ok(!files.includes('build/'));
});

test('copies files from the system clipboard into a project folder without overwriting', async t => {
  const root = await temporary(t);
  const external = await temporary(t);
  const source = path.join(external, '示例 #1.txt');
  const target = path.join(root, 'docs');
  await fs.mkdir(target);
  await fs.writeFile(source, 'clipboard');
  await fs.writeFile(path.join(target, '示例 #1.txt'), 'original');
  const moves = [];
  await workspace.paste(root, { target: 'docs' }, moves, [source]);
  assert.equal(await fs.readFile(path.join(target, '示例 #1 copy.txt'), 'utf8'), 'clipboard');
  assert.equal(await fs.readFile(path.join(target, '示例 #1.txt'), 'utf8'), 'original');
  assert.equal(await fs.readFile(source, 'utf8'), 'clipboard');
  assert.deepEqual(moves, []);
  await workspace.paste(root, { target: '', mode: 'cut', paths: ['docs/示例 #1.txt'] }, moves);
  assert.deepEqual(moves, [{ path: 'docs/示例 #1.txt', newPath: '示例 #1.txt' }]);
  await assert.rejects(workspace.paste(root, { target: 'docs' }, [], [root]), /自己/);
});

test('initializes Git, diffs an untracked path, stages, unstages and commits', async t => {
  const root = await temporary(t);
  assert.deepEqual(await git.perform(root, { action: 'status' }), { repository: false });
  assert.equal((await git.perform(root, { action: 'init' })).hasHead, false);
  for (const [key, value] of [['user.name', 'A8 Test'], ['user.email', 'test@example.invalid']]) {
    execFileSync('git', ['config', '--local', key, value], { cwd: root });
  }
  const relative = '变更 [1].txt';
  await fs.writeFile(path.join(root, relative), 'hello\n');
  const diff = await git.perform(root, { action: 'diff', group: 'working', path: relative });
  assert.match(diff.diff, /\+hello/);
  const stage = () => git.perform(root, { action: 'stage', path: relative });
  assert.equal((await stage()).changes[0].staged, 'A');
  assert.equal((await git.perform(root, { action: 'unstage', path: relative })).changes[0].working, '?');
  await stage();
  const committed = await git.perform(root, { action: 'commit', message: 'Initial commit', stagedCount: 1 });
  assert.equal(committed.hasHead, true);
  assert.deepEqual(committed.changes, []);
});

test('validates PKCE state, exchanges a code once, and keeps the token out of renderer state', async t => {
  const root = await temporary(t);
  const token = 'sk-' + 'A'.repeat(40);
  const record = path.join(root, 'models.json');
  const encryption = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value).reverse(),
    decryptString: value => Buffer.from(value).reverse().toString()
  };
  const models = new Models(record, encryption);
  const requests = [];
  let loginURL;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url.pathname);
    if (url.pathname === '/api/a8/desktop/token') {
      const authorize = new URL(loginURL.searchParams.get('redirect'));
      const verifier = options.body.get('code_verifier');
      assert.equal(createHash('sha256').update(verifier).digest('base64url'), authorize.searchParams.get('code_challenge'));
      return Response.json({ token_type: 'Bearer', access_token: token, expires_in: 60 });
    }
    assert.equal(options.headers.authorization, 'Bearer ' + token);
    if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'test-model', supported_endpoint_types: ['openai-response'] }] });
    assert.equal(url.pathname, '/api/a8/desktop/account');
    return Response.json({ name: '测试', display_amount: 1, balance: 1 });
  });

  const events = [];
  const account = new Account(models, url => { loginURL = new URL(url); }, (type, payload) => events.push({ type, payload }));
  await account.begin();
  const authorize = new URL(loginURL.searchParams.get('redirect'));
  const callback = new URL(authorize.searchParams.get('redirect_uri'));
  callback.searchParams.set('state', 'wrong');
  callback.searchParams.set('code', 'C'.repeat(40));
  await account.callback(callback.href);
  assert.deepEqual(requests, []);
  callback.searchParams.set('state', authorize.searchParams.get('state'));
  await account.callback(callback.href);
  await account.callback(callback.href);
  assert.deepEqual(requests, ['/api/a8/desktop/token', '/v1/models', '/api/a8/desktop/account']);
  assert.equal(models.key(models.state.a8ProviderID), token);
  assert.ok(models.state.selections.codex);
  assert.ok(events.some(event => event.type === 'a8AccountProfile' && event.payload.name === '测试'));
  assert.ok(!JSON.stringify(events).includes(token));
  assert.ok(!JSON.stringify(models.snapshot()).includes('credentials'));
  assert.ok(!(await fs.readFile(record, 'utf8')).includes(token));
  await account.action('signOut', () => {});
  assert.deepEqual(models.snapshot().providers, []);
});

test('keeps model preferences and launch routes independent across windows', async t => {
  const record = path.join(await temporary(t), 'models.json');
  const models = new Models(record, {});
  await models.update({ action: 'saveProvider', name: 'Test', baseURL: 'https://provider.example/v1' });
  const provider = models.state.providers[0].id;
  for (const modelID of ['first', 'second']) {
    await models.update({ action: 'saveModel', providerID: provider, name: modelID, modelID });
  }
  const [firstModel, secondModel] = models.provider(provider).models;
  await models.mutate(state => { state.selections.codex = firstModel.id; });
  const first = models.windowPreferences();
  const second = models.windowPreferences();
  const firstRoute = models.findSelection(models.state, firstModel.id, 'codex').route;
  const secondRoute = models.findSelection(models.state, secondModel.id, 'codex').route;
  const storedDefaults = await fs.readFile(record, 'utf8');

  models.updateWindow(first, { action: 'enable', enabled: false });
  assert.equal(models.snapshot(first).enabled, false);
  assert.equal(models.snapshot(second).enabled, true);
  assert.deepEqual(models.route('codex', 'native', { preferences: first }), { args: [] });
  assert.throws(() => models.route('codex', firstRoute, { preferences: first }));
  assert.ok(models.route('codex', firstRoute, { preferences: second }).args.includes('--model=first'));
  models.updateWindow(first, { action: 'select', client: 'codex', id: secondModel.id });
  models.updateWindow(first, { action: 'enable', enabled: true });
  assert.ok(models.route('codex', secondRoute, { preferences: first }).args.includes('--model=second'));
  assert.equal(models.snapshot(second).selections.codex, firstModel.id);
  assert.equal(await fs.readFile(record, 'utf8'), storedDefaults);

  await models.update({ action: 'deleteModel', providerID: provider, id: secondModel.id });
  assert.equal(models.snapshot(first).selections.codex, undefined);
  assert.equal(models.snapshot(second).selections.codex, firstModel.id);
  assert.equal(models.snapshot().providers[0].models.length, 1);
});

test('refreshes only the managed A8 catalog and retains it after failed or incomplete requests', async t => {
  const root = await temporary(t);
  const models = new Models(path.join(root, 'models.json'), {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value),
    decryptString: value => value.toString()
  });
  await models.authorize({
    origin: new URL(process.env.A8_ACCOUNT_SIGN_IN_URL || 'https://www.aiba.chat/a8/sign-in').origin,
    expiresAt: Date.now() + 60_000
  }, process.env.A8_PROVIDER_BASE_URL || 'https://www.aiba.chat/v1', 'test-key');
  const managedID = models.state.a8ProviderID;
  await models.update({ action: 'saveProvider', name: 'A8 IDE', baseURL: 'https://custom.example/v1' });
  const customID = models.state.providers.find(provider => provider.id !== managedID).id;
  await models.update({ action: 'saveModel', providerID: customID, name: 'Custom model', modelID: 'removed' });
  const custom = structuredClone(models.provider(customID));
  await models.mutate(state => { state.selections.claude = custom.models[0].id; });
  const row = id => ({ id, supported_endpoint_types: ['openai-response'] });
  let response = () => Response.json({ data: [row('removed'), row('stable')] });
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.origin, new URL(models.provider(managedID).baseURL).origin);
    assert.match(url.pathname, /\/models$/);
    return response();
  });
  const events = [];
  const account = new Account(models, () => {}, (type, payload) => events.push({ type, payload }));

  await Promise.all([account.sync(), account.sync()]);
  await account.sync();
  assert.equal(fetch.mock.callCount(), 1);
  const [removed, stable] = models.provider(managedID).models;
  await models.mutate(state => { state.selections.codex = removed.id; });

  response = () => Response.json({ data: [row('stable'), row('added')] });
  account.catalogAttempt.time -= 30_000;
  await account.sync();
  assert.deepEqual(models.provider(managedID).models.map(model => model.modelID), ['stable', 'added']);
  assert.deepEqual(models.provider(managedID).models[0], stable);
  assert.ok(models.provider(managedID).models.some(model => model.id === models.state.selections.codex));
  await models.mutate(state => { delete state.selections.codex; });
  const updated = models.state;
  await account.sync(true);
  assert.equal(models.state, updated);
  assert.equal(models.state.selections.codex, undefined);

  response = () => Response.json({ data: [], has_more: true });
  await account.sync(true);
  response = () => Response.json({ data: [], success: false });
  await account.sync(true);
  response = () => new Response(null, { status: 503 });
  await account.sync(true);
  assert.equal(models.state, updated);

  response = () => Response.json({ data: [] });
  await account.sync(true);
  assert.deepEqual(models.provider(managedID).models, []);
  assert.equal(models.state.selections.codex, undefined);
  assert.deepEqual(models.provider(customID), custom);
  assert.equal(models.state.selections.claude, custom.models[0].id);
  assert.equal(events.filter(event => event.type === 'modelSettings').length, 3);
});

test('starts a Windows ConPTY PowerShell session and handles input and output', {
  skip: process.platform !== 'win32', timeout: 15_000
}, async t => {
  const root = await temporary(t);
  let output = '';
  let resolveExit;
  const exited = new Promise(resolve => { resolveExit = resolve; });
  const sessions = new Terminals((type, payload) => {
    if (type === 'terminalBytes') output += Buffer.from(payload.data, 'base64').toString('utf8');
    if (type === 'terminalExit') resolveExit(payload.code);
  });
  t.after(() => sessions.close());
  sessions.start({ id: 'pty' }, { cwd: root, ...terminalLaunch(), args: ['-NoLogo', '-NoProfile'] });
  sessions.resize('pty', 90, 25);
  sessions.write('Write-Output ("A8_PTY_" + "READY"); exit 0\r');
  assert.equal(await exited, 0);
  assert.match(output, /A8_PTY_READY/);
});

test('uses a Linux PTY and runs files with literal Unix paths', {
  skip: process.platform !== 'linux', timeout: 15_000
}, async t => {
  const root = await temporary(t);
  const name = "AUX:项目 ' \\ $(false).sh";
  const file = await workspace.entry(root, name);
  await fs.writeFile(file, 'exit 1\n', { mode: 0o755 });
  await workspace.save(file, "printf 'A8_FILE_%s\\n' READY\n");
  assert.equal((await fs.stat(file)).mode & 0o777, 0o755);
  await assert.rejects(workspace.entry(root, '../outside'));

  async function run(id, launch, input) {
    let output = '';
    let resolveExit;
    const exited = new Promise(resolve => { resolveExit = resolve; });
    const sessions = new Terminals((type, payload) => {
      if (type === 'terminalBytes') {
        output += Buffer.from(payload.data, 'base64').toString('utf8');
        if (input && output.includes('A8_PROMPT>')) {
          const command = input;
          input = undefined;
          sessions.resize(id, 92, 26);
          sessions.write(id, command);
        }
      }
      if (type === 'terminalExit') resolveExit(payload.code);
    });
    t.after(() => sessions.close());
    sessions.start({ id }, { cwd: root, ...launch });
    assert.equal(await exited, 0);
    return output;
  }

  const shell = terminalLaunch();
  assert.ok(path.isAbsolute(shell.file));
  assert.match(await run('shell', {
    file: '/bin/bash', args: ['--noprofile', '--norc'], env: { PS1: 'A8_PROMPT> ' }
  }, "printf 'A8_PTY_%s\\n' READY; exit 0\r"), /A8_PTY_READY/);
  assert.match(await run('file', terminalLaunch(file)), /A8_FILE_READY/);
});

test('rejects Linux credential storage without a system keyring', {
  skip: process.platform !== 'linux'
}, () => {
  const models = new Models('unused', { getSelectedStorageBackend: () => 'basic_text' });
  models.state.credentials.example = 'opaque';
  assert.equal(models.key('example'), '');
  assert.throws(() => models.setKey(models.state, 'example', 'example-key'), /系统密钥环/);
});
