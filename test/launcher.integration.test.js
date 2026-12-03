'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { execFileSync, spawn } = require('node:child_process');
const WebSocket = require('ws');

const projectRoot = path.resolve(__dirname, '..');
const entryPath = path.join(projectRoot, 'src', 'index.ts');
const launcherPath = path.join(projectRoot, 'src', 'launcher.ts');

/** @param {string} directory @param {string} file @param {string} contents */
function writeFile(directory, file, contents) {
  const target = path.join(directory, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents, 'utf8');
}

/** @template T @param {Promise<T>} promise @param {number} timeout @param {string} message */
function withTimeout(promise, timeout, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeout);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** @param {number} duration */
function delay(duration) {
  return new Promise((resolve) => setTimeout(resolve, duration));
}

/**
 * @param {{ output: () => string }} running
 * @param {RegExp} pattern
 * @param {string} message
 * @param {number} [timeout]
 * @returns {Promise<string>}
 */
async function waitForOutput(running, pattern, message, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (!pattern.test(running.output())) {
    if (Date.now() >= deadline) throw new Error(`${message}\n${running.output()}`);
    await delay(10);
  }
  return running.output();
}

/** @param {string} directory @returns {string} */
function readFixtureLog(directory) {
  const logDirectory = path.join(directory, 'logs');
  const filenames = fs.readdirSync(logDirectory).filter((filename) => filename.endsWith('.log'));
  assert.equal(filenames.length, 1);
  return fs.readFileSync(path.join(logDirectory, filenames[0]), 'utf8');
}

/** @param {Record<string, unknown>} overrides @returns {string} */
function createFixture(overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pockethost-'));
  fs.mkdirSync(path.join(directory, 'web'), { recursive: true });

  writeFile(directory, 'web/index.html', '<!doctype html><title>fixture</title><h1>fixture-home</h1>');
  writeFile(directory, 'web/static.js', 'fixture-static');

  const config = {
    port: 0,
    host: '127.0.0.1',
    https: false,
    webDir: './web',
    wsPath: '/ws',
    websocket: {
      heartbeatInterval: 30000,
      heartbeatTimeout: 10000,
      maxPayload: 16777216,
      maxBufferedAmount: 8388608,
    },
    proxy: [],
    enableWeb: true,
    enableWebsocket: true,
    ...overrides,
  };
  writeFile(directory, 'config.json', JSON.stringify(config, null, 2));
  return directory;
}

/** @param {string} url @param {{ method?: string, body?: string | Buffer, headers?: Record<string, string | number> }} [options] */
function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: options.method || 'GET',
      headers: options.headers,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

/** @param {string} url */
function requestHttps(url) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = https.request({ hostname: target.hostname, port: target.port, path: target.pathname, rejectUnauthorized: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end();
  });
}

/** @returns {{ cert: string, key: string }} */
function createSelfSignedCertificate() {
  // OpenSSL is used in the test fixture only; production users provide their
  // own certificate files. The command is available in the CI images.
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pockethost-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(fixture, 'key.pem'), '-out', path.join(fixture, 'cert.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  return { cert: path.join(fixture, 'cert.pem'), key: path.join(fixture, 'key.pem') };
}

/** @param {string} directory @returns {Promise<{ child: import('node:child_process').ChildProcess, port: number, output: () => string }>} */
function startLauncher(directory) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entryPath], {
      cwd: projectRoot,
      env: { ...process.env, POCKETHOST_BASE_DIR: directory },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`启动超时\n${stdout}\n${stderr}`));
    }, 8000);
    const output = () => `${stdout}\n${stderr}`;
    const onData = (chunk) => {
      stdout += chunk.toString();
      const match = stdout.match(/Web 服务已启动：https?:\/\/\S+:(\d+)（监听 /u);
      if (!settled && match) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, port: Number(match[1]), output });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  });
}

/** @param {import('node:child_process').ChildProcess} child */
function stopLauncher(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_error) { /* best effort */ }
      resolve();
    }, 7000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGINT');
    } catch (_error) {
      try { child.kill(); } catch (_ignored) { /* best effort */ }
    }
  });
}

