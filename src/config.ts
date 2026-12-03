import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalPathForComparison, isSameOrDescendant } from './shared/paths';
import { isPlainObject, errorMessage } from './shared/values';

/** 规范化后的代理规则；未列出的字段保留给 http-proxy-middleware 使用。 */
export interface ProxyRule extends Record<string, unknown> {
  /** 保留配置的单路径/多路径表达形式，便于兼容代理选项。 */
  readonly context: string | string[];
  /** 内部匹配统一使用数组；每一项已按 URL pathname 规则规范化。 */
  readonly contexts: string[];
  readonly target: string;
  readonly changeOrigin: boolean;
}

/** 已通过顶层校验的配置；资源路径和 WebSocket 子配置在各自使用边界继续校验。 */
export interface PocketHostConfig extends Readonly<Record<string, unknown>> {
  /** 监听端口；0 由操作系统分配端口，主要用于隔离测试。 */
  readonly port: number;
  readonly host: string;
  readonly https: boolean;
  /** 保留 unknown：未启用的功能可以不使用这些字段，启用后再验证路径。 */
  readonly certPath: unknown;
  readonly keyPath: unknown;
  readonly webDir: unknown;
  readonly wsPath: string;
  readonly proxy: ProxyRule[];
  readonly enableWeb: boolean;
  readonly enableWebsocket: boolean;
  readonly spaFallbackExclude: string[];
  readonly websocket?: unknown;
}

/** 仅补全省略的字段，不会替代已提供但类型错误的配置值。 */
export const DEFAULT_CONFIG = Object.freeze({
  port: 8080,
  // 安全默认只监听本机；需要让 UE/局域网设备访问时显式改为 0.0.0.0。
  host: '127.0.0.1',
  https: false,
  certPath: './ssl/cert.pem',
  keyPath: './ssl/key.pem',
  webDir: './web',
  wsPath: '/ws',
  proxy: [],
  enableWeb: true,
  enableWebsocket: true,
  /** 额外禁止回退到 SPA 首页的路径；代理 context 与 wsPath 会在运行时自动加入。 */
  spaFallbackExclude: [],
});

const ALLOWED_CONFIG_FIELDS = new Set([
  ...Object.keys(DEFAULT_CONFIG),
  'websocket',
]);

/** WS 路径、代理前缀和 SPA 排除项都按 URL pathname 匹配。 */
export function normalizeRoutePath(value: unknown, fieldName = 'path'): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${fieldName} 必须是非空字符串`);
  }
  if (/[?#]/u.test(value)) {
    throw new Error(`${fieldName} 不能包含 query 或 hash`);
  }
  if (/[\u0000-\u001F\u007F]/u.test(value)) {
    throw new Error(`${fieldName} 不能包含控制字符`);
  }
  let routePath = value.trim().replace(/\\/g, '/');
  if (!routePath.startsWith('/')) routePath = `/${routePath}`;
  routePath = routePath.replace(/\/{2,}/g, '/');
  if (routePath.length > 1) routePath = routePath.replace(/\/+$/, '');
  const hasDotSegment = routePath.split('/').some((segment: string): boolean => {
    try {
      const decodedSegment = decodeURIComponent(segment);
      return decodedSegment === '.' || decodedSegment === '..';
    } catch (_error) {
      return segment === '.' || segment === '..';
    }
  });
  if (hasDotSegment) {
    throw new Error(`${fieldName} 不能包含 . 或 .. 路径片段`);
  }
  // WebSocket 客户端会在 HTTP Upgrade 前编码空格和非 ASCII 字符；保存线上
  // 实际使用的规范 pathname，确保 wsPath、代理和 SPA 排除规则使用同一语义。
  return new URL(routePath, 'http://pockethost.invalid').pathname || '/';
}

/**
 * 解析配置中的文件系统路径。相对路径始终基于部署目录，而非当前工作目录；
 * 同时禁止越出部署目录，避免误读系统文件。
 */
export function resolveConfiguredPath(baseDir: string, value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${fieldName} 必须是非空字符串`);
  }
  const trimmedValue = value.trim();
  if (trimmedValue.includes('\0') || path.isAbsolute(trimmedValue) || path.win32.isAbsolute(trimmedValue)) {
    throw new Error(`${fieldName} 必须使用部署目录下的相对路径：${value}`);
  }
  const resolvedPath = path.resolve(baseDir, trimmedValue);
  if (!isSameOrDescendant(baseDir, resolvedPath)) {
    throw new Error(`${fieldName} 不能通过相对路径指向部署目录之外：${value}`);
  }
  if (!isSameOrDescendant(canonicalPathForComparison(baseDir), canonicalPathForComparison(resolvedPath))) {
    throw new Error(`${fieldName} 不能通过符号链接指向部署目录之外：${value}`);
  }
  return resolvedPath;
}

