/** 在一个 HTTP(S) 端口上装配代理、静态文件和 WebSocket 服务。 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { Socket } from 'node:net';
import * as path from 'node:path';
import type { Express, NextFunction, Request, Response } from 'express';
import { createRuntimeLogger, printStartupBanner, writeConsoleError, type RuntimeLogger } from './logger';
import { readConfig, resolveConfiguredPath, type PocketHostConfig, type ProxyRule } from './config';
import { assertWebDirectoryDoesNotOverlapLogs, registerStaticPathBoundary, registerProxies, registerSpaFallback, type ProxyFactory } from './httpService';
import { createShutdown, type Shutdown } from './lifecycle';
import { isObjectLike, isPlainObject, isPromiseLike, errorMessage } from './shared/values';
export { DEFAULT_CONFIG, validateConfig, readConfig, normalizeRoutePath, type PocketHostConfig, type ProxyRule } from './config';
export { pathMatchesContext } from './httpService';
export type { Shutdown } from './lifecycle';

type ExpressRuntime = typeof import('express');
type HttpServer = http.Server | https.Server;

interface WebSocketRuntime {
  readonly OPEN: number;
  readonly WebSocketServer: typeof import('ws').WebSocketServer;
}

interface LauncherDependencies {
  readonly express: ExpressRuntime;
  readonly WebSocket: WebSocketRuntime;
  readonly createProxyMiddleware: ProxyFactory;
}

/** 启动器提供给内置 WS 模块的依赖，确保配置、日志和底层运行时来自同一实例。 */
export interface WebSocketModuleOptions {
  readonly wsPath: string;
  readonly config: PocketHostConfig;
  readonly WebSocket: WebSocketRuntime;
  readonly logger: RuntimeLogger;
}

/** 业务注册边界：只依赖注册函数的约定，不在启动器中硬编码 WS 路由实现。 */
export interface InternalModules {
  readonly registerWebsocket: (
    server: HttpServer,
    options: WebSocketModuleOptions,
  ) => unknown;
}

/** 成功监听后返回；集成调用应使用 shutdown 释放资源，不要只关闭 server。 */
export interface LauncherResult {
  readonly app: Express;
  readonly server: HttpServer;
  readonly config: PocketHostConfig;
  readonly baseDir: string;
  readonly shutdown: Shutdown;
}

/** SEA 使用可执行文件目录，开发入口从项目目录读取配置。POCKETHOST_BASE_DIR 可显式覆盖。 */
function hasPkgRuntime(): boolean {
  return 'pkg' in process && Boolean(Reflect.get(process, 'pkg'));
}

function isSeaRuntime(): boolean {
  if (process.versions && process.versions.sea) return true;
  try {
    const sea: unknown = require('node:sea');
    if (isObjectLike(sea)) {
      const isSea = Reflect.get(sea, 'isSea');
      if (typeof isSea === 'function') return Boolean(isSea.call(sea));
    }
  } catch (_error) {
    // 较旧的 Node.js 版本可能不提供 node:sea。
  }
  return hasPkgRuntime();
}

/** 定位配置和资源根目录，不依赖用户从哪个命令行工作目录启动程序。 */
export function getBaseDir(): string {
  const override = process.env.POCKETHOST_BASE_DIR;
  if (override && override.trim()) return path.resolve(override);

  const executableDir = path.dirname(process.execPath);
  if (isSeaRuntime() || hasPkgRuntime()) return executableDir;

  const executableName = path.basename(process.execPath).toLowerCase();
  const isPlainNode = executableName === 'node' || executableName === 'node.exe' || executableName === 'nodejs';
  if (isPlainNode && typeof __dirname === 'string') {
    // launcher.ts 位于 src/，ncc 的本地输出位于 dist/；两者的父目录
    // 都是包含 config.json 的项目根目录。
    return path.resolve(__dirname, '..');
  }

  // 其他 JavaScript 运行时采用保守回退。
  return executableDir;
}

/** ncc 和 SEA 会改写 CommonJS 入口信息。 */
export function isCliExecution(): boolean {
  if (isSeaRuntime() || hasPkgRuntime()) return true;
  if (typeof process.argv[1] !== 'string' || typeof __filename !== 'string') return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  } catch (_error) {
    return false;
  }
}

function isExpressRuntime(value: unknown): value is ExpressRuntime {
  return typeof value === 'function';
}

function isWebSocketRuntime(value: unknown): value is WebSocketRuntime {
  return (
    typeof value === 'function'
    && typeof Reflect.get(value, 'OPEN') === 'number'
    && typeof Reflect.get(value, 'WebSocketServer') === 'function'
  );
}

function isProxyFactory(value: unknown): value is ProxyFactory {
  return typeof value === 'function';
}

/**
 * 兼容 http-proxy-middleware 的主要导出形式：v2 直接导出函数，v3 使用命名导出。
 */
