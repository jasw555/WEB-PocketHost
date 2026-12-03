/** HTTP、WebSocket、日志的关闭顺序与进程生命周期。 */
import type * as http from 'node:http';
import type * as https from 'node:https';
import type { Socket } from 'node:net';
import type { RuntimeLogger } from './logger';
import { isObjectLike, isPromiseLike, errorMessage } from './shared/values';

type HttpServer = http.Server | https.Server;

type UnknownFunction = (...args: unknown[]) => unknown;

/** 多次调用复用第一次的关闭任务；退出码由首次调用决定。 */
export type Shutdown = (exitCode?: number) => Promise<void>;

/** 从不透明的模块句柄中安全取方法，并固定 this，兼容原生 Server 或自定义句柄。 */
function getMethod(value: unknown, methodName: string): UnknownFunction | undefined {
  if (!isObjectLike(value)) return undefined;
  const method: unknown = Reflect.get(value, methodName);
  if (typeof method !== 'function') return undefined;
  return (...args: unknown[]): unknown => Reflect.apply(method, value, args);
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return isObjectLike(value) && typeof Reflect.get(value, Symbol.iterator) === 'function';
}

function getIterableProperty(value: unknown, propertyName: string): Iterable<unknown> | undefined {
  if (!isObjectLike(value)) return undefined;
  const property: unknown = Reflect.get(value, propertyName);
  return isIterable(property) ? property : undefined;
}

/**
 * 关闭内置注册函数返回的 WebSocket 服务。即使注册函数未返回句柄，
 * createShutdown 仍会清理底层 TCP 连接。
 */
function closeWebSocketHandle(handle: unknown): Promise<void> {
  if (!isObjectLike(handle)) return Promise.resolve();
  const clients = getIterableProperty(handle, 'clients');

  if (clients) {
    for (const client of clients) {
      try {
        const close = getMethod(client, 'close');
        const terminate = getMethod(client, 'terminate');
        if (close) close.call(client, 1001, 'Server shutting down');
        if (terminate) {
          // 先给客户端一次正常关闭握手的机会，1 秒后再强制清理未结束的连接。
          setTimeout((): void => {
            try { terminate.call(client); } catch (_error) { /* 尽力关闭，后续仍有 TCP 兜底。 */ }
          }, 1000).unref();
        }
      } catch (_error) {
      // 尽力关闭；后续还会清理底层 TCP 连接。
      }
    }
  }

  const close = getMethod(handle, 'close');
  if (!close) return Promise.resolve();
  return new Promise<void>((resolve: () => void): void => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const result = close.call(handle, finish);
      if (isPromiseLike(result)) result.then(finish, finish);
      // 同时兼容回调式和 Promise 式 close；幂等 finish 防止二者同时完成。
      setTimeout(finish, 2500).unref();
    } catch (_error) {
      finish();
    }
  });
}

/** 停止监听并等待在途 HTTP 响应，超时后统一回收底层连接。 */
function closeHttpServer(server: HttpServer, sockets: ReadonlySet<Socket>): Promise<void> {
  return new Promise<void>((resolve: () => void): void => {
    let settled = false;
    const timer = setTimeout((): void => {
      for (const socket of sockets) {
        try { socket.destroy(); } catch (_error) { /* 尽力回收残留连接。 */ }
      }
      finish();
    }, 5000);
    timer.unref();
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    try {
      // Node.js 20+ 会关闭空闲 keep-alive 连接；活跃响应可以在五秒窗口内完成。
      server.close(finish);
    } catch (_error) {
      finish();
    }
  });
}

/**
 * 创建可安全响应进程信号的关闭函数。
 * 返回的 Promise 会被缓存，因此信号、运行时错误和手动调用即使同时触发，
 * 也只执行一次关闭序列，避免重复 close 导致竞态或二次异常。
 * HTTP 与 WS 先停止服务，再关闭日志。
 * exitWhenClosed 由启动器决定，避免本模块反向依赖 CLI。
 */
export function createShutdown(
  server: HttpServer,
  websocketHandle: unknown,
  sockets: ReadonlySet<Socket>,
  cleanupProcessHandlers: () => void,
  logger: RuntimeLogger,
  exitWhenClosed: boolean,
): Shutdown {
  let shutdownPromise: Promise<void> | null = null;
  return (exitCode = 0): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async (): Promise<void> => {
      cleanupProcessHandlers();
      logger.info('正在优雅关闭服务…');

      // 发送 WebSocket 1001 后立即停止接入，HTTP 与 WS 并行等待现有连接关闭。
      const websocketClosed = closeWebSocketHandle(websocketHandle);
      const httpClosed = closeHttpServer(server, sockets);
      await websocketClosed;
      // 内置注册器也可以在 WebSocketServer 之外提供自定义清理方法。
      if (isObjectLike(websocketHandle)) {
        for (const methodName of ['dispose', 'shutdown']) {
          const method = getMethod(websocketHandle, methodName);
          if (!method) continue;
          try {
            const result = method.call(websocketHandle);
            if (isPromiseLike(result)) await result;
          } catch (error) {
            logger.warn(`模块 ${methodName} 清理失败：${errorMessage(error)}`);
          }
          break;
        }
      }
      await httpClosed;

      logger.info('服务已关闭');
      await logger.close();
      process.exitCode = exitCode;
      if (exitWhenClosed) process.exit(exitCode);
    })();
    return shutdownPromise;
  };
}
