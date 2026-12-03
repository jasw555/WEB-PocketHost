'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Script } = require('node:vm');
const WebSocket = require('ws');
const { validateConfig } = require('../src/config.ts');

const {
  DEFAULT_WEBSOCKET_CONFIG,
  isBackpressureExceeded,
  readWebsocketConfig,
  registerWebsocket,
} = require('../src/websocket.ts');

const DEFAULT_TEST_CONFIG = Object.freeze({
  heartbeatInterval: 10000,
  heartbeatTimeout: 5000,
  maxPayload: 1024 * 1024,
  maxBufferedAmount: 1024 * 1024,
});

/** @param {import('ws').RawData} data @returns {Buffer} */
function toBuffer(data) {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data);
}

/** @param {number} duration */
function delay(duration) {
  return new Promise((resolve) => setTimeout(resolve, duration));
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

/**
 * @param {() => boolean} predicate
 * @param {string} message
 * @param {number} [timeout]
 */
async function waitFor(predicate, message, timeout = 1000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(5);
  }
}

/** @param {WebSocket} socket */
function nextMessage(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('等待 WebSocket 消息超时'));
    }, 1000);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.off('message', onMessage);
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onClose = (code) => {
      cleanup();
      reject(new Error(`WebSocket 在收到消息前关闭：${code}`));
    };
    const onMessage = (data, isBinary) => {
      cleanup();
      resolve({ data, isBinary });
    };
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.once('message', onMessage);
  });
}

/** @param {WebSocket} socket @param {number} [duration] */
function expectNoMessage(socket, duration = 60) {
  return new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error(`等待无消息前 WebSocket 已非 OPEN：${socket.readyState}`));
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const onMessage = () => {
      cleanup();
      reject(new Error('收到了不应被路由的 WebSocket 消息'));
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onClose = (code) => {
      cleanup();
      reject(new Error(`等待无消息期间 WebSocket 意外关闭：${code}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, duration);
    socket.once('message', onMessage);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

/** @param {WebSocket} socket */
function closeClient(socket) {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { socket.terminate(); } catch (_error) { /* best effort */ }
      resolve();
    }, 300);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    try { socket.close(); } catch (_error) { clearTimeout(timer); resolve(); }
  });
}

/**
 * @param {import('node:test').TestContext} t
 * @param {Partial<typeof DEFAULT_TEST_CONFIG>} [overrides]
 */
async function createHarness(t, overrides = {}) {
  const server = http.createServer();
  const clients = new Set();
  const wss = registerWebsocket(server, {
    wsPath: '/ws',
    config: { websocket: { ...DEFAULT_TEST_CONFIG, ...overrides } },
    WebSocket,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const connect = async (query = '', options = {}) => {
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws${query}`, options);
    clients.add(socket);
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return socket;
  };

  t.after(async () => {
    await Promise.all([...clients].map((socket) => closeClient(socket)));
    await waitFor(
      () => wss.pockethostClientCount === 0,
      '清理后服务端仍保留 WebSocket 客户端',
    );
    await new Promise((resolve) => {
      try { wss.close(() => resolve()); } catch (_error) { resolve(); }
    });
    if (server.listening) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  });

  return { server, wss, port: address.port, connect };
}

test('只接受 /ws，并按 role/group 与 excludeSelf 路由', async (t) => {
  const harness = await createHarness(t);
  const rejected = new WebSocket(`ws://127.0.0.1:${harness.port}/`);
  rejected.on('error', () => {});
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('错误路径未被拒绝')), 1000);
    rejected.once('open', () => {
      clearTimeout(timer);
      rejected.terminate();
      reject(new Error('错误路径不应连接成功'));
    });
    rejected.once('error', () => {
      clearTimeout(timer);
      resolve();
    });
  });

  const sender = await harness.connect('?role=Server&group=Main');
  const web1 = await harness.connect('?role=WebClient&group=Web1');
  const web2 = await harness.connect('?role=WebClient&group=Web2');
  const ue1 = await harness.connect('?role=UE&group=Web1');
  assert.equal(harness.wss.pockethostClientCount, 4);

  const combined = JSON.stringify({ role: 'WebClient', group: 'Web1', API_Test: 'combined' });
  const combinedMessage = nextMessage(web1);
  sender.send(JSON.stringify(JSON.parse(combined), null, 2));
  assert.equal(toBuffer((await combinedMessage).data).toString(), combined);
  await Promise.all([expectNoMessage(sender), expectNoMessage(web2), expectNoMessage(ue1)]);

  const byRole = JSON.stringify({ role: 'WebClient', API_Test: 'role' });
  const web1ByRole = nextMessage(web1);
  const web2ByRole = nextMessage(web2);
  sender.send(byRole);
  assert.equal(toBuffer((await web1ByRole).data).toString(), byRole);
  assert.equal(toBuffer((await web2ByRole).data).toString(), byRole);

  const byGroup = JSON.stringify({ group: 'Web1', API_Test: 'group' });
  const web1ByGroup = nextMessage(web1);
  const ue1ByGroup = nextMessage(ue1);
  sender.send(byGroup);
  assert.equal(toBuffer((await web1ByGroup).data).toString(), byGroup);
  assert.equal(toBuffer((await ue1ByGroup).data).toString(), byGroup);

  const excluded = JSON.stringify({ excludeSelf: true, API_Test: 'others' });
  const otherMessages = [nextMessage(web1), nextMessage(web2), nextMessage(ue1)];
  sender.send(excluded);
  for (const message of otherMessages) {
    assert.equal(toBuffer((await message).data).toString(), excluded);
  }
  await expectNoMessage(sender);
});

