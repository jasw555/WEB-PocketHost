'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { assertBinary } = require('../scripts/build/releaseAll.ts');
const { checksumFor, download, removeBuildDirectory } = require('../scripts/build/buildTools.ts');
const { cleanupBuildIntermediates } = require('../scripts/build/artifacts.ts');
const { createInitramfs } = require('../scripts/build/linuxSmoke.ts');
const { publishBundle } = require('../scripts/build/publishBundle.ts');
// 历史平台目录名称独立于当前程序名称，用于验证旧包迁移与回滚。
const PLATFORMS = ['windows-x64', 'linux-x64'];

async function fixture(t, layout = 'legacy') {
  // Windows 的 TEMP 可能是短路径，目录切换使用规范化后的真实路径。
  const temporary = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temporary, 'pockethost-platform-test-'));
  t.after(async () => {
    const resolved = await fs.realpath(root);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('pockethost-platform-test-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const staging = await fs.mkdtemp(path.join(root, '.release-multi-'));
  const bundle = path.join(staging, 'package');
  await fs.mkdir(path.join(bundle, 'web'), { recursive: true });
  await fs.mkdir(path.join(bundle, 'ssl'));
  for (const [name, content] of Object.entries({
    'PocketHost.exe': 'new-windows-x64', PocketHost: 'new-linux-x64', 'config.json': '{"port":8080}',
    'manual.md': '# PocketHost 使用手册\n中文说明随包交付。\n',
    'build-info.json': '{"platforms":["windows-x64","linux-x64"]}', 'SHA256SUMS.txt': 'test-fixture',
    'ssl/生成测试证书.exe': 'certificate-tool',
  })) await fs.writeFile(path.join(bundle, name), content);
  if (layout !== 'none') {
    await fs.mkdir(path.join(root, 'bin'));
    await fs.writeFile(path.join(root, 'bin', 'app.exe'), 'old-windows-x64');
    await fs.writeFile(path.join(root, 'bin', 'app'), 'old-linux-x64');
    await fs.writeFile(path.join(root, 'bin', 'config.json'), 'old-config');
  }
  if (layout === 'legacy') {
    for (const platform of PLATFORMS) {
      await fs.mkdir(path.join(root, 'bin', platform));
      await fs.writeFile(path.join(root, 'bin', platform, 'app'), `old-${platform}`);
    }
  }
  const deployments = path.join(root, '.local', 'history', 'deployments');
  return { root, staging, bundle, deployments };
}

test('产物验证拒绝混用平台、错误 CPU 架构和越界 PE 头', () => {
  const elf = Buffer.alloc(64);
  elf.write('\x7fELF'); elf[4] = 2; elf[5] = 1; elf.writeUInt16LE(62, 18);
  assert.doesNotThrow(() => assertBinary(elf, 'linux-x64'));
  assert.throws(() => assertBinary(elf, 'windows-x64'), /PE/);
  elf.writeUInt16LE(183, 18);
  assert.throws(() => assertBinary(elf, 'linux-x64'), /ELF/);
  const pe = Buffer.alloc(128);
  pe.write('MZ'); pe.writeUInt32LE(64, 60); pe.write('PE\0\0', 64); pe.writeUInt16LE(0x8664, 68);
  assert.doesNotThrow(() => assertBinary(pe, 'windows-x64'));
  pe.writeUInt32LE(0xfffffff0, 60);
  assert.throws(() => assertBinary(pe, 'windows-x64'), /PE/);
});

test('官方摘要必须精确匹配文件名，损坏下载不会覆盖缓存', async t => {
  const digest = 'a'.repeat(64);
  assert.equal(checksumFor(`${digest}  node.tar.gz\n`, 'node.tar.gz'), digest);
  assert.throws(() => checksumFor(`${digest} node.tar.gz.old`, 'node.tar.gz'), /缺少/);
  const { root } = await fixture(t);
  const target = path.join(root, 'cached.bin');
  await fs.writeFile(target, 'existing');
  const server = http.createServer((_req, res) => res.end('corrupted'));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await assert.rejects(download(`http://127.0.0.1:${server.address().port}/runtime`, target, digest), /校验失败/);
  assert.equal(await fs.readFile(target, 'utf8'), 'existing');
  assert.ok(!(await fs.readdir(root)).some(file => file.endsWith('.download')));
});

test('下载校验失败保留分片，校验成功后只留下完整文件', async t => {
  const { root } = await fixture(t);
  const target = path.join(root, 'tool.bin');
  const parts = `${target}.parts`;
  const bytes = Buffer.from('已下载的工具');
  const digest = createHash('sha256').update(bytes).digest('hex');
  await fs.mkdir(parts);
  await fs.writeFile(path.join(parts, '0.part'), bytes);
  t.mock.method(globalThis, 'fetch', () => { throw new Error('应复用已有分片'); });
  const resume = checksum => download('http://127.0.0.1/tool', target, checksum, 'sha256', bytes.length);

  await assert.rejects(resume('0'.repeat(64)), /校验失败/);
  assert.deepEqual(await fs.readFile(path.join(parts, '0.part')), bytes);
  await resume(digest);
  assert.deepEqual(await fs.readFile(target), bytes);
  await assert.rejects(fs.lstat(parts), { code: 'ENOENT' });
});

test('旧名称程序迁移为 PocketHost，共用配置资源，迁移根日志并完整归档旧版', async t => {
  const { root, staging, deployments } = await fixture(t);
  for (const directory of ['', ...PLATFORMS]) {
    await fs.mkdir(path.join(root, 'bin', directory, 'logs'));
    await fs.writeFile(path.join(root, 'bin', directory, 'logs', 'old.log'), `history-${directory}`);
  }
  await publishBundle(root, staging);
  assert.deepEqual((await fs.readdir(path.join(root, 'bin'))).sort(),
    ['PocketHost.exe', 'PocketHost', 'config.json', 'manual.md', 'web', 'ssl', 'logs', 'build-info.json', 'SHA256SUMS.txt'].sort());
  assert.equal(await fs.readFile(path.join(root, 'bin', 'PocketHost.exe'), 'utf8'), 'new-windows-x64');
  assert.equal(await fs.readFile(path.join(root, 'bin', 'PocketHost'), 'utf8'), 'new-linux-x64');
  assert.equal(await fs.readFile(path.join(root, 'bin', 'manual.md'), 'utf8'), '# PocketHost 使用手册\n中文说明随包交付。\n');
  assert.equal(await fs.readFile(path.join(root, 'bin', 'logs', 'old.log'), 'utf8'), 'history-');
  const [name] = await fs.readdir(deployments);
  const archive = path.join(deployments, name);
  assert.equal(await fs.readFile(path.join(archive, 'app.exe'), 'utf8'), 'old-windows-x64');
  assert.equal(await fs.readFile(path.join(archive, 'app'), 'utf8'), 'old-linux-x64');
  assert.equal(await fs.readFile(path.join(archive, 'config.json'), 'utf8'), 'old-config');
  assert.equal(await fs.readFile(path.join(archive, 'linux-x64', 'app'), 'utf8'), 'old-linux-x64');
  for (const directory of ['', ...PLATFORMS]) {
    assert.equal(await fs.readFile(path.join(archive, directory, 'logs', 'old.log'), 'utf8'), `history-${directory}`);
  }
});

test('整包切换失败时恢复旧 bin 的程序和配置', async t => {
  const { root, staging, deployments } = await fixture(t);
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (from === path.join(staging, 'package') && to === path.join(root, 'bin')) throw new Error('模拟整包切换失败');
    return rename(from, to);
  };
  try { await assert.rejects(publishBundle(root, staging), /整包切换失败/); }
  finally { fs.rename = rename; }
  for (const platform of PLATFORMS) assert.equal(await fs.readFile(path.join(root, 'bin', platform, 'app'), 'utf8'), `old-${platform}`);
  assert.equal(await fs.readFile(path.join(root, 'bin', 'config.json'), 'utf8'), 'old-config');
  assert.deepEqual(await fs.readdir(deployments), []);
  await assert.rejects(fs.lstat(path.join(root, 'bin', '.pockethost-runtime-lock')), { code: 'ENOENT' });
});

test('归档目录暂时不可写时，新版可用且完整保留旧版', async t => {
  const { root, staging, deployments } = await fixture(t);
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (path.dirname(to) === deployments) throw new Error('归档目录被占用');
    return rename(from, to);
  });
  await publishBundle(root, staging);
  assert.equal(await fs.readFile(path.join(root, 'bin', 'PocketHost'), 'utf8'), 'new-linux-x64');
  const backups = (await fs.readdir(root)).filter(name => name.startsWith('.release-backup-'));
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(path.join(root, backups[0], 'app.exe'), 'utf8'), 'old-windows-x64');
});

