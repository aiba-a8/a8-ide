const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { atomicWrite } = require('./workspace.cjs');
const protocols = ['responses', 'chat', 'anthropic'];
const clients = {
  codex: ['responses'], claude: ['anthropic'], kimi: ['chat', 'anthropic'],
  opencode: ['chat'], qwen: ['responses', 'chat', 'anthropic'], kilo: ['chat']
};
const text = value => typeof value === 'string' ? value.trim() : '';

function httpURL(value, httpsOnly = false) {
  const url = URL.parse(text(value));
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search ||
      (httpsOnly && url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname))) {
    throw new Error('请输入有效的 API 地址');
  }
  return url;
}

function modelRecord(input, previous) {
  const name = text(input.name);
  const modelID = text(input.modelID);
  const context = Number.isInteger(input.context) ? input.context : 128_000;
  const output = Number.isInteger(input.output) ? input.output : Math.min(8_192, context);
  if (!name || !modelID || context < 1 || output < 1 || output > context || /[\x00-\x1f]/.test(modelID)) {
    throw new Error('请输入有效的模型名称、ID 和 Token 上限');
  }
  if (input.protocols !== undefined && (!Array.isArray(input.protocols) || !input.protocols.length ||
      input.protocols.some(wire => !protocols.includes(wire)))) throw new Error('请选择有效的 API 协议');
  return { id: previous?.id ?? randomUUID(), name, modelID, context, output, revision: randomUUID(),
    protocols: input.protocols ? [...new Set(input.protocols)] : previous?.modelID === modelID ? previous.protocols : undefined };
}

function modelProtocols(types) {
  if (!Array.isArray(types) || !types.length) return;
  const wires = protocols.filter(wire => wire === 'responses' ? types.includes('openai-response') || types.includes('openai')
    : types.includes(wire === 'chat' ? 'openai' : 'anthropic'));
  return wires.length ? wires : undefined;
}

function mergeCatalog(provider, rows, automatic, replaceProtocols = false) {
  let added = 0;
  for (const item of rows) {
    if (!text(item.modelID)) continue;
    const index = provider.models.findIndex(model => model.modelID === item.modelID);
    const wires = automatic ? modelProtocols(item.supportedEndpointTypes) : undefined;
    if (index === -1) {
      provider.models.push(modelRecord({ ...item, protocols: wires }));
      added++;
    } else if ((wires || replaceProtocols) && wires?.join() !== provider.models[index].protocols?.join()) {
      const model = { ...provider.models[index], protocols: wires, revision: randomUUID() };
      if (!wires) delete model.protocols;
      provider.models[index] = model;
    }
  }
  return added;
}

class Models {
  constructor(file, safeStorage) {
    this.file = file;
    this.safeStorage = safeStorage;
    this.state = { enabled: true, providers: [], selections: {}, credentials: {} };
    this.pending = Promise.resolve();
  }

  async load() {
    try {
      this.state = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('无法读取本机模型设置');
    }
  }

  mutate(operation, skipUnchanged = false) {
    const next = this.pending.then(async () => {
      const state = structuredClone(this.state);
      const result = operation(state);
      if (skipUnchanged && !result?.changed) return result;
      for (const [client, id] of Object.entries(state.selections)) {
        if (!this.findSelection(state, id, client)) delete state.selections[client];
      }
      await atomicWrite(this.file, JSON.stringify(state));
      this.state = state;
      return result;
    });
    this.pending = next.catch(() => {});
    return next;
  }

  windowPreferences() {
    return { enabled: this.state.enabled, selections: {} };
  }

  updateWindow(preferences, { action, client, id, enabled }) {
    if (action === 'enable') {
      preferences.enabled = enabled === true;
      return;
    }
    if (!Object.hasOwn(clients, client)) throw new Error('此 CLI 暂不支持 IDE 模型');
    if (id && !this.findSelection(this.state, id, client)) throw new Error('请选择兼容的模型');
    preferences.selections[client] = id || '';
  }

  snapshot(preferences = this.windowPreferences()) {
    const { account, credentials, ...state } = this.state;
    const selections = Object.fromEntries(Object.entries({ ...state.selections, ...preferences.selections })
      .filter(([client, id]) => this.findSelection(state, id, client)));
    return { ...state, enabled: preferences.enabled, selections, clients, a8Protocols: protocols,
      missingLocalKeys: state.providers.filter(provider => provider.hasKey && !this.key(provider.id)).map(provider => provider.id) };
  }