test('空查询参数回退到 Anonymous/default 并可按默认身份路由', async (t) => {
  const harness = await createHarness(t);
  const sender = await harness.connect('?role=Server&group=Main');
  const defaultClient = await harness.connect('?role=%20%20&group=');
  const payload = JSON.stringify({ role: 'Anonymous', group: 'default', API_Test: 'defaults' });

  const received = nextMessage(defaultClient);
  const senderExcluded = expectNoMessage(sender);
  sender.send(payload);

  assert.equal(toBuffer((await received).data).toString(), payload);
  await senderExcluded;
});

test('targetRole/targetGroup 普通透传，非法保留路由字段直接丢弃', async (t) => {
  const harness = await createHarness(t);
  const sender = await harness.connect('?role=Server&group=Main');
  const first = await harness.connect('?role=A&group=One');
  const second = await harness.connect('?role=B&group=Two');

  const payload = JSON.stringify({ targetRole: 'A', targetGroup: 'One', API_Test: true });
  const broadcasts = [nextMessage(sender), nextMessage(first), nextMessage(second)];
  sender.send(payload);
  for (const message of broadcasts) {
    assert.equal(toBuffer((await message).data).toString(), payload);
  }

  for (const invalid of [
    { role: 123, API_Test: 'invalid' },
    { group: '   ', API_Test: 'invalid' },
    { excludeSelf: 'yes', API_Test: 'invalid' },
  ]) {
    sender.send(JSON.stringify(invalid));
    await Promise.all([expectNoMessage(sender), expectNoMessage(first), expectNoMessage(second)]);
  }
});

test('普通文本与二进制保持原样，合法 JSON 规范化为紧凑文本', async (t) => {
  const harness = await createHarness(t);
  const sender = await harness.connect();
  const receiver = await harness.connect();

  for (const [content, expected] of [
    ['', ''],
    ['custom\nplain text', 'custom\nplain text'],
    ['[ { "role": "nobody" } ]', '[{"role":"nobody"}]'],
    [' 42 ', '42'],
    [' null\n', 'null'],
  ]) {
    const received = nextMessage(receiver);
    sender.send(content);
    const message = await received;
    assert.equal(message.isBinary, false);
    assert.equal(toBuffer(message.data).toString(), expected);
  }

  const business = JSON.stringify({
    EntityClass: '/QHSDV2/_NativeAPI/BP_NativeAPI.BP_NativeAPI_C',
    Method: 'PageNavigation',
    Params: { PageTagString: 'Page.品牌介绍.郭氏集团' },
  });
  const businessMessage = nextMessage(receiver);
  sender.send(business);
  assert.equal(toBuffer((await businessMessage).data).toString(), business);

  const binary = Buffer.from([0, 1, 2, 255]);
  const binaryMessage = nextMessage(receiver);
  sender.send(binary);
  const receivedBinary = await binaryMessage;
  assert.equal(receivedBinary.isBinary, true);
  assert.deepEqual(toBuffer(receivedBinary.data), binary);
});

test('目标离线时丢弃该路由结果且现有连接继续可用', async (t) => {
  const harness = await createHarness(t);
  const sender = await harness.connect('?role=Server');
  const receiver = await harness.connect('?role=WebClient');

  const unavailable = JSON.stringify({ role: 'Missing', API_Test: 'offline' });
  const senderSilent = expectNoMessage(sender);
  const receiverSilent = expectNoMessage(receiver);
  sender.send(unavailable);
  await Promise.all([senderSilent, receiverSilent]);

  const available = JSON.stringify({ role: 'WebClient', API_Test: 'still-alive' });
  const received = nextMessage(receiver);
  sender.send(available);
  assert.equal(toBuffer((await received).data).toString(), available);
  assert.equal(sender.readyState, WebSocket.OPEN);
});