for (const directory of ['', ...PLATFORMS]) {
  test(`bin/${directory} 的旧运行锁残留不阻止整包发布并随旧版归档`, async t => {
    const { root, staging, deployments } = await fixture(t);
    const lockDirectory = path.join(root, 'bin', directory, '.pockethost-runtime-lock');
    const owner = `${JSON.stringify({ type: 'runtime', pid: process.pid, token: 'legacy-owner' })}\n`;
    await fs.mkdir(lockDirectory);
    await fs.writeFile(path.join(lockDirectory, 'owner.json'), owner, 'utf8');

    await publishBundle(root, staging);

    assert.equal(await fs.readFile(path.join(root, 'bin', 'PocketHost.exe'), 'utf8'), 'new-windows-x64');
    assert.equal(await fs.readFile(path.join(root, 'bin', 'PocketHost'), 'utf8'), 'new-linux-x64');
    await assert.rejects(fs.lstat(path.join(root, 'bin', '.pockethost-runtime-lock')), { code: 'ENOENT' });
    const [archive] = await fs.readdir(deployments);
    assert.equal(await fs.readFile(path.join(deployments, archive, directory, '.pockethost-runtime-lock', 'owner.json'), 'utf8'), owner);
  });
}

for (const layout of ['none', 'flat']) {
  test(`${layout === 'none' ? '首次发布' : '已有同级布局更新'}生成同级双平台程序且不创建运行锁`, async t => {
    const { root, staging, deployments } = await fixture(t, layout);
    await publishBundle(root, staging);
    assert.equal(await fs.readFile(path.join(root, 'bin', 'PocketHost.exe'), 'utf8'), 'new-windows-x64');
    assert.equal(await fs.readFile(path.join(root, 'bin', 'PocketHost'), 'utf8'), 'new-linux-x64');
    assert.equal((await fs.readdir(deployments)).length, layout === 'none' ? 0 : 1);
    await assert.rejects(fs.lstat(path.join(root, 'bin', '.pockethost-runtime-lock')), { code: 'ENOENT' });
  });
}