  key(id) {
    const { account, a8ProviderID, credentials } = this.state;
    if (!credentials[id] || (id === a8ProviderID && account?.expiresAt <= Date.now())) return '';
    if (process.platform === 'linux' && this.safeStorage.getSelectedStorageBackend?.() === 'basic_text') return '';
    try {
      return this.safeStorage.decryptString(Buffer.from(credentials[id], 'base64'));
    } catch {
      return '';
    }
  }

  setKey(state, id, key) {
    if (!key) {
      delete state.credentials[id];
      return;
    }
    if (key.length > 4096 || /[\r\n\x00]/.test(key)) throw new Error('API Key 格式无效');
    if (process.platform === 'linux' && this.safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
      throw new Error('请启用系统密钥环后再保存凭据');
    }
    if (!this.safeStorage.isEncryptionAvailable()) throw new Error('系统凭据加密不可用');
    state.credentials[id] = this.safeStorage.encryptString(key).toString('base64');
  }

  provider(id, state = this.state) {
    const provider = state.providers.find(item => item.id === id);
    if (!provider) throw new Error('供应商已被移除');
    return provider;
  }

  findSelection(state, id, client) {
    if (!Object.hasOwn(clients, client)) return;
    for (const provider of state.providers) {
      const model = provider.models.find(item => item.id === id);
      const wire = model && clients[client].find(value => (model.protocols ?? protocols).includes(value));
      if (wire) return { provider, model, wire, route: [id, provider.revision, model.revision, wire].join(':') };
    }
  }

  update(body) {
    return this.mutate(state => {
      const { action, id } = body;
      if (action === 'saveProvider') {
        if (id && id === state.a8ProviderID) throw new Error('A8 IDE 供应商由账号登录管理');
        const previous = id ? this.provider(id, state) : null;
        const url = httpURL(body.baseURL);
        const name = text(body.name);
        const key = text(body.apiKey);
        if (!name) throw new Error('请输入供应商名称');
        if (previous?.hasKey && !key && !body.clearKey && url.origin !== new URL(previous.baseURL).origin) {
          throw new Error('API 主机已变更，请重新填写 API Key 或移除旧密钥');
        }
        const providerID = previous?.id ?? randomUUID();
        if (key || body.clearKey) this.setKey(state, providerID, key);
        if (url.hostname === 'api.highwayapi.ai' && /^\/openai\/?$/.test(url.pathname)) url.pathname = '/openai/v1';
        const baseURL = url.href.replace(/\/+$/, '');
        const models = previous?.models ?? [];
        if (previous && previous.baseURL !== baseURL) models.forEach(model => { delete model.protocols; });
        const provider = { id: providerID, name, baseURL, bearer: body.bearer === true,
          hasKey: !!state.credentials[providerID], models, note: text(body.note), revision: randomUUID(),
          automaticProtocols: body.automaticProtocols ?? previous?.automaticProtocols ?? true };
        if (previous) state.providers[state.providers.indexOf(previous)] = provider;
        else state.providers.push(provider);
        return;
      }
      if (action === 'deleteProvider') {
        if (id === state.a8ProviderID) throw new Error('A8 IDE 供应商由账号登录管理');
        this.provider(id, state);
        state.providers = state.providers.filter(provider => provider.id !== id);
        delete state.credentials[id];
        return;
      }
      const provider = this.provider(body.providerID, state);
      if (action === 'saveModel') {
        const index = provider.models.findIndex(model => model.id === id);
        if (id && index < 0) throw new Error('模型已被移除');
        const model = modelRecord(body, provider.models[index]);
        if (provider.models.some(other => other.id !== model.id && other.modelID === model.modelID)) throw new Error('该供应商下已存在此模型 ID');
        if (index >= 0) provider.models[index] = model;
        else provider.models.push(model);
      } else if (action === 'deleteModel' || action === 'deleteModels') {
        const ids = new Set(action === 'deleteModel' ? [id] : body.ids);
        provider.models = provider.models.filter(model => !ids.has(model.id));
      } else if (action === 'importModels') {
        if (provider.revision !== body.revision) throw new Error('供应商已变更，请重新同步模型列表');
        return mergeCatalog(provider, body.models, provider.id === state.a8ProviderID || provider.automaticProtocols);
      } else throw new Error('未知的模型配置操作');
    });
  }

  authorize(account, baseURL, key) {
    return this.mutate(state => {
      const id = state.a8ProviderID ?? randomUUID();
      const previous = state.providers.find(provider => provider.id === id);
      this.setKey(state, id, key);
      const provider = { id, name: 'A8 IDE', baseURL, bearer: true, hasKey: true, revision: randomUUID(),
        models: previous?.baseURL === baseURL ? previous.models : [], automaticProtocols: true, note: '' };
      if (previous) state.providers[state.providers.indexOf(previous)] = provider;
      else state.providers.push(provider);
      state.account = account;
      state.a8ProviderID = id;
    });
  }