test('无消息断言不会把连接意外关闭误判为成功', async (t) => {
  const harness = await createHarness(t);
  const client = await harness.connect();
  const assertion = expectNoMessage(client, 200);
  client.close();
  await assert.rejects(assertion, /WebSocket 意外关闭/u);
});

test('断连会清理注册表，重连不会产生重复接收', async (t) => {
  const harness = await createHarness(t);
  const sender = await harness.connect('?role=Server');
  const receiver = await harness.connect('?role=WebClient');
  assert.equal(harness.wss.pockethostClientCount, 2);

  await closeClient(receiver);
  await waitFor(
    () => harness.wss.pockethostClientCount === 1,
    '客户端断开后未从服务端注册表删除',
  );

  const replacement = await harness.connect('?role=WebClient');
  assert.equal(harness.wss.pockethostClientCount, 2);
  const received = nextMessage(replacement);
  sender.send(JSON.stringify({ role: 'WebClient', API_Test: 'reconnected' }));
  assert.equal(
    toBuffer((await received).data).toString(),
    JSON.stringify({ role: 'WebClient', API_Test: 'reconnected' }),
  );
  await expectNoMessage(replacement);
});

test('协议级心跳会清理不响应 pong 的连接', async (t) => {
  const harness = await createHarness(t, { heartbeatInterval: 10, heartbeatTimeout: 40 });
  const healthy = await harness.connect();
  const noAutoPongOptions = {};
  Reflect.set(noAutoPongOptions, 'autoPong', false);
  const stale = await harness.connect('?role=Stale', noAutoPongOptions);

  await withTimeout(
    new Promise((resolve) => stale.once('close', resolve)),
    500,
    '心跳超时未关闭客户端',
  );
  await waitFor(
    () => harness.wss.pockethostClientCount === 1,
    '心跳断开的客户端未从注册表删除',
  );
  assert.equal(healthy.readyState, WebSocket.OPEN);
});

test('普通入站消息会持续刷新无 pong 连接的心跳活跃状态', async (t) => {
  const harness = await createHarness(t, { heartbeatInterval: 10, heartbeatTimeout: 80 });
  const options = {};
  Reflect.set(options, 'autoPong', false);
  const client = await harness.connect('?role=ActiveWithoutPong', options);
  const keepAliveTimer = setInterval(() => {
    if (client.readyState === WebSocket.OPEN) client.send('application-activity');
  }, 15);

  try {
    await delay(180);
    assert.equal(client.readyState, WebSocket.OPEN);
  } finally {
    clearInterval(keepAliveTimer);
  }

  await withTimeout(
    new Promise((resolve) => client.once('close', resolve)),
    300,
    '停止普通消息后，无 pong 连接未被心跳清理',
  );
});