/** @param {string} directory @returns {Promise<{ exitCode: number | null, output: string }>} */
function runLauncherUntilExit(directory) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entryPath], {
      cwd: projectRoot,
      env: { ...process.env, POCKETHOST_BASE_DIR: directory },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', (exitCode) => resolve({ exitCode, output }));
  });
}

test('HTTPS 配置要求私钥与公开站点目录分开', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pockethost-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { readConfig } = require('../src/config.ts');
  const config = { https: true, keyPath: './web/site.key' };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  assert.throws(() => readConfig(root), /keyPath/);
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ ...config, keyPath: './ssl/site.key' }));
  assert.equal(readConfig(root).keyPath, './ssl/site.key');
});

test('--version 无需部署配置即可运行', () => {
  const output = execFileSync(process.execPath, ['--import', 'tsx', entryPath, '--version'], {
    cwd: projectRoot, encoding: 'utf8',
    env: { ...process.env, POCKETHOST_BASE_DIR: path.join(os.tmpdir(), 'pockethost-version-without-config') },
  });
  assert.equal(output.trim(), require('../src/version.ts').VERSION_LABEL);
});

test('TypeScript 开发入口在无目录覆盖时使用项目根目录', () => {
  const previousBaseDir = process.env.POCKETHOST_BASE_DIR;
  try {
    delete process.env.POCKETHOST_BASE_DIR;
    const { getBaseDir } = require(launcherPath);
    assert.equal(getBaseDir(), projectRoot);
  } finally {
    if (previousBaseDir === undefined) delete process.env.POCKETHOST_BASE_DIR;
    else process.env.POCKETHOST_BASE_DIR = previousBaseDir;
  }
});

test('同一部署目录可运行多个实例，启动和退出不创建运行锁目录', async (t) => {
  const directory = createFixture();
  const instances = [];
  t.after(async () => {
    await Promise.all(instances.map((instance) => stopLauncher(instance.child)));
    fs.rmSync(directory, { recursive: true, force: true });
  });

  instances.push(await startLauncher(directory));
  instances.push(await startLauncher(directory));
  assert.notEqual(instances[0].port, instances[1].port);
  for (const instance of instances) {
    const home = await request(`http://127.0.0.1:${instance.port}/`);
    assert.equal(home.status, 200);
    assert.match(home.body, /fixture-home/u);
  }
  const lockDirectory = path.join(directory, '.pockethost-runtime-lock');
  assert.equal(fs.existsSync(lockDirectory), false);
  await Promise.all(instances.map((instance) => stopLauncher(instance.child)));
  assert.equal(fs.existsSync(lockDirectory), false);
});