  signOut() {
    return this.mutate(state => {
      state.providers = state.providers.filter(provider => provider.id !== state.a8ProviderID);
      delete state.credentials[state.a8ProviderID];
      delete state.a8ProviderID;
      delete state.account;
    });
  }

  sync(provider, rows) {
    return this.mutate(state => {
      const current = this.provider(provider.id, state);
      if (current.revision !== provider.revision) throw new Error('供应商已变更，请重新同步模型列表');
      return mergeCatalog(current, rows, true);
    });
  }

  installA8Catalog(provider, rows) {
    return this.mutate(state => {
      if (state.a8ProviderID !== provider.id || !state.account || state.account.expiresAt <= Date.now()) return null;
      const current = this.provider(provider.id, state);
      if (current.revision !== provider.revision) return null;
      const visible = new Set(rows.map(item => item.modelID));
      const previous = current.models;
      current.models = current.models.filter(model => visible.has(model.modelID));
      const removed = previous.length - current.models.length;
      const added = mergeCatalog(current, rows, true, true);
      if (isDeepStrictEqual(previous, current.models)) return { added, removed, changed: false };
      const candidates = [...current.models].sort((a, b) =>
        Number(b.modelID === process.env.A8_DEFAULT_MODEL_ID) - Number(a.modelID === process.env.A8_DEFAULT_MODEL_ID) ||
        Number(!!b.protocols?.includes('responses')) - Number(!!a.protocols?.includes('responses')));
      for (const client of Object.keys(clients)) {
        if (this.findSelection(state, state.selections[client], client)) continue;
        const model = candidates.find(item => this.findSelection(state, item.id, client));
        if (model) state.selections[client] = model.id;
      }
      return { added, removed, changed: true };
    }, true);
  }

  route(client, requested, { conversation = false, preferences = this.windowPreferences() } = {}) {
    if ((!preferences.enabled || conversation) && requested === 'native') return { args: [] };
    const id = conversation ? String(requested).split(':')[0] :
      (preferences.selections[client] ?? this.state.selections[client]);
    const choice = this.findSelection(this.state, id, client);
    if ((!preferences.enabled && !conversation) || !choice || choice.route !== requested) throw new Error('模型配置已变更，请重新选择模型');
    const key = this.key(choice.provider.id);
    if (!key && choice.provider.hasKey) throw new Error('缺少 API Key，请重新登录或更新供应商凭据');
    return cliOptions(client, choice, key);
  }
}

function cliOptions(client, { provider, model, wire }, key) {
  const url = provider.baseURL;
  const modelID = model.modelID;
  const secret = 'A8_MODEL_API_KEY';
  const env = key ? { [secret]: key } : {};
  const unset = [secret];
  if (client === 'codex') {
    const config = {
      model_provider: 'a8ide', 'model_providers.a8ide.name': 'A8 IDE',
      'model_providers.a8ide.base_url': url, 'model_providers.a8ide.wire_api': 'responses',
      'model_providers.a8ide.requires_openai_auth': false, 'model_providers.a8ide.supports_websockets': false,
      'model_providers.a8ide.request_max_retries': 1, 'model_providers.a8ide.stream_max_retries': 1,
      model_context_window: model.context
    };
    if (key) config['model_providers.a8ide.env_key'] = secret;
    return { args: ['--model=' + modelID, ...Object.entries(config).flatMap(([field, value]) =>
      ['-c', field + '=' + JSON.stringify(value)])], env, unset };
  }
  if (!key && ['claude', 'kimi', 'qwen'].includes(client)) throw new Error('此 CLI 需要供应商 API Key');
  if (client === 'claude') {
    return { args: ['--model=' + modelID], env: { ANTHROPIC_BASE_URL: url.replace(/\/v1$/, ''),
      [provider.bearer ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY']: key, ANTHROPIC_MODEL: modelID },
      unset: [...unset, 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN',
        'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'] };
  }
  if (client === 'kimi') {
    return { args: [], env: { KIMI_MODEL_NAME: modelID, KIMI_MODEL_DISPLAY_NAME: model.name,
      KIMI_MODEL_API_KEY: key, KIMI_MODEL_BASE_URL: wire === 'anthropic' ? url.replace(/\/v1$/, '') : url,
      KIMI_MODEL_PROVIDER_TYPE: wire === 'anthropic' ? 'anthropic' : 'openai',
      KIMI_MODEL_MAX_CONTEXT_SIZE: String(model.context) }, unset };
  }
  if (client === 'qwen') {
    const authType = wire === 'anthropic' ? 'anthropic' : 'openai';
    const settings = { security: { auth: { selectedType: authType } }, model: { name: modelID },
      modelProviders: { [authType]: [{ id: modelID, name: model.name, baseUrl: wire === 'anthropic' ? url.replace(/\/v1$/, '') : url,
        envKey: secret, ...(authType === 'openai' ? { wireApi: wire === 'responses' ? 'responses' : 'chat-completions' } : {}) }] } };
    return { args: ['--model=' + modelID], env, unset, settings };
  }
  const id = 'a8ide/selected';
  const config = { model: id, small_model: id, enabled_providers: ['a8ide'], provider: { a8ide: {
    name: provider.name, npm: '@ai-sdk/openai-compatible', options: { baseURL: url, ...(key ? { apiKey: '{env:' + secret + '}' } : {}) },
    env: key ? [secret] : [], models: { selected: { id: modelID, name: model.name, tool_call: true,
      limit: { context: model.context, output: model.output } } }
  } } };
  env[client === 'kilo' ? 'KILO_CONFIG_CONTENT' : 'OPENCODE_CONFIG_CONTENT'] = JSON.stringify(config);
  return { args: ['--model=' + id], env, unset };
}

async function request(url, { key, headers, body, method } = {}) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}), ...headers },
    body, method });
  if (!response.ok) {
    await response.body?.cancel();
    const error = new Error('服务请求失败（HTTP ' + response.status + '）');
    error.status = response.status;
    throw error;
  }
  const reader = response.body?.getReader();
  const buffers = [];
  let total = 0;
  if (!reader) throw new Error('服务没有返回内容');
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 8_000_000) throw new Error('服务返回的数据过大');
      buffers.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return { status: response.status, data: JSON.parse(Buffer.concat(buffers).toString('utf8')) };
}

