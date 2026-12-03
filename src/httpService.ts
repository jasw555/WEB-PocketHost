/** HTTP 代理、静态目录边界和 SPA 回退策略。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalPathForComparison, isSameOrDescendant } from './shared/paths';
import type { Express, Request, Response, NextFunction } from 'express';
import type { RuntimeLogger } from './logger';
import type { PocketHostConfig } from './config';
import { isPlainObject, errorMessage } from './shared/values';

interface ProxyMiddleware {
  (request: Request, response: Response, next: NextFunction): unknown;
}

export interface ProxyFactory {
  (options: Readonly<Record<string, unknown>>): ProxyMiddleware;
}

/** 按路径段匹配：/api 命中 /api 和 /api/users，但不命中 /apiary。 */
export function pathMatchesContext(requestPath: string, context: string): boolean {
  if (context === '/') return true;
  return requestPath === context || requestPath.startsWith(`${context}/`);
}

function pathMatchesAnyContext(requestPath: string, contexts: readonly string[]): boolean {
  return contexts.some((context: string): boolean => pathMatchesContext(requestPath, context));
}

/** 完整消息日志绝不能位于 Express 可公开读取的静态目录中。 */
export function assertWebDirectoryDoesNotOverlapLogs(baseDir: string, webDir: string): void {
  const canonicalWebDirectory = canonicalPathForComparison(webDir);
  const canonicalLogDirectory = canonicalPathForComparison(path.join(baseDir, 'logs'));
  if (
    isSameOrDescendant(canonicalWebDirectory, canonicalLogDirectory)
    || isSameOrDescendant(canonicalLogDirectory, canonicalWebDirectory)
  ) {
    throw new Error('webDir 不能与运行日志目录 logs 重叠');
  }
}

/**
 * Express 的静态发送器会跟随子级符号链接。每次请求在进入 express.static 前
 * 都解析实际文件路径，阻止 `web/link -> ../logs` 或其他越出 webDir 的映射。
 */
export function registerStaticPathBoundary(
  app: Express,
  webDir: string,
  logger: RuntimeLogger,
): void {
  const canonicalWebDirectory = canonicalPathForComparison(webDir);
  app.use((request: Request, response: Response, next: NextFunction): void => {
    let pathname: string;
    try {
      // request.path 与 express.static 使用同一套 pathname 解析；WHATWG URL 会把
      // //link/file 的 link 当成主机名，导致守卫检查的路径与实际发送路径不同。
      pathname = decodeURIComponent(request.path).replace(/\\/g, '/');
    } catch (_error) {
      // 非法 URL 编码交给 Express/静态发送器按普通错误处理，不在守卫中猜测状态码。
      next();
      return;
    }
    const requestedPath = path.resolve(webDir, `.${pathname.startsWith('/') ? pathname : `/${pathname}`}`);
    // 先做纯字符串边界检查，避免编码后的 .. 越界；随后只对实际存在的目标执行
    // 一次 realpath。不存在的深层 URL 交给 express.static 返回 404，不能逐级同步
    // 探测父目录，否则超长请求会阻塞 Node.js 的单线程事件循环。
    if (!isSameOrDescendant(path.resolve(webDir), requestedPath)) {
      logger.warn(`已拒绝越出 webDir 的静态资源请求：${request.originalUrl || request.url}`);
      response.status(404).json({ error: 'Not Found' });
      return;
    }
    let canonicalRequestedPath: string;
    try {
      canonicalRequestedPath = fs.realpathSync.native(requestedPath);
    } catch (_error) {
      next();
      return;
    }
    if (isSameOrDescendant(canonicalWebDirectory, canonicalRequestedPath)) {
      next();
      return;
    }
    logger.warn(`已拒绝越出 webDir 的静态资源请求：${request.originalUrl || request.url}`);
    response.status(404).json({ error: 'Not Found' });
  });
}

function hasFileExtension(value: string): boolean {
  // 只观察最后一段，避免父路由中的点号误判；这是 SPA 回退的启发式过滤规则。
  const lastSegment = value.split('/').pop() || '';
  return lastSegment.includes('.') && !lastSegment.startsWith('.');
}

function getRequestPath(value: unknown): string {
  // 查询参数不参与代理和 SPA 排除规则匹配，原始请求 URL 仍原样交给代理。
  if (typeof value !== 'string') return '/';
  const queryIndex = value.indexOf('?');
  return queryIndex >= 0 ? value.slice(0, queryIndex) : value;
}

/**
 * 在应用根级注册 HTTP 代理以保留原始 URL。若使用 app.use(context, ...)，
 * Express 会移除 context 前缀，导致上游收到的路径与配置不一致。
 */
