'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const releaseModule = require('../scripts/release.ts');
const { publishStagingDirectory } = require('../scripts/build/publishNative.ts');
const { assertRegularFile, assertStagingLayout } = require('../scripts/build/artifacts.ts');
const http = require('node:http');
const { once } = require('node:events');
const WebSocket = require('ws');
const { validateConfig } = require('../src/launcher.ts');
const { registerWebsocket, readWebsocketConfig } = require('../src/websocket.ts');

test('SEA 冒烟支持小消息上限，原交付配置和其他 WS 参数保持不变', async (t) => {
  for (const maxPayload of [1, 64, 1024]) {
    await t.test(`maxPayload=${maxPayload}`, async (t) => {
      const deploymentConfig = validateConfig({
        wsPath: '/custom-ws',
        websocket: { maxPayload, maxBufferedAmount: 256, heartbeatInterval: 1000, heartbeatTimeout: 500 },
      });
      const originalConfig = JSON.stringify(deploymentConfig);
      const smokeConfig = releaseModule.createSeaSmokeConfig(deploymentConfig);
      assert.equal(JSON.stringify(deploymentConfig), originalConfig);
      assert.equal(smokeConfig.wsPath, '/custom-ws');
      const websocketConfig = readWebsocketConfig(smokeConfig.websocket);
      assert.equal(websocketConfig.maxBufferedAmount, 256);
      assert.equal(websocketConfig.heartbeatInterval, 1000);
      assert.equal(websocketConfig.heartbeatTimeout, 500);
      const server = http.createServer();
      const wss = registerWebsocket(server, { config: smokeConfig, wsPath: smokeConfig.wsPath });
      const clients = [];
      t.after(async () => {
        for (const client of clients) client.terminate();
        for (const client of wss.clients) client.terminate();
        await new Promise((resolve) => wss.close(resolve));
        await new Promise((resolve) => server.close(resolve));
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `ws://127.0.0.1:${server.address().port}${smokeConfig.wsPath}`;
      const receiver = new WebSocket(`${baseUrl}?role=ReleaseSmokeReceiver&group=ReleaseSmokeGroup`);
      const sender = new WebSocket(`${baseUrl}?role=ReleaseSmokeSender&group=ReleaseSmokeGroup`);
      clients.push(receiver, sender);
      await Promise.all(clients.map((client) => once(client, 'open')));
      const payload = JSON.stringify({ role: 'ReleaseSmokeReceiver', group: 'ReleaseSmokeGroup', probe: 'pockethost-sea-smoke' });
      const outcome = new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ error: '消息未到达' }), 2000);
        receiver.once('message', (data) => { clearTimeout(timer); resolve({ payload: data.toString() }); });
        sender.once('close', (code) => { clearTimeout(timer); resolve({ closeCode: code }); });
      });
      sender.send(payload);
      assert.deepEqual(await outcome, { payload });
    });
  }
});

async function createReleaseTree(t) {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pockethost-release-test-'));
  const binDirectory = path.join(projectRoot, 'bin');
  const stagingDirectory = path.join(projectRoot, '.release-staging-test');

  await fs.mkdir(binDirectory);
  await fs.mkdir(stagingDirectory);
  t.after(() => fs.rm(projectRoot, { force: true, recursive: true }));

  return { projectRoot, binDirectory, stagingDirectory };
}

test('导入发布模块不会执行发布，并显式导出 runRelease', () => {
  assert.equal(typeof releaseModule.runRelease, 'function');
  assert.equal(typeof releaseModule.copyExistingLogs, 'function');
  assert.equal(typeof releaseModule.acquireReleasePortLock, 'function');
});

test('原生包必须包含非空手册，缺少说明时布局校验拒绝交付', async t => {
  const { stagingDirectory } = await createReleaseTree(t);
  await fs.mkdir(path.join(stagingDirectory, 'web'));
  await fs.writeFile(path.join(stagingDirectory, 'PocketHost.exe'), 'fixture');
  await fs.writeFile(path.join(stagingDirectory, 'build-info.json'), '{}');
  await fs.writeFile(path.join(stagingDirectory, 'config.json'), '{}');
  await fs.mkdir(path.join(stagingDirectory, 'ssl'));
  await fs.writeFile(path.join(stagingDirectory, 'ssl', '生成测试证书.exe'), 'fixture');
  await assert.rejects(assertStagingLayout(stagingDirectory, 'PocketHost.exe', false), /缺少产物：manual\.md/);
  const manual = path.join(stagingDirectory, 'manual.md');
  await fs.writeFile(manual, '');
  await assert.rejects(assertRegularFile(manual, 'manual.md', true), /manual\.md不能为空/);
  await fs.writeFile(manual, '# 使用说明\n', 'utf8');
  await assertRegularFile(manual, 'manual.md', true);
  await assertStagingLayout(stagingDirectory, 'PocketHost.exe', false);
  await fs.writeFile(path.join(stagingDirectory, 'ssl', 'key.pem'), '本地测试数据');
  await assert.rejects(assertStagingLayout(stagingDirectory, 'PocketHost.exe', false), /ssl 目录只能包含/);
});

