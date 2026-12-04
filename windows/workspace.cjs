const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ignored = new Set(['.git', 'node_modules', '.venv', 'dist', 'build', '.DS_Store']);
const images = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', gif: 'gif', webp: 'webp', bmp: 'bmp', ico: 'x-icon', avif: 'avif' };
const relativeName = (root, file) => path.relative(root, file).split(path.sep).join('/');
const exists = file => fs.lstat(file).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

function segment(name) {
  if (process.platform === 'linux') {
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[/\x00]/.test(name)) {
      throw new Error('请输入有效的文件或文件夹名称');
    }
    return name;
  }
  if (typeof name !== 'string' || !name || /^[. ]+$|[. ]$|[<>:"/\\|?*\x00-\x1f]/.test(name) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(name)) {
    throw new Error('请输入有效的 Windows 文件或文件夹名称');
  }
  return name;
}

async function folder(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('请选择本地项目文件夹');
  const result = await fs.realpath(value);
  if (!(await fs.stat(result)).isDirectory()) throw new Error('项目文件夹已不存在');
  return result;
}

async function entry(root, relative, allowRoot = false) {
  if (relative === '' && allowRoot) return root;
  if (typeof relative !== 'string' || !relative) throw new Error('文件路径无效');
  let target = root;
  for (const part of relative.split('/')) {
    target = path.join(target, segment(part));
    const stat = await exists(target);
    if (stat && (stat.isSymbolicLink() || !inside(root, await fs.realpath(target)))) {
      throw new Error('无法操作指向工作区外部的链接');
    }
  }
  return target;
}

async function* entries(root, directory) {
  const items = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
    if (directory === root) throw error;
    return [];
  });
  for (const item of items) {
    if (ignored.has(item.name) || item.isSymbolicLink()) continue;
    const file = path.join(directory, item.name);
    if (item.isDirectory()) yield { file, directory: true };
    else if (item.isFile()) yield { file, directory: false };
  }
}

async function* walk(root, directory = root) {
  for await (const item of entries(root, directory)) {
    yield item;
    if (item.directory) yield* walk(root, item.file);
  }
}

async function list(root) {
  const items = [];
  const directories = [root];
  for (let next = 0; next < directories.length; next++) {
    for await (const item of entries(root, directories[next])) {
      items.push(relativeName(root, item.file) + (item.directory ? '/' : ''));
      if (items.length === 3000) return items.sort();
      if (item.directory) directories.push(item.file);
    }
  }
  return items.sort();
}

async function read(file) {
  const mime = images[path.extname(file).slice(1).toLowerCase()];
  const limit = mime ? 8_000_000 : 2_000_000;
  const stat = await fs.stat(file);
  if (!stat.isFile()) throw new Error('无法读取这个文件');
  if (stat.size >= limit) throw new Error(mime ? '图片超过 8 MB，无法预览' : '源文件超过 2 MB，无法打开');
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!result.bytesRead) break;
      bytesRead += result.bytesRead;
    }
    if (bytesRead !== stat.size) throw new Error('文件正在变更，请重新打开');
    const bytes = buffer.subarray(0, bytesRead);
    if (mime) return { type: 'image', dataURL: 'data:image/' + mime + ';base64,' + bytes.toString('base64') };
    if (bytes.includes(0)) throw new Error('二进制文件无法在编辑器中打开');
    return { type: 'file', content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } finally {
    await handle.close();
  }
}

async function save(file, content) {
  const old = await fs.readFile(file);
  const hasBOM = old.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  const hasCRLF = old.includes('\r\n') && !/(?<!\r)\n/.test(old.toString('utf8'));
  const contents = (hasBOM ? '\uFEFF' : '') + (hasCRLF ? content.replace(/\r?\n/g, '\r\n') : content);
  const mode = process.platform === 'linux' ? (await fs.stat(file)).mode & 0o777 : undefined;
  await atomicWrite(file, contents, mode);
}

async function atomicWrite(file, contents, mode = 0o600) {
  const temporary = path.join(path.dirname(file), '.a8-' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    if (mode !== 0o600) await fs.chmod(temporary, mode);
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function search(root, query) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle || needle.length >= 200) return [];
  const items = [];
  for await (const item of walk(root)) {
    if (item.directory || (await fs.stat(item.file).catch(() => null))?.size > 500_000) continue;
    const data = await read(item.file).catch(() => null);
    if (data?.type !== 'file') continue;
    const lines = data.content.split(/\r?\n/);
    const file = relativeName(root, item.file);
    for (let index = 0; index < lines.length; index++) {
      const column = lines[index].toLowerCase().indexOf(needle);
      if (column < 0) continue;
      items.push({ path: file, line: index + 1, column: column + 1, preview: lines[index].trim().slice(0, 180) });
      if (items.length === 200) return items;
    }
  }
  return items;
}

async function definition(root, { path: source, symbol, kind }) {
  const paths = (await list(root)).filter(file => !file.endsWith('/'));
  const raw = kind === 'module' && typeof symbol === 'string' ? symbol : '';
  const imported = raw.startsWith('./') || raw.startsWith('../')
    ? path.posix.normalize(path.posix.join(path.posix.dirname(source), raw)) : raw.replace(/^@\//, '');
  const candidates = imported ? paths.filter(file =>
    file === imported || file.startsWith(imported + '.') || file.startsWith(imported + '/')) : [];
  if (typeof symbol === 'string' && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(symbol)) {
    const escaped = symbol.replaceAll('$', '\\$');
    const pattern = new RegExp('^\\s*(?:(?:export|default|public|private|static|async|final)\\s+)*(?:(?:func|function|def|class|struct|interface|type|enum|trait|fn|var|let|const)\\s+|(?=' + escaped + '\\s*[=(]))' + escaped + '(?![\\w$])');
    for (const file of new Set([source, ...candidates, ...paths.slice(0, 350)])) {
      const data = await entry(root, file).then(read).catch(() => null);
      if (data?.type !== 'file') continue;
      const lines = data.content.split(/\r?\n/);
      const line = lines.findIndex(value => pattern.test(value));
      if (line >= 0) return { path: file, line: line + 1, column: lines[line].indexOf(symbol) + 1 };
    }
  }
  if (candidates.length) return { path: candidates[0], line: 1, column: 1 };
}

async function paste(root, body, moves, clipboardPaths) {
  const directory = await entry(root, body.target, true);
  if (!(await fs.stat(directory)).isDirectory()) throw new Error('粘贴目标必须是文件夹');
  const moving = !clipboardPaths && body.mode === 'cut';
  for (const source of clipboardPaths ?? body.paths ?? []) {
    const from = clipboardPaths ? source : await entry(root, source);
    if (inside(await fs.realpath(from), directory)) throw new Error('不能把文件夹粘贴到它自己里面');
    if (moving && path.relative(path.dirname(from), directory) === '') continue;
    const { base, name, ext } = path.parse(from);
    let to = path.join(directory, base);
    for (let i = 1; await exists(to); i++) {
      to = path.join(directory, name + (i === 1 ? ' copy' : ' copy ' + i) + ext);
    }
    if (moving) {
      await fs.rename(from, to);
      moves.push({ path: source, newPath: relativeName(root, to) });
    } else {
      await fs.cp(from, to, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
    }
  }
}

module.exports = { atomicWrite, definition, entry, exists, folder, inside, list, paste, read, relativeName, save, search, segment };
