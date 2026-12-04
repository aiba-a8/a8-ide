const { createHash, createPublicKey, verify } = require('node:crypto');
const { createReadStream } = require('node:fs');

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function releasePayload(release) {
  const { version, files } = release;
  if (typeof version !== 'string' || !versionPattern.test(version) || files?.length !== 1) {
    throw new Error('Invalid Windows update metadata');
  }
  const { url, sha512, size } = files[0];
  if (url !== `A8-IDE-Windows-${version}-x64-Setup.exe` ||
      typeof sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(sha512) ||
      !Number.isSafeInteger(size) || size <= 0) {
    throw new Error('Invalid Windows installer metadata');
  }
  return Buffer.from(`a8-windows-update-v1\n${version}\n${url}\n${sha512}\n${size}\n`);
}

function verifyRelease(release, publicKey) {
  if (typeof publicKey !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(publicKey) ||
      typeof release.a8Signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(release.a8Signature)) {
    throw new Error('Missing Windows update signature');
  }
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const key = createPublicKey({ key: Buffer.concat([spkiPrefix, Buffer.from(publicKey, 'base64')]), format: 'der', type: 'spki' });
  if (!verify(null, releasePayload(release), key, Buffer.from(release.a8Signature, 'base64'))) {
    throw new Error('Invalid Windows update signature');
  }
}

async function verifyInstaller(filename, release) {
  const expected = release.files[0];
  const hash = createHash('sha512');
  let size = 0;
  for await (const chunk of createReadStream(filename)) {
    hash.update(chunk);
    size += chunk.length;
  }
  if (size !== expected.size || hash.digest('base64') !== expected.sha512) {
    throw new Error('Windows installer does not match the signed update');
  }
}

module.exports = { releasePayload, verifyRelease, verifyInstaller };