test('maxPayload 在上限内可收发，超过上限以 1009 关闭发送方', async (t) => {
  const maxPayload = 64;
  const harness = await createHarness(t, { maxPayload });
  const client = await harness.connect();

  const allowed = Buffer.alloc(maxPayload, 1);
  const echoed = nextMessage(client);
  client.send(allowed);
  assert.deepEqual(toBuffer((await echoed).data), allowed);

  const closeDetail = new Promise((resolve) => {
    client.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  client.send(Buffer.alloc(maxPayload + 1, 2));
  const detail = await withTimeout(
    closeDetail,
    1000,
    '超大消息未关闭发送方',
  );
  assert.equal(detail.code, 1009);
  await waitFor(
    () => harness.wss.pockethostClientCount === 0,
    '超大消息断开后客户端仍残留在注册表',
  );
});

test('背压等于阈值仍发送，超过阈值会终止慢连接', async (t) => {
  const limit = 16;
  assert.equal(isBackpressureExceeded(limit, limit), false);
  assert.equal(isBackpressureExceeded(limit + 1, limit), true);

  const harness = await createHarness(t, { maxBufferedAmount: limit });
  const client = await harness.connect();
  const serverSocket = [...harness.wss.clients][0];
  assert.ok(serverSocket);

  Object.defineProperty(serverSocket, 'bufferedAmount', { configurable: true, value: limit });
  const allowed = nextMessage(client);
  client.send('at-limit');
  assert.equal(toBuffer((await allowed).data).toString(), 'at-limit');

  Object.defineProperty(serverSocket, 'bufferedAmount', { configurable: true, value: limit + 1 });
  const closed = new Promise((resolve) => client.once('close', resolve));
  client.send('over-limit');
  await withTimeout(
    closed,
    1000,
    '超过背压阈值未终止慢连接',
  );
  await waitFor(
    () => harness.wss.pockethostClientCount === 0,
    '背压断开后客户端仍残留在注册表',
  );
});

test('单个目标的背压终止异常不会中断后续目标广播', async (t) => {
  const limit = 16;
  const harness = await createHarness(t, { maxBufferedAmount: limit });
  const sender = await harness.connect();
  await harness.connect('?role=BrokenTarget');
  const receiver = await harness.connect();
  const serverSockets = [...harness.wss.clients];
  const brokenServerSocket = serverSockets[1];
  assert.ok(brokenServerSocket);

  Object.defineProperty(brokenServerSocket, 'bufferedAmount', {
    configurable: true,
    value: limit + 1,
  });
  brokenServerSocket.terminate = () => {
    throw new Error('simulated terminate failure');
  };

  const payload = 'continue-after-target-failure';
  const senderMessage = nextMessage(sender);
  const receiverMessage = nextMessage(receiver);
  sender.send(payload);

  assert.equal(toBuffer((await senderMessage).data).toString(), payload);
  assert.equal(toBuffer((await receiverMessage).data).toString(), payload);
});

test('关闭 WebSocketServer 后清空注册表并允许 HTTP 端口释放', async (t) => {
  const harness = await createHarness(t, { heartbeatInterval: 10, heartbeatTimeout: 50 });
  const client = await harness.connect();
  await closeClient(client);
  await waitFor(
    () => harness.wss.pockethostClientCount === 0,
    '关闭前客户端注册表未清空',
  );

  await new Promise((resolve) => harness.wss.close(() => resolve()));
  await new Promise((resolve) => harness.server.close(() => resolve()));

  assert.equal(harness.wss.pockethostClientCount, 0);
  assert.equal(harness.server.listening, false);
});

test('WebSocket 配置应用默认值并拒绝危险边界', () => {
  assert.deepEqual(
    readWebsocketConfig(undefined),
    DEFAULT_WEBSOCKET_CONFIG,
  );
  assert.equal(readWebsocketConfig({ maxPayload: 1024 }).maxPayload, 1024);
  assert.throws(
    () => readWebsocketConfig({ maxPayload: 16777217 }),
    /maxPayload.*16777216/u,
  );
  assert.throws(
    () => readWebsocketConfig({ maxBufferedAmount: 0 }),
    /maxBufferedAmount.*正整数/u,
  );
  assert.equal(
    readWebsocketConfig({ heartbeatInterval: 2147483647 }).heartbeatInterval,
    2147483647,
  );
  assert.throws(
    () => readWebsocketConfig({ heartbeatInterval: 2147483648 }),
    /heartbeatInterval.*2147483647/u,
  );
  assert.throws(
    () => readWebsocketConfig({ heartbeatTimeout: 2147483648 }),
    /heartbeatTimeout.*2147483647/u,
  );
  assert.throws(
    () => readWebsocketConfig({ unexpected: true }),
    /unexpected.*不支持/u,
  );
});

test('手册中的部署配置、代理和浏览器示例可用', async () => {
  const manual = await fs.readFile(path.join(__dirname, '..', 'manual.md'), 'utf8');
  const examples = [...manual.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/gu)].map(match => JSON.parse(match[1]));
  const configFile = await fs.readFile(path.join(__dirname, '..', 'config.json'), 'utf8');
  assert.deepEqual(examples[0], JSON.parse(configFile));
  assert.deepEqual(readWebsocketConfig(validateConfig(examples[0]).websocket), DEFAULT_WEBSOCKET_CONFIG);
  assert.equal(validateConfig(examples.find(example => example.proxy?.length)).proxy.length, 1);
  const browser = manual.match(/```javascript\r?\n([\s\S]*?)\r?\n```/u);
  assert.ok(browser);
  new Script(browser[1], { filename: 'manual-browser-example.js' });
});

test('手册中的消息按表中列出的收件人投递', async t => {
  const manual = await fs.readFile(path.join(__dirname, '..', 'manual.md'), 'utf8');
  const cases = [...manual.matchAll(/^\| `(\{[^\r\n]+\})` \| (无|[ABC](?:、[ABC])*) \|$/gmu)];
  assert.ok(cases.length > 0);
  const hub = await createHarness(t);
  const clients = {
    A: await hub.connect('?role=Control&group=Hall'),
    B: await hub.connect('?role=Screen&group=Hall'),
    C: await hub.connect('?role=Screen&group=Lobby'),
  };
  for (const [, payload, receivers] of cases) {
    const deliveries = Object.entries(clients).map(([name, client]) => receivers.includes(name)
      ? nextMessage(client).then(({ data, isBinary }) => {
        assert.equal(isBinary, false);
        assert.equal(toBuffer(data).toString(), JSON.stringify(JSON.parse(payload)));
      })
      : expectNoMessage(client));
    clients.A.send(payload);
    await Promise.all(deliveries);
  }
});