test('缺少平台程序时拒绝发布，原配置保持不变', async t => {
  const { root, staging, bundle } = await fixture(t);
  await fs.unlink(path.join(bundle, 'PocketHost'));
  await assert.rejects(publishBundle(root, staging), /PocketHost不存在/);
  assert.equal(await fs.readFile(path.join(root, 'bin', 'config.json'), 'utf8'), 'old-config');
});

test('手册缺失或为空时拒绝发布，旧配置保持不变', async t => {
  const { root, staging, bundle } = await fixture(t);
  const manual = path.join(bundle, 'manual.md');
  await fs.unlink(manual);
  await assert.rejects(publishBundle(root, staging), /manual\.md不存在/);
  await fs.writeFile(manual, '');
  await assert.rejects(publishBundle(root, staging), /manual\.md不能为空/);
  assert.equal(await fs.readFile(path.join(root, 'bin', 'config.json'), 'utf8'), 'old-config');
});

for (const owner of [undefined, '损坏的旧 owner 记录']) {
  test(`${owner === undefined ? '缺少' : '损坏'}旧运行锁记录不阻止发布`, async t => {
    const { root, staging, deployments } = await fixture(t);
    const lockDirectory = path.join(root, 'bin', '.pockethost-runtime-lock');
    await fs.mkdir(lockDirectory);
    if (owner !== undefined) await fs.writeFile(path.join(lockDirectory, 'owner.json'), owner, 'utf8');

    await publishBundle(root, staging);

    assert.equal(await fs.readFile(path.join(root, 'bin', 'PocketHost.exe'), 'utf8'), 'new-windows-x64');
    await assert.rejects(fs.lstat(path.join(root, 'bin', '.pockethost-runtime-lock')), { code: 'ENOENT' });
    const [archive] = await fs.readdir(deployments);
    const archivedLock = path.join(deployments, archive, '.pockethost-runtime-lock');
    if (owner === undefined) assert.deepEqual(await fs.readdir(archivedLock), []);
    else assert.equal(await fs.readFile(path.join(archivedLock, 'owner.json'), 'utf8'), owner);
  });
}

