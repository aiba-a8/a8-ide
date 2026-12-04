const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');
const { exists, folder, segment } = require('./workspace.cjs');

const run = promisify(execFile);
const lines = value => value.trimEnd().split(/\r?\n/).filter(Boolean);
const conflicts = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

async function git(cwd, args, literal = true) {
  try {
    const result = await run('git', [
      ...(literal ? ['--literal-pathspecs'] : []), '-c', 'color.ui=false', ...args
    ], {
      cwd, windowsHide: true, maxBuffer: 8_000_000, timeout: 120_000,
      env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' }
    });
    return { code: 0, ...result };
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(process.platform === 'win32'
      ? '找不到 Git，请安装 Git for Windows 后重新启动 A8 IDE'
      : '找不到 Git，请安装 Git 后重新启动 A8 IDE');
    if (typeof error.code !== 'number') throw new Error('Git 进程中断或输出超出限制');
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

function checked(result) {
  if (result.code) throw new Error(result.stderr.trim() || result.stdout.trim() || 'Git 操作失败');
  return result.stdout;
}

function transcript(result) {
  checked(result);
  return [result.stdout, result.stderr].map(text => text.trim()).filter(Boolean).join('\n').slice(0, 150_000);
}

async function clone(address, parent, name) {
  const destination = path.join(parent, segment(name));
  if (typeof address !== 'string' || !address.trim() || /[\x00-\x1f]/.test(address)) throw new Error('请输入有效的仓库地址');
  if (await exists(destination)) throw new Error('目标文件夹已存在');
  await git(parent, ['clone', '--', address, destination]).then(checked);
  return destination;
}

async function changes(repo) {
  const records = (await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).then(checked)).split('\0');
  const result = [];
  for (let index = 0; index < records.length && records[index]; index++) {
    const [staged, working] = records[index];
    const change = { staged, working, path: records[index].slice(3) };
    if (conflicts.has(staged + working)) change.conflict = 'true';
    if (/[RC]/.test(staged + working)) change.oldPath = records[++index];
    result.push(change);
  }
  return result;
}

async function status(repo) {
  const [current, head, branches, files, remoteList, upstreams] = await Promise.all([
    git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    git(repo, ['rev-parse', '--short', 'HEAD']),
    git(repo, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/']).then(checked),
    changes(repo),
    git(repo, ['remote', '-v']).then(checked),
    git(repo, ['for-each-ref', '--format=%(refname:lstrip=2)%00%(symref)', 'refs/remotes/']).then(checked)
  ]);
  const branch = current.stdout.trim();
  const hash = head.stdout.trim();
  const remotes = new Map();
  for (const line of lines(remoteList)) {
    const match = /^([^\t]+)\t(.*) \((fetch|push)\)$/.exec(line);
    if (!match) continue;
    const [, name, url, operation] = match;
    if (!remotes.has(name)) remotes.set(name, { name });
    remotes.get(name)[operation] ??= url;
  }
  let tracking = {};
  if (branch) {
    const info = await git(repo, ['for-each-ref',
      '--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:short)%00%(upstream:track)',
      'refs/heads/' + branch]).then(checked);
    const [remote, ref, label, distance] = info.trimEnd().split('\0');
    if (remote && ref.startsWith('refs/heads/')) tracking = { remote, branch: ref.slice(11), label, distance };
  }
  return { repository: true, directory: repo, branch: branch || 'HEAD · ' + hash,
    detached: !branch, hasHead: head.code === 0, head: hash, branches: lines(branches), changes: files,
    remotes: [...remotes.values()], tracking,
    remoteBranches: lines(upstreams).map(line => line.split('\0')).filter(([, ref]) => !ref).map(([name]) => name) };
}

async function commit(repo, body) {
  if (typeof body.message !== 'string' || !body.message.trim()) throw new Error('请输入提交信息');
  if (Number.isInteger(body.stageAllCount)) {
    const pending = await changes(repo);
    if (!pending.length || pending.length !== body.stageAllCount || pending.some(item => ![' ', '?'].includes(item.staged))) {
      throw new Error('工作区或暂存区已变更，请刷新后重新确认提交。');
    }
    await git(repo, ['add', '-A', '--', '.']).then(checked);
  } else if (Number.isInteger(body.stagedCount)) {
    const staged = (await changes(repo)).filter(item => !item.conflict && ![' ', '?'].includes(item.staged));
    if (!staged.length || staged.length !== body.stagedCount) throw new Error('暂存区已变更，请刷新后重新确认提交。');
  }
  await git(repo, ['commit', '-m', body.message]).then(checked);
}

async function perform(project, body) {
  const { action } = body;
  let location = await git(project, ['rev-parse', '--show-toplevel']);
  if (location.code && /not a git repository/i.test(location.stderr)) {
    if (action === 'status') return { repository: false };
    if (action === 'init') {
      await git(project, ['init']).then(checked);
      location = await git(project, ['rev-parse', '--show-toplevel']);
    }
  }
  const repo = await folder(checked(location).replace(/\r?\n$/, ''));
  if (action === 'status' || action === 'init') return status(repo);
  if (action === 'history') {
    return { history: await git(repo, ['log', '-100', '--all', '--date=short', '--format=%h%x00%ad%x00%an%x00%d%x00%s']).then(checked) };
  }
  if (action === 'commit') {
    await commit(repo, body);
    return status(repo);
  }
  const field = key => typeof body[key] === 'string' ? body[key].trim() : '';
  const name = key => {
    const value = field(key);
    if (!value || /^-|^@\{|[\x00-\x20]/.test(value)) throw new Error('名称无效');
    return value;
  };
  const branchRef = async () => {
    const value = 'refs/heads/' + name('branch');
    await git(repo, ['check-ref-format', value]).then(checked);
    return value;
  };
  const currentRef = async () => (await git(repo, ['symbolic-ref', '--quiet', 'HEAD']).then(checked)).trim();
  let output;
  if (['diff', 'stage', 'unstage'].includes(action)) {
    const group = action === 'stage' ? 'working' : action === 'unstage' ? 'staged' : body.group;
    if (!['working', 'staged'].includes(group)) throw new Error('Git 变更分组无效');
    const change = body.path ? (await changes(repo)).find(item => item.path === body.path) : null;
    if ((body.path || action === 'diff') && (!change || change[group] === ' ' ||
        (group === 'staged' && (change.conflict || change[group] === '?')))) throw new Error('Git 状态已变更，请刷新后重试');
    const paths = change ? [change.path, ...(/[RC]/.test(change[group]) ? [change.oldPath] : [])] : ['.'];
    if (action === 'diff') {
      const untracked = change.working === '?' && group === 'working';
      const flags = ['--no-ext-diff', '--no-textconv'];
      const result = await git(repo, ['diff', ...flags, ...(untracked
        ? ['--no-index', '--', '/dev/null', './' + change.path]
        : [...(group === 'staged' ? ['--cached'] : []), '--', ...paths])]);
      const diff = untracked && result.code === 1 ? result.stdout : checked(result);
      return { diff: diff.slice(0, 350_000), truncated: diff.length > 350_000 };
    }
    const args = action === 'stage' ? ['add', '-A', '--']
      : (await git(repo, ['rev-parse', '--verify', 'HEAD'])).code === 0 ? ['reset', '-q', 'HEAD', '--']
        : ['rm', '--cached', '-f', '-r', '-q', '--ignore-unmatch', '--'];
    await git(repo, [...args, ...paths]).then(checked);
  } else {
    let args;
    switch (action) {
      case 'switch': args = ['switch', '--', name('branch')]; break;
      case 'createBranch': await branchRef(); args = ['switch', '-c', name('branch')]; break;
      case 'remoteAdd': args = ['remote', 'add', '--', name('remote'), field('url')]; break;
      case 'remoteEdit': args = ['remote', 'set-url', ...(body.pushURL ? ['--push'] : []), '--', name('remote'), field('url')]; break;
      case 'remoteRename': args = ['remote', 'rename', '--', name('remote'), name('newName')]; break;
      case 'remoteRemove': args = ['remote', 'remove', '--', name('remote')]; break;
      case 'fetch': args = ['fetch', ...(body.prune ? ['--prune'] : []), '--', name('remote')]; break;
      case 'pull': {
        await currentRef();
        const strategy = { merge: ['--no-rebase', '--ff', '--no-edit'], rebase: ['--rebase'] }[body.strategy] ?? ['--ff-only'];
        args = ['pull', '--no-autostash', ...strategy, '--', name('remote'), await branchRef()];
        break;
      }
      case 'push': {
        args = ['push', '--no-follow-tags', ...(body.setUpstream ? ['--set-upstream'] : []),
          '--', name('remote'), (await currentRef()) + ':' + await branchRef()];
        if (body.initialCommit) {
          if ((await git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])).code === 0) throw new Error('当前分支已有本地提交');
          if (!Number.isInteger(body.initialCommit.stagedCount) && !Number.isInteger(body.initialCommit.stageAllCount)) {
            throw new Error('请确认首次提交要包含的变更');
          }
          await commit(repo, body.initialCommit);
          try {
            output = '已创建首次本地提交\n' + await git(repo, args).then(transcript);
          } catch (error) {
            throw new Error('首次提交已保留在本地。推送失败，修复后可直接重试。\n\n' + error.message);
          }
        }
        break;
      }
      case 'setUpstream': args = ['branch', '--set-upstream-to=refs/remotes/' + name('upstream')]; break;
      case 'unsetUpstream': args = ['branch', '--unset-upstream']; break;
      case 'gitCommand':
        if (!Array.isArray(body.arguments) || !body.arguments[0] || body.arguments.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
          throw new Error('请输入 Git 子命令及参数');
        }
        args = body.arguments;
        break;
      default: throw new Error('未知的 Git 操作');
    }
    if (output === undefined) output = await git(repo, args, action !== 'gitCommand').then(transcript);
  }
  return { ...await status(repo), ...(output ? { output } : {}) };
}

module.exports = { clone, perform };