export function registerProxies(
  app: Express,
  config: PocketHostConfig,
  createProxyMiddleware: ProxyFactory,
  logger: RuntimeLogger,
): void {
  interface ProxyRegistration {
    readonly context: string;
    readonly proxy: ProxyMiddleware;
    readonly order: number;
  }

  const registrations: ProxyRegistration[] = [];
  let registrationOrder = 0;

  for (const [index, rule] of config.proxy.entries()) {
    const contexts = rule.contexts;
    const proxyOptions: Record<string, unknown> = { ...rule };
    delete proxyOptions.contexts;
    delete proxyOptions.context;
    proxyOptions.ws = false;
    // WebSocket Upgrade 由内置 Hub 管理，HTTP 代理规则不接管同一端口的 WS 连接。
    // 上游失联时使用有限超时，规则仍可按需覆盖默认值。
    if (proxyOptions.proxyTimeout === undefined) proxyOptions.proxyTimeout = 30000;
    if (proxyOptions.timeout === undefined) proxyOptions.timeout = 30000;

    const respondProxyError = (error: unknown, _request: unknown, response: Response): void => {
      logger.error(`代理 ${contexts.join(', ')} 转发失败：${errorMessage(error)}`);
      if (!response || response.headersSent || response.writableEnded) return;
      response.statusCode = 502;
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({ error: 'Bad Gateway', message: '代理目标暂时不可用' }));
    };

    const existingOn = isPlainObject(proxyOptions.on) ? proxyOptions.on : {};
    proxyOptions.on = { ...existingOn, error: respondProxyError };
    // v2 使用 onError，v3 使用 on.error；同时提供两者以兼容依赖升级。
    proxyOptions.onError = respondProxyError;

    let proxy: ProxyMiddleware;
    try {
      proxy = createProxyMiddleware(proxyOptions);
    } catch (error) {
      logger.error(`代理规则 ${index + 1} 创建失败，已跳过：${errorMessage(error)}`);
      continue;
    }

    for (const context of contexts) {
      registrations.push({ context, proxy, order: registrationOrder });
      registrationOrder += 1;
    }
    let safeTarget: string = rule.target;
    try {
      const parsedTarget = new URL(rule.target);
      safeTarget = `${parsedTarget.origin}${parsedTarget.pathname}`;
    } catch (_error) {
      safeTarget = '[invalid-target]';
    }
    logger.info(`已挂载代理：${contexts.join(', ')} -> ${safeTarget}`);
  }

  registrations.sort((left: ProxyRegistration, right: ProxyRegistration): number =>
    right.context.length - left.context.length || left.order - right.order,
  );
  // Express 按注册顺序匹配中间件。先挂载更长的 context，确保 /api/admin 不会
  // 被先声明的 /api 抢走；等长规则保持配置顺序，便于预测和排查。
  for (const registration of registrations) {
    app.use((request: Request, response: Response, next: NextFunction): void => {
      const requestPath = getRequestPath(request.url);
      if (!pathMatchesContext(requestPath, registration.context)) return next();
      registration.proxy(request, response, next);
    });
  }
}

/**
 * 在代理和静态中间件之后挂载 SPA 回退。明显的静态资源请求保持 404，
 * 避免脚本地址拼写错误时返回 index.html 并产生误导性的 MIME 错误。
 */
export function registerSpaFallback(
  app: Express,
  indexPath: string,
  excludedPrefixes: readonly string[],
  logger: RuntimeLogger,
): void {
  const webRoot = canonicalPathForComparison(path.dirname(indexPath));
  app.use(async (request: Request, response: Response, next: NextFunction): Promise<void> => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return next();
    const accept = typeof request.headers.accept === 'string' ? request.headers.accept : '';
    if (accept && !accept.includes('text/html') && !accept.includes('*/*')) return next();
    const requestPath = getRequestPath(request.path || request.url);
    if (pathMatchesAnyContext(requestPath, excludedPrefixes)) return next();
    if (hasFileExtension(requestPath) && !requestPath.toLowerCase().endsWith('.html')) return next();

    try {
      const entry = await fs.promises.realpath(indexPath);
      if (!isSameOrDescendant(webRoot, entry)) {
        response.sendStatus(403);
        return;
      }
      response.sendFile(entry, (error: Error | undefined): void => {
        if (error) next(error);
      });
    } catch (error: unknown) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return next();
      logger.warn(`读取 SPA 首页失败：${errorMessage(error)}`);
      next(error);
    }
  });
}