test('旧运行锁记录不影响启动和退出，监听端口占用仍会拒绝启动', async (t) => {
  const directory = createFixture();
  const ownerPath = path.join(directory, '.pockethost-runtime-lock', 'owner.json');
  const previousOwner = 'invalid-owner-record';
  writeFile(directory, '.pockethost-runtime-lock/owner.json', previousOwner);
  let running;
  t.after(async () => {
    if (running) await stopLauncher(running.child);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  running = await startLauncher(directory);
  const home = await request(`http://127.0.0.1:${running.port}/`);
  assert.equal(home.status, 200);
  assert.equal(fs.readFileSync(ownerPath, 'utf8'), previousOwner);

  const configPath = path.join(directory, 'config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, port: running.port }), 'utf8');
  const failed = await withTimeout(runLauncherUntilExit(directory), 8000, '端口占用时启动未退出');
  assert.equal(failed.exitCode, 1);
  assert.match(failed.output, /EADDRINUSE|address already in use/u);

  await stopLauncher(running.child);
  assert.equal(fs.readFileSync(ownerPath, 'utf8'), previousOwner);
});

test('静态首页、SPA 回退和 WebSocket 共用一个端口', async (t) => {
  const directory = createFixture();
  assert.equal(fs.existsSync(path.join(directory, 'websocket')), false);
  const running = await startLauncher(directory);
  t.after(async () => {
    await stopLauncher(running.child);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${running.port}`;
  const home = await request(`${baseUrl}/`);
  assert.equal(home.status, 200);
  assert.match(home.body, /fixture-home/u);

  const route = await request(`${baseUrl}/users/42`, { headers: { accept: 'text/html' } });
  assert.equal(route.status, 200);
  assert.match(route.body, /fixture-home/u);

  const sender = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws?role=Server&group=Main`);
  const receiver = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws?role=WebClient&group=Main`);
  await Promise.all([sender, receiver].map((socket) => new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  })));
  const payload = JSON.stringify({ role: 'WebClient', group: 'Main', API_Test: 'shared-port' });
  const socketMessage = await withTimeout(new Promise((resolve, reject) => {
    receiver.once('message', (message) => resolve(message.toString()));
    receiver.once('error', reject);
    sender.send(payload);
  }), 4000, 'WebSocket 路由超时');
  assert.equal(socketMessage, payload);
  sender.close();
  receiver.close();
});

test('启动器打印服务与 WS 日志，JSON 单行紧凑且二进制仅记录元数据', async (t) => {
  const directory = createFixture({ host: '0.0.0.0' });
  const running = await startLauncher(directory);
  let socket;
  t.after(async () => {
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
    await stopLauncher(running.child);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const startupOutput = await waitForOutput(
    running,
    /运行日志：/u,
    '启动状态日志未完整输出',
  );
  assert.ok(startupOutput.includes(require('../src/version.ts').VERSION_LABEL));
  assert.doesNotMatch(startupOutput, /\u001b/u);
  const startupLines = startupOutput.split(/\r?\n/u).filter((line) => line.includes('[就绪]'));
  assert.deepEqual(
    startupLines.map((line) => line.replace(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\] \[就绪\] │ /u, '')),
    [
      `Web 服务已启动：http://127.0.0.1:${running.port}（监听 0.0.0.0:${running.port}）`,
      `WebSocket 服务已启动：ws://127.0.0.1:${running.port}/ws`,
      `运行日志：${path.join(directory, 'logs')}`,
    ],
  );

  socket = new WebSocket(`ws://127.0.0.1:${running.port}/ws?role=user1&group=web1`);
  await withTimeout(new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  }), 4000, '日志测试 WebSocket 连接超时');

  const connectedOutput = await waitForOutput(
    running,
    /\[WebSocket 已连接\] clientId="[0-9a-f]{8}" ip="127\.0\.0\.1" role="user1" group="web1"/u,
    '未打印 WebSocket connected 事件',
  );
  const clientIdMatch = connectedOutput.match(/\[WebSocket 已连接\] clientId="([0-9a-f]{8})"[^\r\n]*role="user1" group="web1"/u);
  assert.ok(clientIdMatch);
  const clientId = clientIdMatch[1];

  const textPayload = '消息内容\n第二行';
  const textEcho = new Promise((resolve, reject) => {
    socket.once('message', (data, isBinary) => resolve({ data: data.toString(), isBinary }));
    socket.once('error', reject);
  });
  socket.send(textPayload);
  assert.deepEqual(
    await withTimeout(textEcho, 4000, 'WebSocket 文本回显超时'),
    { data: textPayload, isBinary: false },
  );

  const prettyJsonPayload = JSON.stringify({
    role: 'user1',
    group: 'web2',
    API_WEB_SwitchPage: '页面1',
  }, null, 4).replace(/\n/gu, '\r\n');
  const compactJsonPayload = JSON.stringify(JSON.parse(prettyJsonPayload));
  // 该路由没有在线目标，无需等待回显；后续二进制回显可证明消息已按顺序处理。
  socket.send(prettyJsonPayload);

  const binarySecret = 'binary-secret-must-not-appear-in-logs';
  const binaryPayload = Buffer.from(binarySecret, 'utf8');
  const binaryEcho = new Promise((resolve, reject) => {
    socket.once('message', (data, isBinary) => resolve({ data: Buffer.from(data), isBinary }));
    socket.once('error', reject);
  });
  socket.send(binaryPayload);
  const echoedBinary = await withTimeout(binaryEcho, 4000, 'WebSocket 二进制回显超时');
  assert.equal(echoedBinary.isBinary, true);
  assert.deepEqual(echoedBinary.data, binaryPayload);

  const closed = new Promise((resolve) => socket.once('close', resolve));
  socket.close();
  await withTimeout(closed, 4000, 'WebSocket 主动关闭超时');
  const completeOutput = await waitForOutput(
    running,
    new RegExp(`WebSocket 已断开\\] clientId="${clientId}"`, 'u'),
    '未打印 WebSocket disconnected 事件',
  );
  const outputLines = completeOutput.split(/\r?\n/u);
  assert.ok(outputLines.some((line) => (
    new RegExp(`^\\[\\d{2}:\\d{2}:\\d{2}\\.\\d{3}\\] \\[通知\\] │ \\[WebSocket 已连接\\] clientId="${clientId}"`, 'u')
  ).test(line)));
  assert.ok(outputLines.some((line) => (
    new RegExp(`^\\[\\d{2}:\\d{2}:\\d{2}\\.\\d{3}\\] \\[消息\\] │ ${clientId} \\(user1, web1\\) → 消息内容\\\\n第二行$`, 'u')
  ).test(line)));
  assert.ok(outputLines.some((line) => line.endsWith(
    `[消息] │ ${clientId} (user1, web1) → ${compactJsonPayload}`,
  )));
  assert.ok(outputLines.some((line) => line.endsWith(
    `[消息] │ ${clientId} (user1, web1) → [BINARY bytes=${binaryPayload.byteLength}]`,
  )));
  assert.ok(outputLines.some((line) => line.includes(
    `[通知] │ [WebSocket 已断开] clientId="${clientId}" role="user1" group="web1" code="1005" reason="not_provided"`,
  )));
  assert.doesNotMatch(completeOutput, new RegExp(binarySecret, 'u'));

  let fileContent = '';
  const deadline = Date.now() + 4000;
  while (!fileContent.includes(`event=disconnected clientId="${clientId}"`)) {
    if (Date.now() >= deadline) throw new Error(`WebSocket 日志未及时落盘\n${fileContent}`);
    try { fileContent = readFixtureLog(directory); } catch (_error) { /* 文件仍在创建 */ }
    if (!fileContent.includes(`event=disconnected clientId="${clientId}"`)) await delay(10);
  }
  assert.match(fileContent, new RegExp(`\\[LOG\\] ${clientId} \\(user1, web1\\):消息内容\\\\n第二行`, 'u'));
  for (const event of ['connected', 'disconnected']) {
    assert.ok(fileContent.includes(`[INFO] [WebSocket] event=${event} clientId="${clientId}"`));
  }
  assert.ok(fileContent.split(/\r?\n/u).some((line) => line.endsWith(
    `[LOG] ${clientId} (user1, web1):${compactJsonPayload}`,
  )));
  assert.doesNotMatch(fileContent, new RegExp(`${clientId}[^\\r\\n]*\\\\r\\\\n`, 'u'));
  assert.doesNotMatch(fileContent, new RegExp(`${clientId}[^\\r\\n]*\\\\\"role\\\\\"`, 'u'));
  assert.match(fileContent, new RegExp(`\\[LOG\\] ${clientId} \\(user1, web1\\):\\[BINARY bytes=${binaryPayload.byteLength}\\]`, 'u'));
  assert.doesNotMatch(fileContent, new RegExp(binarySecret, 'u'));
});