/** 检查顶层配置并保留代理中间件的扩展选项。 */
export function validateConfig(rawConfig: unknown): PocketHostConfig {
  if (!isPlainObject(rawConfig)) throw new Error('config.json 顶层必须是 JSON 对象');
  for (const removedField of ['serverModule', 'enableServer']) {
    if (Object.hasOwn(rawConfig, removedField)) {
      throw new Error(`${removedField} 已移除：PocketHost 不再提供内置 API，请删除该配置项`);
    }
  }
  if (Object.hasOwn(rawConfig, 'websocketModule')) {
    throw new Error('websocketModule 已移除：WebSocket 模块已内置，请删除该配置项');
  }
  for (const field of Object.keys(rawConfig)) {
    if (!ALLOWED_CONFIG_FIELDS.has(field)) {
      throw new Error(`config.json 包含不支持的配置项：${field}`);
    }
  }

  const config: Record<string, unknown> = { ...DEFAULT_CONFIG, ...rawConfig };

  // 校验分为监听参数、服务开关、资源路径、路由和代理规则；任何一步失败都阻止启动。

  if (
    typeof config.port !== 'number'
    || !Number.isInteger(config.port)
    || config.port < 0
    || config.port > 65535
  ) {
    throw new Error('port 必须是 0 到 65535 之间的整数（0 表示随机端口）');
  }
  if (typeof config.host !== 'string' || !config.host.trim()) {
    throw new Error('host 必须是非空字符串');
  }
  const host = config.host.trim();
  for (const field of ['https', 'enableWeb', 'enableWebsocket']) {
    if (typeof config[field] !== 'boolean') throw new Error(`${field} 必须是 boolean`);
  }
  const httpsEnabled = config.https;
  const webEnabled = config.enableWeb;
  const websocketEnabled = config.enableWebsocket;
  if (
    typeof httpsEnabled !== 'boolean'
    || typeof webEnabled !== 'boolean'
    || typeof websocketEnabled !== 'boolean'
  ) {
    throw new Error('服务开关必须是 boolean');
  }

  if (
    (webEnabled || (config.webDir !== null && config.webDir !== undefined))
    && (typeof config.webDir !== 'string' || !config.webDir.trim())
  ) {
    throw new Error('webDir 必须是非空字符串');
  }
  if (httpsEnabled) {
    for (const field of ['certPath', 'keyPath']) {
      if (typeof config[field] !== 'string' || !config[field].trim()) {
        throw new Error(`${field} 在 HTTPS 模式下必须是非空字符串`);
      }
    }
  }
  const wsPath = normalizeRoutePath(config.wsPath, 'wsPath');
  if (wsPath === '/') throw new Error('wsPath 不能使用根路径 /');

  if (!Array.isArray(config.spaFallbackExclude)) {
    throw new Error('spaFallbackExclude 必须是字符串数组');
  }
  const spaFallbackExclude = config.spaFallbackExclude.map((value: unknown, index: number): string =>
    normalizeRoutePath(value, `spaFallbackExclude[${index}]`),
  );

  if (!Array.isArray(config.proxy)) throw new Error('proxy 必须是数组');
  const proxy = config.proxy.map((rule: unknown, index: number): ProxyRule => {
    if (!isPlainObject(rule)) throw new Error(`proxy[${index}] 必须是对象`);

    const contextValue = rule.context;
    const contexts = Array.isArray(contextValue) ? contextValue : [contextValue];
    if (contexts.length === 0) throw new Error(`proxy[${index}].context 不能为空`);
    const normalizedContexts = contexts.map((value: unknown, contextIndex: number): string =>
      normalizeRoutePath(value, `proxy[${index}].context[${contextIndex}]`),
    );
    if (typeof rule.target !== 'string' || !rule.target.trim()) {
      throw new Error(`proxy[${index}].target 必须是非空字符串`);
    }
    let targetUrl: URL;
    try {
      targetUrl = new URL(rule.target);
    } catch (_error) {
      throw new Error(`proxy[${index}].target 不是有效 URL`);
    }
    if (!['http:', 'https:'].includes(targetUrl.protocol)) {
      throw new Error(`proxy[${index}].target 仅支持 http/https`);
    }
    if (targetUrl.username || targetUrl.password) {
      throw new Error(`proxy[${index}].target 不能包含用户名或密码`);
    }
    if (rule.changeOrigin !== undefined && typeof rule.changeOrigin !== 'boolean') {
      throw new Error(`proxy[${index}].changeOrigin 必须是 boolean`);
    }

    return {
      ...rule,
      context: normalizedContexts.length === 1 ? normalizedContexts[0] : normalizedContexts,
      contexts: normalizedContexts,
      target: rule.target.trim(),
      changeOrigin: rule.changeOrigin ?? true,
    };
  });

  const seenContexts = new Set<string>();
  // 同一路径只能对应一条规则；父子路径可并存，由 HTTP 模块按最长前缀优先匹配。
  for (const rule of proxy) {
    for (const context of rule.contexts) {
      if (seenContexts.has(context)) throw new Error(`proxy.context 重复：${context}`);
      seenContexts.add(context);
    }
  }

  return {
    port: config.port,
    host,
    https: httpsEnabled,
    certPath: config.certPath,
    keyPath: config.keyPath,
    webDir: config.webDir,
    wsPath,
    proxy,
    enableWeb: webEnabled,
    enableWebsocket: websocketEnabled,
    spaFallbackExclude,
    ...(Object.hasOwn(rawConfig, 'websocket') ? { websocket: rawConfig.websocket } : {}),
  };
}

/** 从部署目录读取配置。 */
export function readConfig(baseDir: string): PocketHostConfig {
  const configPath = path.join(baseDir, 'config.json');
  let text: string;
  try {
    // JSON.parse 不接受 UTF-8 BOM；Windows 上部分编辑器会自动写入它。
    text = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/u, '');
  } catch (error) {
    throw new Error(`无法读取配置文件 ${configPath}：${errorMessage(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`config.json 格式错误：${errorMessage(error)}`);
  }
  const config = validateConfig(parsed);
  if (config.https && config.enableWeb) {
    const web = resolveConfiguredPath(baseDir, config.webDir, 'webDir');
    const key = resolveConfiguredPath(baseDir, config.keyPath, 'keyPath');
    if (isSameOrDescendant(canonicalPathForComparison(web), canonicalPathForComparison(key))) {
      throw new Error('keyPath 必须位于公开静态目录之外');
    }
  }
  return config;
}