function endpoint(provider, suffix) {
  const url = new URL(provider.baseURL);
  if (url.pathname === '/') url.pathname = '/v1';
  if (suffix === 'messages' && !/\/v1\/?$/.test(url.pathname)) url.pathname = url.pathname.replace(/\/$/, '') + '/v1';
  url.pathname = url.pathname.replace(/\/$/, '') + '/' + suffix;
  return url;
}

async function catalog(provider, key, requireComplete = false) {
  if (provider.hasKey && !key) throw new Error('此供应商的 API Key 不可用');
  const { data } = await request(endpoint(provider, 'models'), { key,
    headers: key && !provider.bearer && provider.models.some(model => model.protocols?.includes('anthropic'))
      ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : {} });
  if (!Array.isArray(data?.data)) throw new Error('供应商没有返回有效的模型目录');
  const validRow = item => typeof item?.id === 'string' && item.id.trim();
  if (requireComplete && (data.success === false || data.has_more === true ||
      !data.data.every(item => validRow(item) && !/[\x00-\x1f]/.test(item.id.trim())))) {
    throw new Error('A8 IDE 未返回完整的模型目录');
  }
  const rows = requireComplete ? data.data : data.data.filter(validRow).slice(0, 3000);
  return rows.map(item => ({
    modelID: item.id.trim(), name: text(item.display_name) || item.id.trim(), context: item.max_input_tokens > 0 ? item.max_input_tokens : undefined,
    output: item.max_tokens > 0 ? Math.min(item.max_tokens, item.max_input_tokens || 128_000) : undefined,
    supportedEndpointTypes: item.supported_endpoint_types
  }));
}

async function testConnection(provider, key, model, wire) {
  if (provider.hasKey && !key) throw new Error('此供应商的 API Key 不可用');
  const start = Date.now();
  const headers = { 'content-type': 'application/json' };
  if (wire === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (key && !provider.bearer) headers['x-api-key'] = key;
  }
  let payload;
  if (model) {
    const message = { role: 'user', content: 'Reply with OK' };
    payload = wire === 'responses' ? { model: model.modelID, input: [message], max_output_tokens: 32 }
      : { model: model.modelID, messages: [message], max_tokens: 32 };
  }
  const suffix = !model ? 'models' : { chat: 'chat/completions', responses: 'responses', anthropic: 'messages' }[wire];
  const { status } = await request(endpoint(provider, suffix), { key: headers['x-api-key'] ? '' : key,
    headers, method: payload ? 'POST' : 'GET', body: payload ? JSON.stringify(payload) : undefined });
  return { status, milliseconds: Date.now() - start, wire };
}

module.exports = { Models, catalog, clients, httpURL, protocols, request, testConnection };