test('原生包更新时将已有部署证书归档到本地历史', async t => {
  const { projectRoot, binDirectory, stagingDirectory } = await createReleaseTree(t);
  const tool = '生成测试证书.exe';
  for (const dir of [binDirectory, stagingDirectory]) {
    await fs.mkdir(path.join(dir, 'ssl'));
    await fs.writeFile(path.join(dir, 'ssl', tool), 'fixture');
  }
  await fs.writeFile(path.join(binDirectory, 'ssl', 'key.pem'), '本地测试数据');
  await publishStagingDirectory(projectRoot, stagingDirectory, binDirectory);
  assert.deepEqual(await fs.readdir(path.join(binDirectory, 'ssl')), [tool]);
  const deployments = path.join(projectRoot, '.local/history/deployments');
  const archived = await fs.readdir(deployments);
  assert.equal(archived.length, 1);
  assert.equal(await fs.readFile(path.join(deployments, archived[0], 'ssl/key.pem'), 'utf8'), '本地测试数据');
});

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port }, () => {
      server.removeListener('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('测试服务器未取得 TCP 地址'));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

test('发布端口锁在提交窗口阻止同地址端口被重新监听', async (t) => {
  const probe = net.createServer();
  const port = await listen(probe, 0);
  await closeServer(probe);

  const lock = await releaseModule.acquireReleasePortLock('127.0.0.1', port);
  t.after(() => lock.close());
  assert.equal(lock.skipped, false);
  assert.doesNotThrow(() => lock.assertHeld());

  const competingServer = net.createServer();
  await assert.rejects(listen(competingServer, port), { code: 'EADDRINUSE' });
  await closeServer(competingServer);

  await lock.close();
  const replacementServer = net.createServer();
  t.after(() => closeServer(replacementServer));
  assert.equal(await listen(replacementServer, port), port);
});

test('固定端口已占用时发布端口锁立即失败', async (t) => {
  const occupiedServer = net.createServer();
  const port = await listen(occupiedServer, 0);
  t.after(() => closeServer(occupiedServer));

  await assert.rejects(
    releaseModule.acquireReleasePortLock('127.0.0.1', port),
    /无法获取发布端口锁 .*端口已被占用，请先停止旧服务/,
  );
});

test('动态端口 0 跳过发布端口锁且 close 可重复调用', async () => {
  const lock = await releaseModule.acquireReleasePortLock('127.0.0.1', 0);

  assert.equal(lock.skipped, true);
  assert.doesNotThrow(() => lock.assertHeld());
  await lock.close();
  await lock.close();
});

test('发布候选目录保留旧 bin 的历史日志', async (t) => {
  const tree = await createReleaseTree(t);
  const sourceLog = path.join(tree.binDirectory, 'logs', '2026-08', 'app.log');
  await fs.mkdir(path.dirname(sourceLog), { recursive: true });
  await fs.writeFile(sourceLog, '历史日志\n', 'utf8');

  const copied = await releaseModule.copyExistingLogs(
    tree.projectRoot,
    tree.binDirectory,
    tree.stagingDirectory,
  );

  assert.equal(copied, true);
  assert.equal(
    await fs.readFile(path.join(tree.stagingDirectory, 'logs', '2026-08', 'app.log'), 'utf8'),
    '历史日志\n',
  );
});

test('旧 bin 没有 logs 时不预建空日志目录', async (t) => {
  const tree = await createReleaseTree(t);

  const copied = await releaseModule.copyExistingLogs(
    tree.projectRoot,
    tree.binDirectory,
    tree.stagingDirectory,
  );

  assert.equal(copied, false);
  await assert.rejects(fs.lstat(path.join(tree.stagingDirectory, 'logs')), { code: 'ENOENT' });
});

test('旧 bin/logs 是符号链接时拒绝复制', async (t) => {
  const tree = await createReleaseTree(t);
  const linkTarget = path.join(tree.projectRoot, 'external-logs');
  await fs.mkdir(linkTarget);
  await fs.symlink(
    linkTarget,
    path.join(tree.binDirectory, 'logs'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  await assert.rejects(
    releaseModule.copyExistingLogs(
      tree.projectRoot,
      tree.binDirectory,
      tree.stagingDirectory,
    ),
    /bin\/logs必须是普通目录且不能是符号链接/,
  );
});

test('日志迁移拒绝使用项目目录之外的 staging', async (t) => {
  const tree = await createReleaseTree(t);
  const outsideStaging = path.join(path.dirname(tree.projectRoot), '.release-staging-outside');

  await assert.rejects(
    releaseModule.copyExistingLogs(
      tree.projectRoot,
      tree.binDirectory,
      outsideStaging,
    ),
    /发布目标必须直接位于项目根目录/,
  );
});
