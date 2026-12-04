const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { Agent, portableContext } = require('../conversation-protocol.js');

const fixture = [
  { role: 'user', text: 'Previously agreed key SAND-620.' },
  { role: 'assistant', text: 'I recorded that key and chose Plan B.' },
  { role: 'reasoning', text: 'INVALID_OLD_ENCRYPTED_RECORD' },
];

function provider() {
  const captured = [];
  const server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (request.method === 'GET') {
      response.setHeader('content-type', 'application/json');
      return response.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6', type: 'model' }], has_more: false }));
    }
    const buffers = [];
    for await (const buffer of request) buffers.push(buffer);
    let body;
    try { body = JSON.parse(Buffer.concat(buffers)); } catch { response.writeHead(400); return response.end(); }
    captured.push({ path: request.url, body });
    if (pathname.endsWith('/count_tokens')) {
      response.setHeader('content-type', 'application/json');
      return response.end(JSON.stringify({ input_tokens: 100 }));
    }
    const text = 'Acknowledged.';
    const model = body.model;
    if (pathname.endsWith('/messages') && body.stream === false) {
      response.setHeader('content-type', 'application/json');
      return response.end(JSON.stringify({ id: 'msg_mock', type: 'message', role: 'assistant', model,
        content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 3 } }));
    }
    response.setHeader('Content-Type', 'text/event-stream');
    const event = (type, fields) => response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    const data = fields => response.write('data: ' + JSON.stringify(fields) + '\n\n');
    if (pathname.endsWith('/responses')) {
      const item = { type: 'message', id: 'msg_mock', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }] };
      const modelResponse = { id: 'resp_mock', object: 'response', created_at: 1796150000, model,
        status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 3, total_tokens: 103 } };
      event('response.created', { response: { ...modelResponse, status: 'in_progress', output: [] } });
      event('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
      event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text });
      event('response.output_item.done', { output_index: 0, item });
      event('response.completed', { response: modelResponse });
    } else if (pathname.endsWith('/messages')) {
      event('message_start', { message: { id: 'msg_mock', type: 'message', role: 'assistant', model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } });
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
      event('message_stop', {});
    } else if (pathname.endsWith('/chat/completions')) {
      const chunk = { id: 'chatcmpl_mock', object: 'chat.completion.chunk', model, created: 1796150000 };
      data({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] });
      data({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 } });
      response.write('data: [DONE]\n\n');
    } else {
      response.writeHead(404);
    }
    response.end();
  });
  return { server, captured };
}

function configuration(client, base, project, directory) {
  const token = 'local_test_token';
  const where = path.join(process.env.A8_TEST_CLI_ROOT || '/private/tmp/a8-conversation-cli-check/node_modules/.bin', client);
  const env = {
    PATH: process.env.PATH, HOME: directory, USERPROFILE: directory, TMPDIR: os.tmpdir(),
    XDG_CONFIG_HOME: path.join(directory, 'config'), XDG_DATA_HOME: path.join(directory, 'share'),
    XDG_STATE_HOME: path.join(directory, 'state'), XDG_CACHE_HOME: path.join(directory, 'cache'),
    NO_COLOR: '1', DISABLE_TELEMETRY: '1', DISABLE_NONESSENTIAL_MODEL_CALLS: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: '1',
  };
  if (client === 'codex') {
    const codexHome = path.join(directory, 'codex');
    fs.mkdirSync(codexHome);
    fs.writeFileSync(path.join(codexHome, 'config.toml'), `model_provider = "mock"
model = "gpt-6.2-sol"
[model_providers.mock]
name = "Local Mock"
base_url = "${base}/v1"
wire_api = "responses"
supports_websockets = false
[projects."${project}"]
trust_level = "trusted"
`);
    return { file: process.env.A8_TEST_CODEX || 'codex', args: ['app-server'], env: { ...env, CODEX_HOME: codexHome } };
  }
  if (client === 'claude') {
    return { file: path.join(path.dirname(where), 'claude-agent-acp'), args: [],
      env: { ...env, ANTHROPIC_BASE_URL: base, ANTHROPIC_MODEL: 'claude-sonnet-4-6', ANTHROPIC_API_KEY: token,
        ...(process.env.A8_TEST_CLAUDE ? { CLAUDE_CODE_EXECUTABLE: process.env.A8_TEST_CLAUDE } : {}) } };
  }
  if (client === 'kimi') {
    return { file: process.env.A8_TEST_KIMI || 'kimi', args: ['acp'],
      env: { ...env, KIMI_MODEL_NAME: 'kimi-k2.6', KIMI_MODEL_PROVIDER_TYPE: 'openai', KIMI_MODEL_API_KEY: token,
        KIMI_MODEL_BASE_URL: base + '/v1', KIMI_MODEL_DISPLAY_NAME: 'Local Mock', KIMI_MODEL_MAX_CONTEXT_SIZE: '128000' } };
  }
  if (client === 'qwen') {
    const file = path.join(directory, 'qwen-settings.json');
    const modelID = 'qwen3-coder-plus';
    fs.writeFileSync(file, JSON.stringify({
      security: { auth: { selectedType: 'openai' } }, model: { name: modelID },
      modelProviders: { openai: [{ id: modelID, name: 'Local Mock', baseUrl: base + '/v1', envKey: 'A8_TEST_KEY',
        wireApi: 'chat-completions' }] }, telemetry: { enabled: false },
    }));
    return { file: where, args: ['--acp', '--model=' + modelID], env: { ...env, QWEN_CODE_SYSTEM_SETTINGS_PATH: file, A8_TEST_KEY: token } };
  }
  if (client === 'opencode' || client === 'kilo') {
    const entry = { model: 'a8ide/selected', small_model: 'a8ide/selected', enabled_providers: ['a8ide'],
      provider: { a8ide: { name: 'Local Mock', npm: '@ai-sdk/openai-compatible', options: { baseURL: base + '/v1', apiKey: token },
        models: { selected: { id: 'a8-test', name: 'Local Mock', limit: { context: 128000, output: 2048 } } } } } };
    return { file: where, args: ['acp'], env: { ...env, [client === 'opencode' ? 'OPENCODE_CONFIG_CONTENT' : 'KILO_CONFIG_CONTENT']: JSON.stringify(entry) } };
  }
  return { file: where, args: ['--acp'], env };
}