test('Linux 内存镜像拒绝越界路径', () => {
  for (const name of ['/etc/passwd', '../escape', 'a/../../escape', 'bad\0name']) {
    assert.throws(() => createInitramfs([{ name, data: Buffer.alloc(0), mode: 0o100644 }]), /非法/);
  }
});

test('构建目录链接指向另一旧暂存目录时拒绝清理并保留双方', async t => {
  const { root, staging } = await fixture(t);
  const oldStaging = path.join(root, '.release-multi-previous');
  const linkedStaging = path.join(root, '.release-multi-current-link');
  await fs.mkdir(oldStaging);
  await fs.writeFile(path.join(oldStaging, 'evidence.log'), '旧失败现场');
  await fs.symlink(oldStaging, linkedStaging, process.platform === 'win32' ? 'junction' : 'dir');

  await assert.rejects(removeBuildDirectory(root, linkedStaging), /拒绝|符号链接/);

  assert.equal((await fs.lstat(linkedStaging)).isSymbolicLink(), true);
  assert.equal(await fs.readFile(path.join(oldStaging, 'evidence.log'), 'utf8'), '旧失败现场');
  assert.equal(await fs.readFile(path.join(staging, 'package', 'PocketHost.exe'), 'utf8'), 'new-windows-x64');
});

test('中间产物清理误传 bin 或旧版归档路径时拒绝且不删除任何目标', async t => {
  const { root, staging, deployments } = await fixture(t);
  const dist = path.join(root, 'dist');
  const blob = path.join(root, 'sea-prep.blob');
  await fs.mkdir(dist);
  await fs.writeFile(path.join(dist, 'index.js'), 'bundle');
  await fs.writeFile(blob, 'blob');
  await fs.mkdir(deployments, { recursive: true });
  await fs.writeFile(path.join(deployments, 'old-package'), '旧版归档');

  await assert.rejects(cleanupBuildIntermediates(root, path.join(root, 'bin'), blob), /名称必须是 dist/);
  await assert.rejects(cleanupBuildIntermediates(root, dist, path.join(root, 'bin')), /名称必须是 sea-prep\.blob/);
  await assert.rejects(cleanupBuildIntermediates(root, dist, deployments), /必须直接位于项目根目录/);

  assert.equal(await fs.readFile(path.join(root, 'bin', 'config.json'), 'utf8'), 'old-config');
  assert.equal(await fs.readFile(path.join(deployments, 'old-package'), 'utf8'), '旧版归档');
  assert.equal(await fs.readFile(path.join(dist, 'index.js'), 'utf8'), 'bundle');
  assert.equal(await fs.readFile(blob, 'utf8'), 'blob');
  assert.equal(await fs.readFile(path.join(staging, 'package', 'PocketHost.exe'), 'utf8'), 'new-windows-x64');
});

test('dist 删除失败仍清理 blob，并报告错误且保留正式包、归档、缓存与验证记录', async t => {
  const { root, staging } = await fixture(t);
  const dist = path.join(root, 'dist');
  const blob = path.join(root, 'sea-prep.blob');
  await fs.mkdir(dist);
  await fs.writeFile(path.join(dist, 'index.js'), 'bundle');
  await fs.writeFile(blob, 'blob');
  const protectedFiles = [
    ['.local/history/deployments/previous/package', '旧版归档'],
    ['.local/cache/runtime', '构建缓存'],
    ['.local/reports/smoke.log', '验证记录'],
  ];
  for (const [relative, content] of protectedFiles) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  const remove = fs.rm;
  fs.rm = async (target, options) => {
    if (target === dist) throw Object.assign(new Error('模拟 dist 删除失败'), { code: 'EACCES' });
    return remove(target, options);
  };
  try {
    await assert.rejects(cleanupBuildIntermediates(root, dist, blob), error => {
      assert.ok(error instanceof AggregateError);
      assert.ok(error.errors.some(failure => failure instanceof Error && /模拟 dist 删除失败/.test(failure.message)));
      return true;
    });
  } finally {
    fs.rm = remove;
  }

  await assert.rejects(fs.lstat(blob), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(dist, 'index.js'), 'utf8'), 'bundle');
  assert.equal(await fs.readFile(path.join(root, 'bin', 'config.json'), 'utf8'), 'old-config');
  assert.equal(await fs.readFile(path.join(staging, 'package', 'PocketHost.exe'), 'utf8'), 'new-windows-x64');
  for (const [relative, content] of protectedFiles) assert.equal(await fs.readFile(path.join(root, relative), 'utf8'), content);
});