function loadDependencies(): LauncherDependencies {
  try {
    const expressModule: unknown = require('express');
    const wsModule: unknown = require('ws');
    const proxyModule: unknown = require('http-proxy-middleware');
    const namedProxyFactory = isObjectLike(proxyModule)
      ? Reflect.get(proxyModule, 'createProxyMiddleware')
      : undefined;
    const defaultProxyFactory = isObjectLike(proxyModule)
      ? Reflect.get(proxyModule, 'default')
      : undefined;
    const proxyFactory: unknown = typeof namedProxyFactory === 'function'
      ? namedProxyFactory
      : (typeof proxyModule === 'function' ? proxyModule : defaultProxyFactory);

    if (!isExpressRuntime(expressModule)) throw new Error('express 导出异常');
    if (!isWebSocketRuntime(wsModule)) throw new Error('ws 导出异常');
    if (!isProxyFactory(proxyFactory)) throw new Error('http-proxy-middleware 导出异常');
    return {
      express: expressModule,
      WebSocket: wsModule,
      createProxyMiddleware: proxyFactory,
    };
  } catch (error) {
    throw new Error(`运行依赖加载失败，请先执行 npm install：${errorMessage(error)}`);
  }
}

function formatHostAndPort(host: string, port: number): string {
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

/** 启动服务并返回 shutdown 句柄。 */
export async function main(internalModules: InternalModules): Promise<LauncherResult> {
  const baseDir = getBaseDir();
  let logger: RuntimeLogger;
  try {
    logger = createRuntimeLogger(baseDir);
  } catch (error) {
    writeConsoleError(`日志初始化失败：${errorMessage(error)}`);
    process.exitCode = 1;
    if (isCliExecution()) process.exit(1);
    throw error;
  }

  let shutdown: Shutdown = async (_exitCode = 0): Promise<void> => {};
  // 完整关闭函数依赖后面创建的 Server；在它就绪之前，失败分支只关闭日志。
  let shutdownReady = false;
  try {
    if (!isPlainObject(internalModules)) throw new Error('内置模块注册器缺失');
    if (typeof internalModules.registerWebsocket !== 'function') throw new Error('内置 WebSocket 注册器无效');

    const config = readConfig(baseDir);
    const dependencies = loadDependencies();

    const express = dependencies.express;
    const app = express();
    // 不向外泄露实现框架版本，减少无意义的服务指纹信息。
    app.disable('x-powered-by');

    const webDir = config.enableWeb ? resolveConfiguredPath(baseDir, config.webDir, 'webDir') : null;
    if (webDir !== null) assertWebDirectoryDoesNotOverlapLogs(baseDir, webDir);
    const indexPath = webDir ? path.join(webDir, 'index.html') : null;
    app.locals.pockethost = { baseDir, config };
    app.set('trust proxy', false);

    // 代理先于静态文件与 SPA fallback，确保命中的请求保持原始流并直接交给上游。
    registerProxies(app, config, dependencies.createProxyMiddleware, logger);

    const spaExcludedPrefixes = [
      ...config.spaFallbackExclude,
      ...config.proxy.flatMap((rule: ProxyRule): string[] => rule.contexts),
      config.wsPath,
    ];

    if (config.enableWeb) {
      if (webDir === null || indexPath === null) throw new Error('Web 静态目录初始化失败');
      try {
        if (!fs.existsSync(webDir)) logger.warn(`静态目录不存在：${webDir}`);
      } catch (error) {
        logger.warn(`检查静态目录失败：${webDir}（${errorMessage(error)}）`);
      }
      registerStaticPathBoundary(app, webDir, logger);
      app.use(express.static(webDir, { fallthrough: true, redirect: false, index: false }));
      registerSpaFallback(app, indexPath, spaExcludedPrefixes, logger);
    } else {
      logger.warn('Web 模块已通过 enableWeb=false 禁用');
    }

    // 最后统一处理 404 和中间件异常；404 位于 SPA 回退之后，不影响前端路由。
    app.use((_request: Request, response: Response): void => {
      response.status(404).json({ error: 'Not Found' });
    });
    app.use((error: unknown, request: Request, response: Response, next: NextFunction): void => {
      logger.error(`HTTP ${request.method} ${request.originalUrl || request.url} 处理失败：${errorMessage(error)}`);
      if (response.headersSent) {
        next(error);
        return;
      }
      const errorStatus = isObjectLike(error)
        ? Reflect.get(error, 'status') ?? Reflect.get(error, 'statusCode')
        : undefined;
      const status = typeof errorStatus === 'number'
        && Number.isInteger(errorStatus)
        && errorStatus >= 400
        && errorStatus <= 499
        ? errorStatus
        : 500;
      // 仅透传框架产生的可信 4xx 状态；未知异常统一收敛为 500，且不回显内部错误。
      response.status(status).json({ error: http.STATUS_CODES[status] || 'Request Error' });
    });

    let tlsOptions: https.ServerOptions | undefined;
    if (config.https) {
      const certPath = resolveConfiguredPath(baseDir, config.certPath, 'certPath');
      const keyPath = resolveConfiguredPath(baseDir, config.keyPath, 'keyPath');
      try {
        tlsOptions = { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
      } catch (error) {
        const message = `HTTPS 证书或私钥读取失败（cert=${certPath}, key=${keyPath}）：${errorMessage(error)}`;
        throw new Error(message);
      }
    }

    let server: HttpServer;
    if (config.https) {
      if (!tlsOptions) throw new Error('HTTPS 初始化参数缺失');
      server = https.createServer(tlsOptions, app);
    } else {
      server = http.createServer(app);
    }
    server.requestTimeout = 120000;
    server.headersTimeout = 65000;
    server.keepAliveTimeout = 5000;
    const sockets = new Set<Socket>();
    // Node 的 server.close() 不保证及时结束已有 keep-alive 连接，显式跟踪用于退出兜底。
    server.on('connection', (socket: Socket): void => {
      sockets.add(socket);
      socket.on('close', (): void => {
        sockets.delete(socket);
      });
    });

    let websocketHandle: unknown = null;
    if (config.enableWebsocket) {
      try {
        websocketHandle = internalModules.registerWebsocket(server, {
          wsPath: config.wsPath,
          config,
          WebSocket: dependencies.WebSocket,
          logger,
        });
        if (isPromiseLike(websocketHandle)) websocketHandle = await websocketHandle;
      } catch (error) {
        // WS 配置或注册失败时，HTTP 静态服务与代理仍可启动。
        logger.error(`WebSocket 模块注册失败，HTTP 服务仍将启动：${errorMessage(error)}`);
      }
    } else {
      logger.warn('WebSocket 模块已通过 enableWebsocket=false 禁用');
    }

    // 所有致命来源汇聚到同一个幂等 shutdown，确保模块句柄、连接和监听器按同序清理。
    const handleFatal = (error: unknown, source: string): void => {
      logger.error(`${source}：${errorMessage(error)}`);
      void shutdown(1);
    };
    const onUncaughtException = (error: Error): void => handleFatal(error, '未捕获异常');
    const onUnhandledRejection = (reason: unknown): void => handleFatal(reason, '未处理的 Promise 拒绝');
    const onSignal = (): void => { void shutdown(0); };
    process.once('uncaughtException', onUncaughtException);
    process.once('unhandledRejection', onUnhandledRejection);
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    if (process.platform === 'win32') process.once('SIGBREAK', onSignal);
    const cleanupProcessHandlers = (): void => {
      // 测试或嵌入式调用可以多次启动/停止，必须移除本次注册的进程级监听器。
      process.removeListener('uncaughtException', onUncaughtException);
      process.removeListener('unhandledRejection', onUnhandledRejection);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      if (process.platform === 'win32') process.removeListener('SIGBREAK', onSignal);
    };

    shutdown = createShutdown(
      server,
      websocketHandle,
      sockets,
      cleanupProcessHandlers,
      logger,
      isCliExecution(),
    );
    shutdownReady = true;

    let listening = false;
    // 监听前的 error 使启动 Promise 失败；监听后的 error 走统一关闭流程。
    const runtimeServerError = (error: Error): void => {
      if (!listening) return;
      logger.error(`服务运行时错误：${errorMessage(error)}`);
      void shutdown(1);
    };
    server.on('error', runtimeServerError);

    await new Promise<void>((resolve: () => void, reject: (reason?: unknown) => void): void => {
      const onError = (error: Error): void => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        listening = true;
        server.removeListener('error', onError);
        const boundAddress = server.address();
        const tcpAddress = typeof boundAddress === 'string' ? null : boundAddress;
        const listenHost = tcpAddress?.address ?? config.host;
        const actualPort = tcpAddress?.port ?? config.port;
        // 通配地址使用同一地址族的本机回环地址作为访问入口。
        let accessHost = listenHost;
        if (listenHost === '0.0.0.0') accessHost = '127.0.0.1';
        if (listenHost === '::') accessHost = '::1';
        const accessAddress = formatHostAndPort(accessHost, actualPort);
        const listenAddress = formatHostAndPort(listenHost, actualPort);
        const protocol = config.https ? 'https' : 'http';
        logger.success(`Web 服务已启动：${protocol}://${accessAddress}（监听 ${listenAddress}）`);
        if (config.enableWebsocket && websocketHandle) {
          const websocketProtocol = config.https ? 'wss' : 'ws';
          logger.success(`WebSocket 服务已启动：${websocketProtocol}://${accessAddress}${config.wsPath}`);
        }
        logger.success(`运行日志：${path.join(baseDir, 'logs')}`);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({ port: config.port, host: config.host });
    });

    return { app, server, config, baseDir, shutdown };
  } catch (error) {
    logger.error(`服务启动失败：${errorMessage(error)}`);
    if (shutdownReady) {
      await shutdown(1);
    } else {
      await logger.close();
      process.exitCode = 1;
      if (isCliExecution()) process.exit(1);
    }
    throw error;
  }
}

/** 统一的 CLI 启动入口，由 src/index.ts 注入内置业务模块后调用。 */
export function runCli(internalModules: InternalModules): void {
  printStartupBanner();
  void main(internalModules).catch((_error: unknown): void => {
    process.exitCode = 1;
  });
}