async function verify(client, endpoint, base) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'a8-managed-wire-'));
  const project = fs.realpathSync(directory);
  spawnSync('git', ['init', '-q'], { cwd: project });
  const entry = configuration(client, base, project, directory);
  const child = spawn(entry.file, entry.args, { cwd: project, env: entry.env });
  let output = '';
  let error = '';
  let lifecycleError;
  const debuggerEvents = [];
  child.stdin.on('error', () => {});
  const agent = new Agent(client, data => child.stdin.write(data),
    { delta: text => { output += text; }, tool() {}, permission: async () => null });
  child.on('error', cause => { lifecycleError = cause; agent.close(); });
  child.on('close', code => { lifecycleError = new Error('CLI exit ' + code); agent.close(); });
  child.stderr.on('data', data => { error = (error + data.toString()).slice(-5000); });
  readline.createInterface({ input: child.stdout }).on('line', line => {
    try {
      const record = JSON.parse(line);
      if (record.error || record.method?.includes('authenticate')) debuggerEvents.push(record.error ?? record.method);
    } catch {}
    agent.rpc.accept(line + '\n');
  });
  endpoint.captured.length = 0;
  const timeout = setTimeout(() => { child.kill(); agent.close(); }, 35_000);
  try {
    await agent.open(project, 'native', portableContext(fixture, 'Project constraint LIME-862.'));
    await agent.prompt('Which key and plan did we choose?', []);
    const first = endpoint.captured.find(item => /\/(chat\/completions|messages|responses)(?:\?|$)/.test(item.path));
    assert.ok(first, 'No request reached the test provider');
    const request = JSON.stringify(first.body);
    for (const marker of ['SAND-620', 'LIME-862', 'Plan B', 'Which key']) assert.match(request, new RegExp(marker));
    assert.doesNotMatch(request, /INVALID_OLD_ENCRYPTED_RECORD/);
    assert.match(output, /Acknowledged\./);
    process.stdout.write('PASS ' + client + '\n');
  } catch (failure) {
    console.error('FAIL', client, lifecycleError?.message || failure.message, JSON.stringify(debuggerEvents),
      'requests:', endpoint.captured.map(item => item.path).join(', '), error);
    process.exitCode = 1;
  } finally {
    clearTimeout(timeout);
    child.stdin.end();
    child.kill();
    await new Promise(resolve => child.exitCode === null && child.signalCode === null ? child.once('exit', resolve) : resolve());
    fs.rmSync(directory, { force: true, recursive: true, maxRetries: 3 });
  }
}

async function main() {
  const endpoint = provider();
  await new Promise(resolve => endpoint.server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + endpoint.server.address().port;
    for (const client of process.argv.slice(2)) await verify(client, endpoint, base);
  } finally {
    endpoint.server.closeAllConnections();
    endpoint.server.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
