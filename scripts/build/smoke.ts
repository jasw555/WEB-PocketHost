/** 在临时部署目录启动程序，检查版本、HTTP、WebSocket 与进程退出。 */
import { execFile, spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import { promisify } from 'node:util';
import { VERSION_LABEL } from '../../src/version';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import WebSocket, { type RawData } from 'ws';
import type { PocketHostConfig } from '../../src/config';
import { readWebsocketConfig } from '../../src/websocket';
import { SMOKE_PREFIX, assertManagedSmokeDirectory, isErrnoException, errorMessage } from './artifacts';
const fsp = fs.promises;

const SMOKE_MARKER = "pockethost-sea-smoke";

const SMOKE_PAYLOAD = JSON.stringify({
  role: "ReleaseSmokeReceiver",
  group: "ReleaseSmokeGroup",
  probe: SMOKE_MARKER,
});

const SMOKE_TIMEOUT = 20_000;

interface HttpSmokeResponse {
  body: string;
  statusCode: number | undefined;
}

interface WebSocketSmokeMessage {
  data: RawData;
  isBinary: boolean;
}

type SmokeChildProcess = ChildProcessByStdio<null, Readable, Readable>;

/** 子进程、诊断输出和监听端口分开返回，便于失败时仍能停止进程并收集日志。 */
interface SmokeProcess {
  child: SmokeChildProcess;
  output: () => string;
  port: Promise<number>;
}

/**
 * Windows 的 libuv 对“可执行文件被应用控制策略阻止”通常只返回 UNKNOWN。
 * 保留原始错误，同时给出不会误导用户去排查端口或业务代码的签名诊断入口。
 */
function smokeSpawnErrorMessage(error: unknown): string {
  const message = errorMessage(error);
  if (process.platform !== "win32" || !isErrnoException(error) || error.code !== "UNKNOWN") {
    return message;
  }

  return [
    message,
    "Windows 拒绝启动注入后的 SEA 可执行文件。",
    "请检查 Microsoft-Windows-CodeIntegrity/Operational 日志；若出现事件 3033，",
    "说明 WDAC、Smart App Control 或企业签名策略要求该 EXE 先由受信任证书签名。",
    "不要绕过隔离冒烟；应在允许执行候选文件的构建机发布，或接入组织代码签名流程。",
  ].join(" ");
}

/** 给一次等待设置毫秒上限；超时只拒绝结果，不自动取消底层操作，资源由调用方清理。 */
function withTimeout<T>(promise: Promise<T>, timeout: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeout);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** 请求测试进程的回环地址并读取完整正文，调用者再判断状态码和页面标记。 */
function requestHttp(port: number, requestPath: string): Promise<HttpSmokeResponse> {
  return withTimeout(
    new Promise<HttpSmokeResponse>((resolve, reject) => {
      const request = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: requestPath,
          method: "GET",
          headers: { accept: "text/html,application/json" },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.once("error", reject);
          response.once("end", () => {
            resolve({
              statusCode: response.statusCode,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      request.once("error", reject);
      request.end();
    }),
    5_000,
    `HTTP 冒烟请求超时：${requestPath}`,
  );
}

/** 握手成功才返回可发送的连接；握手失败或超时主动终止，避免遗留连接。 */
function openWebSocket(url: string): Promise<WebSocket> {
  const socket = new WebSocket(url);
  return withTimeout(
    new Promise<WebSocket>((resolve, reject) => {
      const onOpen = (): void => {
        socket.removeListener("error", onError);
        resolve(socket);
      };
      const onError = (error: Error): void => {
        socket.removeListener("open", onOpen);
        reject(error);
      };
      socket.once("open", onOpen);
      socket.once("error", onError);
    }),
    5_000,
    `WebSocket 冒烟连接超时：${url}`,
  ).catch((error) => {
    try {
      socket.terminate();
    } catch (_terminateError) {
      // 尽力清理，不覆盖原始连接错误。
    }
    throw error;
  });
}

/** 先创建接收 Promise 再发送探测消息，避免本机响应太快而错过 message 事件。 */
function waitForWebSocketMessage(socket: WebSocket): Promise<WebSocketSmokeMessage> {
  return withTimeout(
    new Promise<WebSocketSmokeMessage>((resolve, reject) => {
      const onMessage = (data: RawData, isBinary: boolean): void => {
        socket.removeListener("error", onError);
        resolve({ data, isBinary });
      };
      const onError = (error: Error): void => {
        socket.removeListener("message", onMessage);
        reject(error);
      };
      socket.once("message", onMessage);
      socket.once("error", onError);
    }),
    5_000,
    "WebSocket 冒烟消息路由超时",
  );
}

/** 启动真实 SEA 文件，从就绪日志取得随机端口；不是通过开发服务器或源码替代执行。 */
function startSmokeProcess(executablePath: string, smokeDirectory: string): SmokeProcess {
  /*
   * 明确指定 POCKETHOST_BASE_DIR，并移除可能注入模块/启动参数的 Node 环境变量，
   * 让测试结果只来自注入后的 EXE 与冒烟目录中的三个资源，而不是开发机依赖。
   */
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    POCKETHOST_BASE_DIR: smokeDirectory,
  };
  delete environment.NODE_OPTIONS;
  delete environment.NODE_PATH;

  const child = spawn(executablePath, [], {
    cwd: smokeDirectory,
    env: environment,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  const appendOutput = (chunk: Buffer): void => {
    // 只保留尾部诊断信息，避免异常进程持续输出导致发布脚本内存无界增长。
    output = `${output}${chunk.toString("utf8")}`.slice(-65_536);
  };
  child.stdout.on("data", appendOutput);
  child.stderr.on("data", appendOutput);

  const port = withTimeout(
    new Promise<number>((resolve, reject) => {
      const inspectOutput = (): void => {
        const match = output.match(/127\.0\.0\.1:(\d+)/u);
        if (!match) return;
        cleanup();
        resolve(Number(match[1]));
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        cleanup();
        reject(
          new Error(
            `SEA 在监听前退出（code=${String(code)}, signal=${String(signal)}）\n${output}`,
          ),
        );
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const cleanup = (): void => {
        child.stdout.removeListener("data", inspectOutput);
        child.removeListener("exit", onExit);
        child.removeListener("error", onError);
      };

      child.stdout.on("data", inspectOutput);
      child.once("exit", onExit);
      child.once("error", onError);
    }),
    SMOKE_TIMEOUT,
    "SEA 冒烟启动超时",
  );

  return { child, port, output: () => output };
}

function hasChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** 注册前后各检查一次退出状态，覆盖“检查时还在、安装监听器时已经退出”的竞争窗口。 */
function waitForChildExit(child: ChildProcess): Promise<void> {
  if (hasChildExited(child)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onExit = (): void => {
      child.removeListener("error", onError);
      resolve();
    };
    const onError = (error: Error): void => {
      child.removeListener("exit", onExit);
      reject(error);
    };
    child.once("exit", onExit);
    child.once("error", onError);
    if (hasChildExited(child)) {
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      resolve();
    }
  });
}

/** 先请求停止，再超时强杀；Windows 的信号语义不同，由系统终止进程。 */
async function stopSmokeProcess(child: ChildProcess): Promise<void> {
  if (hasChildExited(child)) return;

  const gracefulExit = waitForChildExit(child);
  // 先让应用执行自己的 HTTP/WS 关闭流程，超时后才升级为强制终止。
  child.kill("SIGTERM");
  try {
    await withTimeout(gracefulExit, 8_000, "SEA 冒烟进程优雅退出超时");
    return;
  } catch (_error) {
    // Windows 不一定传递 POSIX 风格信号，下面继续尝试强制终止。
  }

  if (!hasChildExited(child)) child.kill("SIGKILL");
  await withTimeout(waitForChildExit(child), 5_000, "无法终止 SEA 冒烟进程");
}

function bindTemporaryServer(port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  });
}

async function assertPortReleased(port: number): Promise<void> {
  // 能重新绑定同一回环端口，才说明服务句柄和关闭定时器没有把进程资源残留在后台。
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      await bindTemporaryServer(port);
      return;
    } catch (error) {
      if (!isErrnoException(error) || error.code !== "EADDRINUSE" || Date.now() >= deadline) {
        throw new Error(`SEA 冒烟端口未释放：127.0.0.1:${port}`, { cause: error });
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
  }
}

function terminateWebSocket(socket: WebSocket | undefined): void {
  if (!socket) return;
  try {
    socket.terminate();
  } catch (_error) {
    // 尽力清理，避免掩盖冒烟测试的原始结果。
  }
}

function websocketDataToBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return data;
}

/**
 * 复制并覆盖为可重复的隔离配置：回环随机端口、HTTP、最小静态页面、无外部代理。
 * 保留 wsPath 和心跳等参数；仅为探测消息补足 maxPayload，不修改原配置对象或交付文件。
 */
export function createSeaSmokeConfig(validatedConfig: PocketHostConfig): PocketHostConfig {
  const websocket = readWebsocketConfig(validatedConfig.websocket);
  return {
    ...validatedConfig,
    port: 0,
    host: "127.0.0.1",
    https: false,
    webDir: "./web",
    proxy: [],
    enableWeb: true,
    enableWebsocket: true,
    // 冒烟验证二进制的消息路由能力，交付配置仍按原文件复制，不放宽实际服务限制。
    websocket: { ...websocket, maxPayload: Math.max(websocket.maxPayload, Buffer.byteLength(SMOKE_PAYLOAD)) },
  };
}

/** 在独立目录运行构建产物。 */
export async function runSeaSmokeTest(
  stagedExecutable: string,
  validatedConfig: PocketHostConfig,
): Promise<void> {

  const temporaryRoot = path.resolve(os.tmpdir());
  let smokeDirectory: string | undefined;
  let smokeProcess: SmokeProcess | undefined;
  let sender: WebSocket | undefined;
  let receiver: WebSocket | undefined;

  try {
    smokeDirectory = await fsp.mkdtemp(path.join(temporaryRoot, SMOKE_PREFIX));
    smokeDirectory = assertManagedSmokeDirectory(smokeDirectory);

    const smokeExecutable = path.join(smokeDirectory, path.basename(stagedExecutable));
    const smokeWebDirectory = path.join(smokeDirectory, "web");
    // TLS 文件由发布编排层预检。二进制冒烟固定使用回环 HTTP，
    // 避免自签名证书或主机名策略干扰本来有效的跨平台构建。
    const smokeConfig = createSeaSmokeConfig(validatedConfig);

    await fsp.copyFile(stagedExecutable, smokeExecutable, fs.constants.COPYFILE_EXCL);
    if (process.platform !== "win32") await fsp.chmod(smokeExecutable, 0o755);
    const { stdout } = await promisify(execFile)(smokeExecutable, ['--version'], {
      cwd: smokeDirectory, timeout: SMOKE_TIMEOUT, windowsHide: true,
    });
    if (stdout.trim() !== VERSION_LABEL) throw new Error(`程序版本不匹配，预期 ${VERSION_LABEL}`);
    await fsp.mkdir(smokeWebDirectory);
    await fsp.writeFile(
      path.join(smokeWebDirectory, "index.html"),
      `<!doctype html><title>${SMOKE_MARKER}</title>`,
      "utf8",
    );
    await fsp.writeFile(
      path.join(smokeDirectory, "config.json"),
      `${JSON.stringify(smokeConfig, null, 2)}\n`,
      "utf8",
    );

    const smokeEntries = await fsp.readdir(smokeDirectory);
    // 此白名单同时证明冒烟环境没有复制源码、依赖目录或真实站点资源。
    const expectedEntries = new Set([path.basename(smokeExecutable), "config.json", "web"]);
    for (const entry of smokeEntries) {
      if (!expectedEntries.delete(entry)) {
        throw new Error(`SEA 冒烟目录包含非预期内容：${entry}`);
      }
    }
    if (expectedEntries.size > 0) {
      throw new Error(`SEA 冒烟目录缺少内容：${[...expectedEntries].join(", ")}`);
    }

    try {
      smokeProcess = startSmokeProcess(smokeExecutable, smokeDirectory);
    } catch (error) {
      throw new Error(smokeSpawnErrorMessage(error), { cause: error });
    }
    const port = await smokeProcess.port;

    const staticResponse = await requestHttp(port, "/");
    if (staticResponse.statusCode !== 200 || !staticResponse.body.includes(SMOKE_MARKER)) {
      throw new Error(
        `静态首页冒烟失败（status=${String(staticResponse.statusCode)}）`,
      );
    }

    const wsBaseUrl = `ws://127.0.0.1:${port}${validatedConfig.wsPath}`;
    const receiverUrl = new URL(wsBaseUrl);
    receiverUrl.searchParams.set("role", "ReleaseSmokeReceiver");
    receiverUrl.searchParams.set("group", "ReleaseSmokeGroup");
    const senderUrl = new URL(wsBaseUrl);
    senderUrl.searchParams.set("role", "ReleaseSmokeSender");
    senderUrl.searchParams.set("group", "ReleaseSmokeGroup");

    receiver = await openWebSocket(receiverUrl.href);
    sender = await openWebSocket(senderUrl.href);
    const expectedPayload = SMOKE_PAYLOAD;
    const routedMessage = waitForWebSocketMessage(receiver);
    sender.send(expectedPayload);
    const received = await routedMessage;
    if (
      received.isBinary ||
      websocketDataToBuffer(received.data).toString("utf8") !== expectedPayload
    ) {
      throw new Error("WebSocket 冒烟消息未按 role/group 正确路由");
    }

    terminateWebSocket(sender);
    terminateWebSocket(receiver);
    sender = undefined;
    receiver = undefined;
    // 动态端口允许同一部署目录中的第二个实例正常运行。
    const duplicate = startSmokeProcess(smokeExecutable, smokeDirectory);
    try {
      const duplicatePort = await duplicate.port;
      const duplicatePage = await requestHttp(duplicatePort, '/');
      if (duplicatePort === port || duplicatePage.statusCode !== 200 || !duplicatePage.body.includes(SMOKE_MARKER)) {
        throw new Error('同目录多实例 HTTP 冒烟失败');
      }
    } finally { await stopSmokeProcess(duplicate.child); }

    // 强制结束后直接从相同部署目录重启，确认没有额外的状态清理要求。
    const forciblyExited = waitForChildExit(smokeProcess.child);
    smokeProcess.child.kill('SIGKILL');
    await withTimeout(forciblyExited, 5_000, '强制终止冒烟进程超时');
    await assertPortReleased(port);
    smokeProcess = startSmokeProcess(smokeExecutable, smokeDirectory);
    const restartedPort = await smokeProcess.port;
    const restartedPage = await requestHttp(restartedPort, '/');
    if (restartedPage.statusCode !== 200 || !restartedPage.body.includes(SMOKE_MARKER)) throw new Error('强杀重启后的 HTTP 冒烟失败');
    await stopSmokeProcess(smokeProcess.child);
    await assertPortReleased(restartedPort);
    const lockRemains = await fsp.lstat(path.join(smokeDirectory, '.pockethost-runtime-lock')).then((): boolean => true, (error: unknown): boolean => {
      if (isErrnoException(error) && error.code === 'ENOENT') return false;
      throw error;
    });
    if (lockRemains) throw new Error('SEA 运行生成了非预期的运行锁目录');
    console.log('进程冒烟通过：同目录多实例、强杀后原目录重启、退出后端口释放');
    console.log(`SEA 冒烟通过：http://127.0.0.1:${port}${validatedConfig.wsPath}`);
  } catch (error) {
    const output = smokeProcess ? smokeProcess.output().trim() : "";
    const outputDetail = output ? `\nSEA 输出：\n${output}` : "";
    throw new Error(`SEA 冒烟失败：${errorMessage(error)}${outputDetail}`, { cause: error });
  } finally {
    // 无论校验在哪一步失败，都先回收连接和子进程，再删除受边界保护的临时目录。
    terminateWebSocket(sender);
    terminateWebSocket(receiver);
    if (smokeProcess) {
      try {
        await stopSmokeProcess(smokeProcess.child);
      } catch (error) {
        console.warn(`警告：SEA 冒烟进程清理失败：${errorMessage(error)}`);
      }
    }
    if (smokeDirectory) {
      const safeSmokeDirectory = assertManagedSmokeDirectory(smokeDirectory);
      await fsp.rm(safeSmokeDirectory, {
        force: true,
        recursive: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  }
}
