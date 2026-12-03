'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { X509Certificate, createPrivateKey, createPublicKey } = require('node:crypto');
const { generateCertificate } = require('../scripts/generate-cert.ts');

/** @param {import('node:test').TestContext} t @returns {string} */
function createFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pockethost-cert-test-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('pockethost-cert-test-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  return directory;
}

test('生成匹配的证书对，默认拒绝覆盖且成功后清理暂存目录', async (t) => {
  const directory = createFixture(t);
  await generateCertificate(false, directory);
  const sslDirectory = path.join(directory, 'ssl');
  const certificate = fs.readFileSync(path.join(sslDirectory, 'cert.pem'));
  const key = fs.readFileSync(path.join(sslDirectory, 'key.pem'));
  const publicKeyOptions = { type: 'spki', format: 'pem' };
  assert.equal(
    new X509Certificate(certificate).publicKey.export(publicKeyOptions),
    createPublicKey(createPrivateKey(key)).export(publicKeyOptions),
  );
  await assert.rejects(generateCertificate(false, directory), /目标已存在/);
  assert.deepEqual(fs.readFileSync(path.join(sslDirectory, 'cert.pem')), certificate);
  assert.deepEqual(fs.readFileSync(path.join(sslDirectory, 'key.pem')), key);
  assert.deepEqual(fs.readdirSync(sslDirectory).sort(), ['cert.pem', 'key.pem']);
});

for (const failedRestores of [[], ['cert.pem'], ['key.pem'], ['cert.pem', 'key.pem']]) {
  test(`证书安装失败时恢复旧文件，保留无法恢复的备份：${failedRestores.join(',') || '全部恢复'}`, async (t) => {
    const directory = createFixture(t);
    const sslDirectory = path.join(directory, 'ssl');
    fs.mkdirSync(sslDirectory);
    fs.writeFileSync(path.join(sslDirectory, 'cert.pem'), 'old-certificate-fixture');
    fs.writeFileSync(path.join(sslDirectory, 'key.pem'), 'old-key-fixture');
    const rename = fs.promises.rename;
    t.mock.method(fs.promises, 'rename', async (source, destination) => {
      const name = path.basename(source);
      const installingCertificate = name === 'cert.pem' && path.dirname(source) !== sslDirectory;
      const restoringBlockedFile = name.startsWith('previous-') && failedRestores.includes(path.basename(destination));
      if (installingCertificate || restoringBlockedFile) {
        const error = new Error(`模拟文件占用：${name}`);
        error.code = 'EACCES';
        throw error;
      }
      return rename(source, destination);
    });

    let failure;
    try { await generateCertificate(true, directory); } catch (error) { failure = error; }
    assert.ok(failure, '故障注入没有触发安装失败');
    const stagingDirectories = fs.readdirSync(sslDirectory).filter((name) => name.startsWith('.cert-staging-'));
    if (failedRestores.length === 0) {
      assert.match(failure.message, /模拟文件占用/);
      assert.deepEqual(stagingDirectories, []);
    } else {
      assert.ok(failure instanceof AggregateError);
      assert.equal(failure.errors.length, 1 + failedRestores.length);
      assert.equal(stagingDirectories.length, 1);
      assert.ok(failure.message.includes(path.join(sslDirectory, stagingDirectories[0])));
    }
    for (const [name, contents] of [['cert.pem', 'old-certificate-fixture'], ['key.pem', 'old-key-fixture']]) {
      const restoredPath = failedRestores.includes(name)
        ? path.join(sslDirectory, stagingDirectories[0], `previous-${name}`)
        : path.join(sslDirectory, name);
      assert.equal(fs.readFileSync(restoredPath, 'utf8'), contents, `旧文件丢失：${name}`);
    }
  });
}
