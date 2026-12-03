'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const artifacts = require('../scripts/build/artifacts.ts');
const buildTools = require('../scripts/build/buildTools.ts');
const { publishBundle } = require('../scripts/build/publishBundle.ts');
const targets = require('../scripts/build/targets.ts');

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pockethost-cleanup-test-'));
  t.after(async () => {
    const resolved = await fs.realpath(root);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('pockethost-cleanup-test-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const preserved = {
    '.local/history/deployments/previous/previous.exe': '历史归档',
    '.local/cache/validated-cache.bin': '可复用缓存',
    '.local/reports/previous.log': '已有验证记录',
    '.release-multi-history/failure.txt': '历史双平台失败现场',
    '.release-staging-history/failure.txt': '历史原生失败现场',
  };
  for (const [relative, content] of Object.entries({
    ...preserved, 'manual.md': '# 测试手册\n', 'config.json': '{}',
    'web/index.html': '静态页面', 'bin/previous.exe': '上一版程序',
    'ssl/生成测试证书.exe': 'certificate-tool', 'ssl/key.pem': '本地测试数据',
    'bin/logs/previous.log': '上一版日志', 'dist/index.js': '旧中间代码',
    'sea-prep.blob': '原生构建中间 blob',
  })) {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  const pe = Buffer.alloc(128);
  pe.write('MZ'); pe.writeUInt32LE(64, 60); pe.write('PE\0\0', 64); pe.writeUInt16LE(0x8664, 68);
  const elf = Buffer.alloc(64);
  elf.write('\x7fELF'); elf[4] = 2; elf[5] = 1; elf.writeUInt16LE(62, 18);
  const execPath = path.join(root, 'fixture-node.exe');
  await fs.writeFile(execPath, pe);
  const linuxNode = path.join(root, '.local/cache/fixture-node');
  await fs.writeFile(linuxNode, elf);
  const cleanupAttempts = [];
  const messages = { warn: [], error: [] };
  let staging;
  const dependencies = {
    './artifacts': {
      ...artifacts,
      async cleanupBuildIntermediates(...args) {
        cleanupAttempts.push('intermediates');
        if (options.cleanupFailure === 'intermediates') throw new Error('模拟中间产物清理失败');
        await artifacts.cleanupBuildIntermediates(...args);
      },
    },
    './buildTools': {
      ...buildTools,
      async linuxRuntime(cache, work) {
        assert.equal(cache, await fs.realpath(path.dirname(linuxNode)));
        const runtime = path.join(work, 'fixture-node');
        await fs.copyFile(linuxNode, runtime);
        return runtime;
      },
      async run(_command, args) {
        // 仅替换编译命令；目录复制、发布、归档和清理仍执行真实文件系统操作。
        if (args.includes('build')) {
          const output = path.resolve(root, args[args.indexOf('-o') + 1]);
          await fs.mkdir(output, { recursive: true });
          await fs.writeFile(path.join(output, 'index.js'), 'fixture-bundle');
        } else if (args[0] === '--experimental-sea-config') {
          const config = JSON.parse(await fs.readFile(args[1], 'utf8'));
          await fs.writeFile(config.output, 'fixture-blob');
        }
        return '';
      },
      async removeBuildDirectory(...args) {
        cleanupAttempts.push('staging');
        if (options.cleanupFailure === 'staging') throw new Error('模拟暂存目录清理失败');
        await buildTools.removeBuildDirectory(...args);
      },
    },
    './sea': { async runPostject() {} },
    './smoke': { createSeaSmokeConfig: config => config, async runSeaSmokeTest() {} },
    './linuxSmoke': {
      async runLinuxSmoke(_cache, directory) {
        staging = directory;
        await fs.writeFile(path.join(directory, 'linux-smoke.log'), '本次 Linux 验证记录');
        if (options.smokeFailure) throw new Error('模拟 Linux 冒烟失败');
      },
    },
    './publishBundle': { publishBundle },
    './targets': targets,
  };
  const source = path.resolve(__dirname, '../scripts/build/releaseAll.ts');
  const compiled = ts.transpileModule(await fs.readFile(source, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  // 私有模块实例只替换外部构建动作和清理故障点，不修改全局 process 或模块缓存。
  const load = new vm.Script(`(function(require, exports, __dirname, process, console) {\n${compiled}\n})`, { filename: source }).runInThisContext();
  const exports = {};
  load(id => Object.hasOwn(dependencies, id) ? dependencies[id] : require(id), exports,
    path.join(root, 'scripts/build'), { platform: 'win32', arch: 'x64', execPath, version: process.version }, {
      log() {}, warn: (...args) => messages.warn.push(args.join(' ')), error: (...args) => messages.error.push(args.join(' ')),
    });
  const deployments = path.join(root, '.local/history/deployments');
  return { root, deployments, preserved, cleanupAttempts, messages, run: exports.runReleaseAll, staging: () => staging };
}

async function assertPreserved(tree) {
  for (const [relative, content] of Object.entries(tree.preserved)) {
    assert.equal(await fs.readFile(path.join(tree.root, relative), 'utf8'), content, relative);
  }
  await assert.rejects(fs.lstat(path.join(tree.root, '.release-matrix-lock')), { code: 'ENOENT' });
}

async function assertPublished(tree) {
  const { root, deployments } = tree;
  assert.deepEqual(await fs.readdir(path.join(root, 'bin/ssl')), ['生成测试证书.exe']);
  for (const { executable } of targets.BUILD_TARGETS) assert.ok((await fs.stat(path.join(root, 'bin', executable))).size > 0);
  assert.equal(await fs.readFile(path.join(root, 'bin/logs/previous.log'), 'utf8'), '上一版日志');
  const archives = (await fs.readdir(deployments)).filter(name => name !== 'previous');
  assert.equal(archives.length, 1);
  const archive = path.join(deployments, archives[0]);
  assert.equal(await fs.readFile(path.join(archive, 'previous.exe'), 'utf8'), '上一版程序');
  assert.equal(await fs.readFile(path.join(archive, 'logs/previous.log'), 'utf8'), '上一版日志');
  const reports = path.join(root, '.local/reports');
  const records = (await fs.readdir(reports)).filter(name => name !== 'previous.log');
  assert.equal(records.length, 1);
  assert.equal(await fs.readFile(path.join(reports, records[0]), 'utf8'), '本次 Linux 验证记录');
  await assertPreserved(tree);
}

test('双平台发布成功后清理中间产物和本次暂存，保留正式包、归档、缓存、验证及历史现场', async t => {
  const tree = await fixture(t);
  await tree.run();
  for (const target of ['dist', 'sea-prep.blob', '.cache', 'build-reports', 'releases', tree.staging()]) {
    await assert.rejects(fs.lstat(path.resolve(tree.root, target)), { code: 'ENOENT' });
  }
  assert.deepEqual(tree.cleanupAttempts.sort(), ['intermediates', 'staging']);
  assert.deepEqual(tree.messages, { warn: [], error: [] });
  await assertPublished(tree);
});

test('双平台冒烟失败时保留本次现场与中间产物，旧 bin 不变并释放构建锁', async t => {
  const tree = await fixture(t, { smokeFailure: true });
  await assert.rejects(tree.run(), /模拟 Linux 冒烟失败/);
  assert.equal(await fs.readFile(path.join(tree.root, 'dist/index.js'), 'utf8'), 'fixture-bundle');
  assert.equal(await fs.readFile(path.join(tree.root, 'sea-prep.blob'), 'utf8'), '原生构建中间 blob');
  assert.equal(await fs.readFile(path.join(tree.staging(), 'sea.blob'), 'utf8'), 'fixture-blob');
  assert.equal(await fs.readFile(path.join(tree.staging(), 'linux-smoke.log'), 'utf8'), '本次 Linux 验证记录');
  assert.equal(await fs.readFile(path.join(tree.root, 'bin/previous.exe'), 'utf8'), '上一版程序');
  assert.deepEqual(await fs.readdir(tree.deployments), ['previous']);
  assert.deepEqual(tree.cleanupAttempts, []);
  assert.ok(tree.messages.error.some(message => message.includes(tree.staging()) && message.includes('失败现场已保留')));
  await assertPreserved(tree);
});

for (const cleanupFailure of ['intermediates', 'staging']) {
  test(`${cleanupFailure} 清理失败仅警告，另一项清理继续且正式发布和锁释放成功`, async t => {
    const tree = await fixture(t, { cleanupFailure });
    await tree.run();
    assert.deepEqual(tree.cleanupAttempts.sort(), ['intermediates', 'staging']);
    assert.equal(tree.messages.warn.length, 1);
    assert.match(tree.messages.warn[0], /模拟.*清理失败/);
    if (cleanupFailure === 'intermediates') {
      await fs.access(path.join(tree.root, 'dist/index.js'));
      await fs.access(path.join(tree.root, 'sea-prep.blob'));
      await assert.rejects(fs.lstat(tree.staging()), { code: 'ENOENT' });
    } else {
      await fs.access(path.join(tree.staging(), 'sea.blob'));
      for (const target of ['dist', 'sea-prep.blob']) await assert.rejects(fs.lstat(path.join(tree.root, target)), { code: 'ENOENT' });
    }
    await assertPublished(tree);
  });
}
