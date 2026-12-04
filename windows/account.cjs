const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { catalog, httpURL, request } = require('./models.cjs');

const scheme = 'chat.aiba.a8ide';
const redirectURI = scheme + '://auth/callback';
const gateway = () => httpURL(process.env.A8_ACCOUNT_SIGN_IN_URL || 'https://www.aiba.chat/a8/sign-in', true);
const providerURL = () => httpURL(process.env.A8_PROVIDER_BASE_URL || 'https://www.aiba.chat/v1', true).href.replace(/\/+$/, '');

class Account {
  constructor(models, open, broadcast) {
    this.models = models;
    this.open = open;
    this.broadcast = broadcast;
  }

  async begin() {
    let pending = this.pending;
    if (!pending || pending.expiresAt <= Date.now()) {
      const url = gateway();
      const verifier = randomBytes(32).toString('base64url');
      const state = randomBytes(32).toString('base64url');
      const authorize = new URL('/a8/authorize', url);
      authorize.search = new URLSearchParams({
        client_id: 'a8-ide', redirect_uri: redirectURI,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256', state
      });
      if (url.pathname === authorize.pathname) url.search = authorize.search;
      else url.searchParams.set('redirect', authorize.href);
      pending = this.pending = { url, verifier, state, origin: url.origin, expiresAt: Date.now() + 600_000 };
    }
    await this.open(pending.url.href);
  }

  async callback(value) {
    const pending = this.pending;
    if (!pending || pending.expiresAt <= Date.now()) return;
    const url = URL.parse(value);
    if (!url || url.protocol !== scheme + ':' || url.host !== 'auth' || url.pathname !== '/callback' ||
        url.username || url.password || url.hash || url.searchParams.getAll('state').length !== 1 ||
        url.searchParams.get('state') !== pending.state || url.searchParams.getAll('code').length !== 1) return;
    const code = url.searchParams.get('code');
    if (!/^[a-zA-Z0-9_-]{32,256}$/.test(code)) return;
    this.pending = null;
    const { data } = await request(new URL('/api/a8/desktop/token', pending.origin), {
      method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id: 'a8-ide',
        redirect_uri: redirectURI, code, code_verifier: pending.verifier })
    });
    if (data.token_type !== 'Bearer' || !/^sk-[a-zA-Z0-9]{32,128}$/.test(data.access_token) ||
        !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new Error('A8 登录授权无效或已过期，请重新登录');
    await this.models.authorize({ origin: pending.origin, expiresAt: Date.now() + data.expires_in * 1000 }, providerURL(), data.access_token);
    this.broadcast('a8Account', { signedIn: true });
    this.broadcast('modelSettings', { ...this.models.snapshot(), action: 'authorizeA8' });
    this.broadcast('notice', { message: 'A8 账号已登录' });
    await this.sync();
    await this.profile();
  }

  access() {
    const { account, a8ProviderID } = this.models.state;
    const key = account && this.models.key(a8ProviderID);
    if (!key) throw new Error('请重新登录 A8 账号');
    if (account.origin !== gateway().origin || this.models.provider(a8ProviderID).baseURL !== providerURL()) {
      throw new Error('A8 服务地址已变更，请重新登录');
    }
    return { account, key };
  }

  async sync(manual = false) {
    const { account, a8ProviderID } = this.models.state;
    if (!account || account.expiresAt <= Date.now()) {
      if (manual) this.broadcast('notice', { message: '请先登录 A8 账号' });
      return;
    }
    const provider = this.models.state.providers.find(item => item.id === a8ProviderID);
    if (!provider || this.syncing === provider.revision) return;
    const time = performance.now();
    if (!manual && this.catalogAttempt?.revision === provider.revision && time - this.catalogAttempt.time < 30_000) return;
    this.catalogAttempt = { revision: provider.revision, time };
    this.syncing = provider.revision;
    this.broadcast('a8CatalogSync', { pending: true });
    try {
      const { key } = this.access();
      const rows = await catalog(provider, key, true);
      const result = await this.models.installA8Catalog(provider, rows);
      if (result?.changed) this.broadcast('modelSettings', this.models.snapshot());
      if (result && manual) {
        this.broadcast('notice', { message: `A8 IDE 模型已同步，新增 ${result.added} 个，移除 ${result.removed} 个。` });
      }
    } catch (error) {
      if (manual && this.models.state.providers.some(item => item.id === a8ProviderID && item.revision === provider.revision)) {
        this.broadcast('notice', { message: error.message });
      }
    } finally {
      if (this.syncing === provider.revision) {
        this.syncing = null;
        this.broadcast('a8CatalogSync', { pending: false });
      }
    }
  }

  async profile(open = false) {
    const { a8ProviderID } = this.models.state;
    if (!a8ProviderID) return;
    const current = this.models.provider(a8ProviderID).revision;
    const isCurrent = () => this.models.state.providers.some(provider => provider.id === a8ProviderID && provider.revision === current);
    const sequence = this.profileSequence = (this.profileSequence ?? 0) + 1;
    this.broadcast('a8AccountProfile', { loading: true, open });
    try {
      const { account, key } = this.access();
      const { data } = await request(new URL('/api/a8/desktop/account', account.origin), { key });
      if (sequence !== this.profileSequence || !isCurrent()) return;
      if (typeof data.name !== 'string' || !Number.isFinite(data.display_amount) || !Number.isFinite(data.balance)) {
        throw new Error('暂时无法查询额度');
      }
      const unit = typeof data.currency_symbol === 'string' ? data.currency_symbol.trim() : '';
      const value = data.display_amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 });
      const points = ['积分', '積分'].includes(unit);
      const amount = !unit ? data.balance.toLocaleString() + ' Token' : points ? value + ' ' + unit : unit + value;
      this.broadcast('a8AccountProfile', { name: data.name, amount, toolbarLabel: points ? unit : '余额',
        toolbarAmount: points ? value : amount });
    } catch (error) {
      if (sequence === this.profileSequence && isCurrent()) {
        this.broadcast('a8AccountProfile', { error: [401, 403].includes(error.status) ? '账号授权已失效，请重新登录' : error.message });
      }
    }
  }

  async feedback(message, build) {
    const id = randomUUID();
    if (typeof message !== 'string' || !message.trim() || message.length > 2000) throw new Error('请输入有效的问题描述');
    const { account, key } = this.access();
    const { data } = await request(new URL('/api/a8/desktop/feedback', account.origin), {
      key, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, message, build })
    });
    if (data.id?.toLowerCase() !== id) throw new Error('提交失败，请稍后重试');
    return id;
  }

  async action(action, emit) {
    if (action === 'signOut') {
      this.pending = null;
      await this.models.signOut();
      this.broadcast('a8Account', { signedIn: false });
      this.broadcast('modelSettings', { ...this.models.snapshot(), action: 'signOutA8' });
    } else if (action === 'profile' || action === 'recharge') {
      const { account } = this.access();
      await this.open(new URL('/a8/account' + (action === 'recharge' ? '#a8-recharge' : ''), account.origin).href);
    } else if (action === 'balance') await this.profile(true);
    else if (action === 'feedback') emit('a8FeedbackOpen');
    else if (action === 'help') await this.open(httpURL(process.env.A8_HELP_URL || 'https://www.aiba.chat/docs', true).href);
    else if (action === 'contact') {
      const address = process.env.A8_CONTACT_URL || 'https://www.aiba.chat/docs#contact';
      const url = new URL(address);
      httpURL(url.origin, true);
      if (url.username || url.password) throw new Error('联系页面地址无效');
      await this.open(url.href);
    }
  }
}

module.exports = { Account, scheme };