test('含空格和非 ASCII 字符的动态 wsPath 会规范化，默认 /ws 不再接受连接', async (t) => {
  const customPath = '/custom socket/中文';
  const directory = createFixture({ wsPath: customPath });
  const running = await startLauncher(directory);
  t.after(async () => {
    await stopLauncher(running.child);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const accepted = new WebSocket(`ws://127.0.0.1:${running.port}${customPath}`);
  await withTimeout(new Promise((resolve, reject) => {
    accepted.once('open', resolve);
    accepted.once('error', reject);
  }), 4000, '自定义 wsPath 连接超时');

  const rejected = new WebSocket(`ws://127.0.0.1:${running.port}/ws`);
  const rejection = withTimeout(new Promise((resolve, reject) => {
    rejected.once('open', () => reject(new Error('默认 /ws 不应连接成功')));
    rejected.once('error', () => resolve());
  }), 4000, '默认 /ws 未结束握手');
  await rejection;
  accepted.close();
  if (rejected.readyState !== WebSocket.CLOSED) rejected.terminate();
});

test('静态服务拒绝通过子级符号链接读取 webDir 外的日志文件', async (t) => {
  const directory = createFixture();
  const logDirectory = path.join(directory, 'logs');
  const linkPath = path.join(directory, 'web', 'logs-link');
  fs.mkdirSync(logDirectory);
  fs.writeFileSync(path.join(logDirectory, 'private.log'), 'private-log-content', 'utf8');
  try {
    fs.symlinkSync(logDirectory, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EPERM') {
      t.skip('当前环境不允许创建目录符号链接');
      return;
    }
    throw error;
  }

  const running = await startLauncher(directory);
  t.after(async () => {
    await stopLauncher(running.child);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  for (const requestPath of [
    '/logs-link/private.log',
    '//logs-link/private.log',
    '///logs-link/private.log',
    '/%2Flogs-link/private.log',
    '/%5Clogs-link/private.log',
  ]) {
    const blocked = await request(`http://127.0.0.1:${running.port}${requestPath}`);
    assert.equal(blocked.status, 404, `未拦截 ${requestPath}`);
    assert.doesNotMatch(blocked.body, /private-log-content/u);
  }
  for (const requestPath of ['/static.js', '//static.js', '///static.js']) {
    const normalAsset = await request(`http://127.0.0.1:${running.port}${requestPath}`);
    assert.equal(normalAsset.status, 200);
    assert.equal(normalAsset.body, 'fixture-static');
  }
});

test('代理保留原始路径和 POST JSON 正文', async (t) => {
  const target = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        path: request.url,
        host: request.headers.host,
        method: request.method,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  assert.ok(address && typeof address === 'object');

  const directory = createFixture({
    proxy: [{ context: '/api/proxy', target: `http://127.0.0.1:${address.port}`, changeOrigin: true }],
  });
  const running = await startLauncher(directory);
  t.after(async () => {
    await stopLauncher(running.child);
    await new Promise((resolve) => target.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const proxied = await request(`http://127.0.0.1:${running.port}/api/proxy/item?a=1`);
  assert.equal(proxied.status, 200);
  const payload = JSON.parse(proxied.body);
  assert.equal(payload.path, '/api/proxy/item?a=1');
  assert.equal(payload.host, `127.0.0.1:${address.port}`);

  const requestBody = JSON.stringify({ forwarded: true });
  const posted = await request(`http://127.0.0.1:${running.port}/api/proxy/items`, {
    method: 'POST',
    body: requestBody,
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(requestBody),
    },
  });
  assert.equal(posted.status, 200);
  const postedPayload = JSON.parse(posted.body);
  assert.equal(postedPayload.method, 'POST');
  assert.equal(postedPayload.body, requestBody);
});

test('代理 context 数组按当前请求的最长匹配项选择目标', async (t) => {
  const broadTarget = http.createServer((_request, response) => response.end('broad'));
  const specificTarget = http.createServer((_request, response) => response.end('specific'));
  await Promise.all([
    new Promise((resolve) => broadTarget.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => specificTarget.listen(0, '127.0.0.1', resolve)),
  ]);
  const broadAddress = broadTarget.address();
  const specificAddress = specificTarget.address();
  assert.ok(broadAddress && typeof broadAddress === 'object');
  assert.ok(specificAddress && typeof specificAddress === 'object');

  const directory = createFixture({
    proxy: [
      {
        context: ['/api', '/a-very-long-unrelated-prefix'],
        target: `http://127.0.0.1:${broadAddress.port}`,
      },
      {
        context: '/api/v2',
        target: `http://127.0.0.1:${specificAddress.port}`,
      },
    ],
  });
  const running = await startLauncher(directory);
  t.after(async () => {
    await stopLauncher(running.child);
    await Promise.all([
      new Promise((resolve) => broadTarget.close(resolve)),
      new Promise((resolve) => specificTarget.close(resolve)),
    ]);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const response = await request(`http://127.0.0.1:${running.port}/api/v2/items`);
  assert.equal(response.status, 200);
  assert.equal(response.body, 'specific');
});

test('静态服务和 WebSocket 可独立禁用，未匹配请求返回 404', async (t) => {
  const directory = createFixture({ enableWeb: false, enableWebsocket: false });
  const running = await startLauncher(directory);
  t.after(async () => {
    await stopLauncher(running.child);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const response = await request(`http://127.0.0.1:${running.port}/`);
  assert.equal(response.status, 404);
  assert.equal(JSON.parse(response.body).error, 'Not Found');
  const disabledSocketResult = await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${running.port}/ws`);
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('禁用 WebSocket 时握手未结束'));
    }, 4000);
    socket.once('open', () => {
      clearTimeout(timer);
      socket.close();
      reject(new Error('不应连接成功'));
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolve('error');
    });
  });
  assert.equal(disabledSocketResult, 'error');
});

test('非法配置、日志目录静态暴露、非法 wsPath 和 HTTPS 缺证书会失败退出', async (t) => {
  const invalidConfigDirectory = createFixture({ port: 70000 });
  const unknownFieldDirectory = createFixture({ enableWebsockt: false });
  const removedServerSwitchDirectory = createFixture({ enableServer: true });
  const removedFieldDirectory = createFixture({ websocketModule: './websocket/index.js' });
  const rootWebSocketPathDirectory = createFixture({ wsPath: '/' });
  const controlCharacterPathDirectory = createFixture({ wsPath: '/custom\tpath' });
  const rootWebDirectory = createFixture({ webDir: '.' });
  const logWebDirectory = createFixture({ webDir: './logs' });
  const missingCertificateDirectory = createFixture({
    https: true,
    certPath: './ssl/missing-cert.pem',
    keyPath: './ssl/missing-key.pem',
  });
  t.after(() => {
    fs.rmSync(invalidConfigDirectory, { recursive: true, force: true });
    fs.rmSync(unknownFieldDirectory, { recursive: true, force: true });
    fs.rmSync(removedServerSwitchDirectory, { recursive: true, force: true });
    fs.rmSync(removedFieldDirectory, { recursive: true, force: true });
    fs.rmSync(rootWebSocketPathDirectory, { recursive: true, force: true });
    fs.rmSync(controlCharacterPathDirectory, { recursive: true, force: true });
    fs.rmSync(rootWebDirectory, { recursive: true, force: true });
    fs.rmSync(logWebDirectory, { recursive: true, force: true });
    fs.rmSync(missingCertificateDirectory, { recursive: true, force: true });
  });

  const [
    invalidConfig,
    unknownField,
    removedServerSwitch,
    removedField,
    rootWebSocketPath,
    controlCharacterPath,
    rootWeb,
    logWeb,
    missingCertificate,
  ] = await Promise.all([
    runLauncherUntilExit(invalidConfigDirectory),
    runLauncherUntilExit(unknownFieldDirectory),
    runLauncherUntilExit(removedServerSwitchDirectory),
    runLauncherUntilExit(removedFieldDirectory),
    runLauncherUntilExit(rootWebSocketPathDirectory),
    runLauncherUntilExit(controlCharacterPathDirectory),
    runLauncherUntilExit(rootWebDirectory),
    runLauncherUntilExit(logWebDirectory),
    runLauncherUntilExit(missingCertificateDirectory),
  ]);
  assert.notEqual(invalidConfig.exitCode, 0);
  assert.match(invalidConfig.output, /port.*0.*65535/u);
  assert.notEqual(unknownField.exitCode, 0);
  assert.match(unknownField.output, /不支持的配置项.*enableWebsockt/u);
  assert.notEqual(removedServerSwitch.exitCode, 0);
  assert.match(removedServerSwitch.output, /enableServer.*已移除.*不再提供内置 API/u);
  assert.notEqual(removedField.exitCode, 0);
  assert.match(removedField.output, /websocketModule.*已移除/u);
  assert.notEqual(rootWebSocketPath.exitCode, 0);
  assert.match(rootWebSocketPath.output, /wsPath.*根路径/u);
  assert.notEqual(controlCharacterPath.exitCode, 0);
  assert.match(controlCharacterPath.output, /wsPath.*控制字符/u);
  assert.notEqual(rootWeb.exitCode, 0);
  assert.match(rootWeb.output, /webDir.*logs.*重叠/u);
  assert.notEqual(logWeb.exitCode, 0);
  assert.match(logWeb.output, /webDir.*logs.*重叠/u);
  assert.notEqual(missingCertificate.exitCode, 0);
  assert.match(missingCertificate.output, /missing-cert\.pem|ENOENT/u);
});

test('HTTPS、WSS 与角色路由使用同一端口', async (t) => {
  const certificate = createSelfSignedCertificate();
  const directory = createFixture({ https: true, certPath: certificate.cert, keyPath: certificate.key });
  // Paths are intentionally deployment-relative; copy the fixture certs in.
  writeFile(directory, 'ssl/cert.pem', fs.readFileSync(certificate.cert));
  writeFile(directory, 'ssl/key.pem', fs.readFileSync(certificate.key));
  const config = JSON.parse(fs.readFileSync(path.join(directory, 'config.json'), 'utf8'));
  config.certPath = './ssl/cert.pem';
  config.keyPath = './ssl/key.pem';
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify(config), 'utf8');
  const running = await startLauncher(directory);
  t.after(async () => {
    await stopLauncher(running.child);
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(path.dirname(certificate.cert), { recursive: true, force: true });
  });

  const page = await requestHttps(`https://127.0.0.1:${running.port}/`);
  assert.equal(page.status, 200);
  const sender = new WebSocket(
    `wss://127.0.0.1:${running.port}/ws?role=Server&group=Secure`,
    { rejectUnauthorized: false },
  );
  const receiver = new WebSocket(
    `wss://127.0.0.1:${running.port}/ws?role=WebClient&group=Secure`,
    { rejectUnauthorized: false },
  );
  await Promise.all([sender, receiver].map((socket) => new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  })));

  const payload = JSON.stringify({ role: 'WebClient', group: 'Secure', API_Test: 'secure' });
  const routed = await withTimeout(new Promise((resolve, reject) => {
    receiver.once('message', (message) => {
      resolve(message.toString());
    });
    receiver.once('error', reject);
    sender.send(payload);
  }), 4000, 'WSS 路由超时');
  assert.equal(routed, payload);
  sender.close();
  receiver.close();
});

/** @param {import('node:test').TestContext} t @param {string} directory */
async function startProgrammaticLauncher(t, directory) {
  const previousBaseDir = process.env.POCKETHOST_BASE_DIR;
  const previousExitCode = process.exitCode;
  process.env.POCKETHOST_BASE_DIR = directory;
  try {
    const { main } = require(launcherPath);
    const { registerWebsocket } = require('../src/websocket.ts');
    const runtime = await main({ registerWebsocket });
    t.after(async () => {
      await runtime.shutdown();
      process.exitCode = previousExitCode;
      fs.rmSync(directory, { recursive: true, force: true });
    });
    return runtime;
  } finally {
    if (previousBaseDir === undefined) delete process.env.POCKETHOST_BASE_DIR;
    else process.env.POCKETHOST_BASE_DIR = previousBaseDir;
  }
}

for (const secure of [false, true]) {
  test(`${secure ? 'HTTPS' : 'HTTP'} 关闭时等待在途代理响应完整发送`, async (t) => {
    let receiveUpstream;
    const upstreamReceived = new Promise((resolve) => { receiveUpstream = resolve; });
    const upstream = http.createServer((incoming, response) => {
      incoming.resume();
      incoming.once('end', () => receiveUpstream(response));
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => {
      upstream.closeAllConnections();
      upstream.close(resolve);
    }));
    const directory = createFixture({
      enableWeb: false,
      enableWebsocket: false,
      https: secure,
      proxy: [{ context: '/api', target: `http://127.0.0.1:${upstream.address().port}` }],
    });
    if (secure) {
      const certificate = createSelfSignedCertificate();
      writeFile(directory, 'ssl/cert.pem', fs.readFileSync(certificate.cert));
      writeFile(directory, 'ssl/key.pem', fs.readFileSync(certificate.key));
      t.after(() => fs.rmSync(path.dirname(certificate.cert), { recursive: true, force: true }));
    }
    const runtime = await startProgrammaticLauncher(t, directory);
    const port = runtime.server.address().port;
    const result = (secure
      ? requestHttps(`https://127.0.0.1:${port}/api`)
      : request(`http://127.0.0.1:${port}/api`, { method: 'POST', body: 'pending-body' })
    ).catch((error) => ({ error }));
    const upstreamResponse = await withTimeout(upstreamReceived, 2000, '代理请求未到达上游');
    const shutdown = runtime.shutdown();
    await delay(30);
    assert.equal(runtime.server.listening, false, '关闭期间仍接受新连接');
    upstreamResponse.end('complete-response-after-shutdown');
    const response = await withTimeout(result, 2000, '在途响应未完成');
    assert.equal(response.status, 200, response.error?.message);
    assert.equal(response.body, 'complete-response-after-shutdown');
    await withTimeout(shutdown, 2000, '完成响应后关闭未结束');
  });
}

test('关闭超时后回收尚未发送 HTTP 请求的 TCP 连接', { timeout: 9000 }, async (t) => {
  const net = require('node:net');
  const { once } = require('node:events');
  const directory = createFixture({ enableWebsocket: false });
  const runtime = await startProgrammaticLauncher(t, directory);
  const socket = net.createConnection(runtime.server.address().port, '127.0.0.1');
  t.after(() => socket.destroy());
  socket.on('error', () => {});
  await once(socket, 'connect');
  const closed = once(socket, 'close');
  await withTimeout(runtime.shutdown(), 7500, '关闭超时后 TCP 连接仍未回收');
  await withTimeout(closed, 500, '客户端未收到连接关闭');
  assert.equal(runtime.server.listening, false);
});

test('程序化关闭向 WebSocket 客户端发送 1001', async (t) => {
  const directory = createFixture();

  const watchedEvents = ['uncaughtException', 'unhandledRejection', 'SIGINT', 'SIGTERM', 'SIGBREAK'];
  const originalListeners = new Map(
    watchedEvents.map((eventName) => [eventName, new Set(process.listeners(eventName))]),
  );
  const previousBaseDir = process.env.POCKETHOST_BASE_DIR;
  const previousExitCode = process.exitCode;
  let runtime;
  let socket;

  t.after(async () => {
    if (runtime) await runtime.shutdown();
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
    for (const eventName of watchedEvents) {
      const original = originalListeners.get(eventName);
      for (const listener of process.listeners(eventName)) {
        if (!original.has(listener)) process.removeListener(eventName, listener);
      }
    }
    process.exitCode = previousExitCode;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  process.env.POCKETHOST_BASE_DIR = directory;
  try {
    const { main } = require(launcherPath);
    const { registerWebsocket } = require('../src/websocket.ts');
    runtime = await main({ registerWebsocket });
  } finally {
    if (previousBaseDir === undefined) delete process.env.POCKETHOST_BASE_DIR;
    else process.env.POCKETHOST_BASE_DIR = previousBaseDir;
  }

  const address = runtime.server.address();
  assert.ok(address && typeof address === 'object');
  socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });

  const closeDetail = new Promise((resolve) => {
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  const shutdown = runtime.shutdown();
  const repeatedShutdown = runtime.shutdown();
  assert.strictEqual(repeatedShutdown, shutdown);
  const detail = await withTimeout(
    closeDetail,
    4000,
    '等待 WebSocket 关闭帧超时',
  );
  await shutdown;
  assert.deepEqual(detail, { code: 1001, reason: 'Server shutting down' });
  const fileContent = readFixtureLog(directory);
  assert.match(fileContent, /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[INFO\] 正在优雅关闭服务…$/mu);
  assert.match(fileContent, /\[WebSocket\] event=disconnected clientId="[0-9a-f]{8}" role="Anonymous" group="default" code="1001" reason="Server shutting down"/u);
  assert.match(fileContent.trimEnd().split(/\r?\n/u).at(-1) || '', /\[INFO\] 服务已关闭$/u);
  for (const eventName of watchedEvents) {
    assert.deepEqual(
      new Set(process.listeners(eventName)),
      originalListeners.get(eventName),
      `shutdown 后仍残留 ${eventName} 监听器`,
    );
  }
});
