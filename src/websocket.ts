/** role 和 group 是连接声明的收件人标签。每个连接以独立 ID 注册。 */
import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type { RawData, WebSocket, WebSocketServer } from 'ws';
import { createConsoleRuntimeLogger, type RuntimeLogger } from './logger';

export interface WebSocketConfig {
  /** 定期检查连接并发送 ping 的间隔，单位毫秒。 */
  readonly heartbeatInterval: number;
  /** 一次 ping 后等待 pong 或业务消息的最长时间，单位毫秒。 */
  readonly heartbeatTimeout: number;
  /** 允许接收的单条消息最大字节数，由 ws 在收包阶段限制。 */
  readonly maxPayload: number;
  /** 发送前检查的待发送缓存上限；超过后终止慢连接，单位字节。 */
  readonly maxBufferedAmount: number;
}

interface WebSocketRuntime {
  readonly OPEN: number;
  readonly WebSocketServer: typeof WebSocketServer;
}

export interface WebSocketModuleOptions {
  readonly wsPath?: string;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly WebSocket?: WebSocketRuntime;
  readonly logger?: RuntimeLogger;
}

interface ClientRecord {
  /** 每个物理连接独有的内部标识；role/group 可能重复，不能用作注册表键。 */
  readonly id: string;
  readonly ws: WebSocket;
  readonly ip: string;
  readonly role: string;
  readonly group: string;
  /** 每次收到 pong/业务消息都会递增，用于让旧心跳回调失效。 */
  heartbeatGeneration: number;
  /** 单连接最多保留一个等待 pong 的超时任务。 */
  heartbeatTimer: NodeJS.Timeout | undefined;
}

/** 消息中的目标筛选条件；缺省条件不筛选，role/group 同时出现时必须同时匹配。 */
interface MessageRoute {
  readonly role: string | undefined;
  readonly group: string | undefined;
  readonly excludeSelf: boolean;
}

interface ParsedTextMessage {
  readonly valid: boolean;
  readonly payload: string;
  readonly logAsJson: boolean;
  readonly route: MessageRoute;
  readonly error?: string;
}

type RouteStringResult =
  | { readonly valid: true; readonly value: string | undefined }
  | { readonly valid: false; readonly error: string };

export const DEFAULT_WEBSOCKET_CONFIG: Readonly<WebSocketConfig> = Object.freeze({
  heartbeatInterval: 30_000,
  heartbeatTimeout: 10_000,
  maxPayload: 16_777_216,
  maxBufferedAmount: 8_388_608,
});

const MAX_PAYLOAD = 16_777_216;
const MAX_BUFFERED_AMOUNT = 104_857_600;
// Node.js 超过该值会把定时器延迟收缩为 1ms，因此配置阶段必须提前拒绝。
const MAX_TIMER_DELAY = 2_147_483_647;
const EMPTY_ROUTE: MessageRoute = {
  role: undefined,
  group: undefined,
  excludeSelf: false,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isWebSocketRuntime(value: unknown): value is WebSocketRuntime {
  return (
    typeof value === 'function' &&
    typeof Reflect.get(value, 'OPEN') === 'number' &&
    typeof Reflect.get(value, 'WebSocketServer') === 'function'
  );
}

/** 独立使用时才加载 ws，启动器可传入自己的实例。 */
function resolveWebSocketRuntime(injected: WebSocketRuntime | undefined): WebSocketRuntime {
  if (injected) return injected;

  const loaded: unknown = require('ws');
  if (!isWebSocketRuntime(loaded)) throw new Error('ws 导出异常');
  return loaded;
}

function readPositiveInteger(
  value: unknown,
  fieldName: string,
  maximum: number | undefined,
): number {
  if (!Number.isInteger(value) || Number(value) <= 0) {
    throw new Error(`${fieldName} 必须是正整数`);
  }

  const numberValue = Number(value);
  if (maximum !== undefined && numberValue > maximum) {
    throw new Error(`${fieldName} 不能大于 ${maximum}`);
  }
  return numberValue;
}

/** 补全心跳和容量设置，并检查 Node 定时器的取值范围。 */
export function readWebsocketConfig(rawConfig: unknown): WebSocketConfig {
  if (rawConfig === undefined) return { ...DEFAULT_WEBSOCKET_CONFIG };
  if (!isPlainObject(rawConfig)) throw new Error('config.websocket 必须是对象');

  const allowedFields = new Set(Object.keys(DEFAULT_WEBSOCKET_CONFIG));
  for (const field of Object.keys(rawConfig)) {
    if (!allowedFields.has(field)) {
      throw new Error(`config.websocket.${field} 是不支持的配置项`);
    }
  }

  const config: Record<string, unknown> = { ...DEFAULT_WEBSOCKET_CONFIG, ...rawConfig };
  return {
    heartbeatInterval: readPositiveInteger(
      config.heartbeatInterval,
      'config.websocket.heartbeatInterval',
      MAX_TIMER_DELAY,
    ),
    heartbeatTimeout: readPositiveInteger(
      config.heartbeatTimeout,
      'config.websocket.heartbeatTimeout',
      MAX_TIMER_DELAY,
    ),
    maxPayload: readPositiveInteger(
      config.maxPayload,
      'config.websocket.maxPayload',
      MAX_PAYLOAD,
    ),
    maxBufferedAmount: readPositiveInteger(
      config.maxBufferedAmount,
      'config.websocket.maxBufferedAmount',
      MAX_BUFFERED_AMOUNT,
    ),
  };
}

/** 缓存恰好等于上限仍允许本次发送；只有严格超限才终止连接。 */
export function isBackpressureExceeded(bufferedAmount: number, limit: number): boolean {
  return bufferedAmount > limit;
}

/** 断开原因允许为空，补充稳定占位文本以便日志检索，不改写关闭状态码。 */
export function normalizeCloseReason(reason: string): string {
  return reason || 'not_provided';
}

function parseConnectionIdentity(
  requestUrl: string | undefined,
  logger: RuntimeLogger,
): { role: string; group: string } {
  // 身份在握手时固定到连接记录；空值回退而不是拒绝连接，以兼容普通 WS 客户端。
  try {
    const url = new URL(requestUrl || '/', 'ws://localhost');
    return {
      role: url.searchParams.get('role')?.trim() || 'Anonymous',
      group: url.searchParams.get('group')?.trim() || 'default',
    };
  } catch (error) {
    logger.websocketEvent('warn', 'invalid_connection_url', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { role: 'Anonymous', group: 'default' };
  }
}

/** 区分“未指定条件”和“指定了非法条件”，非法条件不能退化为无条件广播。 */
function readRouteString(
  message: Record<string, unknown>,
  field: 'role' | 'group',
): RouteStringResult {
  if (!Object.hasOwn(message, field)) return { valid: true, value: undefined };

  const value = message[field];
  if (typeof value !== 'string' || !value.trim()) {
    return { valid: false, error: `${field} must be a non-empty string when present` };
  }
  return { valid: true, value: value.trim() };
}

function invalidRoute(error: string, payload: string): ParsedTextMessage {
  return { valid: false, payload, logAsJson: true, route: EMPTY_ROUTE, error };
}

/**
 * 文本协议入口：普通文本原样广播，JSON 压缩成单行后转发。
 * 只有 JSON 对象解释 role/group/excludeSelf，且这些字段仍保留在转发正文中；
 * 它们描述收件人，不会更改发送连接在握手阶段确定的身份。
 */
function parseTextMessage(rawText: string): ParsedTextMessage {
  let value: unknown;
  try {
    value = JSON.parse(rawText);
  } catch {
    return { valid: true, payload: rawText, logAsJson: false, route: EMPTY_ROUTE };
  }

  const payload = JSON.stringify(value) ?? rawText;
  // 只有 JSON 对象具有路由语义；数组和标量仍作为普通业务数据全局转发。
  if (!isPlainObject(value)) {
    return { valid: true, payload, logAsJson: true, route: EMPTY_ROUTE };
  }

  const role = readRouteString(value, 'role');
  if (!role.valid) return invalidRoute(role.error, payload);
  const group = readRouteString(value, 'group');
  if (!group.valid) return invalidRoute(group.error, payload);

  const excludeSelf = value.excludeSelf;
  if (excludeSelf !== undefined && typeof excludeSelf !== 'boolean') {
    return invalidRoute('excludeSelf must be a boolean when present', payload);
  }

  return {
    valid: true,
    payload,
    logAsJson: true,
    route: {
      role: role.value,
      group: group.value,
      excludeSelf: excludeSelf === true,
    },
  };
}

/** ws 的 RawData 可能是 Buffer、ArrayBuffer 或分片数组，统一后再做文本/二进制处理。 */
function toBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data);
}

/** 在现有 HTTP(S) 服务上注册消息路由。 */
export function registerWebsocket(
  server: HttpServer | HttpsServer,
  options: WebSocketModuleOptions = {},
): WebSocketServer {
  const WebSocketRuntime = resolveWebSocketRuntime(options.WebSocket);
  const ownsLogger = options.logger === undefined;
  // 只关闭本模块自行创建的日志器；注入的共享日志器由启动器统一关闭。
  const logger = options.logger ?? createConsoleRuntimeLogger();
  const rootConfig = isPlainObject(options.config) ? options.config : {};
  const config = readWebsocketConfig(rootConfig.websocket);
  // 注册表仅存在于进程内，不通过 HTTP 暴露客户端清单或连接身份。
  const clients = new Map<string, ClientRecord>();
  let closing = false;

  const wss = new WebSocketRuntime.WebSocketServer({
    server,
    path: options.wsPath || '/ws',
    maxPayload: config.maxPayload,
  });

  function clearClientHeartbeat(client: ClientRecord): void {
    if (client.heartbeatTimer) clearTimeout(client.heartbeatTimer);
    client.heartbeatTimer = undefined;
  }

  function markClientActive(client: ClientRecord): void {
    // 普通业务消息同样证明连接存活，不必强制等待后续 pong 才取消本轮超时。
    client.heartbeatGeneration += 1;
    clearClientHeartbeat(client);
  }

  /** 返回值表示本次是否提交发送；实际异步发送失败仍通过回调记录。 */
  function sendPayload(
    target: ClientRecord,
    payload: Buffer | string,
    isBinary: boolean,
  ): boolean {
    // 每个目标单独隔离。一个慢连接或 ws.send/terminate 异常不能中断整次广播。
    try {
      if (target.ws.readyState !== WebSocketRuntime.OPEN) return false;
      const bufferedAmount = target.ws.bufferedAmount;
      if (isBackpressureExceeded(bufferedAmount, config.maxBufferedAmount)) {
        // 继续向慢客户端排队只会扩大内存占用；主动终止后由 close 事件清理注册表。
        logger.websocketEvent('warn', 'backpressure_limit', {
          clientId: target.id.slice(0, 8),
          bufferedAmount,
          limit: config.maxBufferedAmount,
        });
        target.ws.terminate();
        return false;
      }

      target.ws.send(payload, { binary: isBinary }, (error) => {
        if (!error) return;
        logger.websocketEvent('error', 'send_failed', {
          clientId: target.id.slice(0, 8),
          error: error.message,
        });
      });
      return true;
    } catch (error) {
      logger.websocketEvent('error', 'send_failed', {
        clientId: target.id.slice(0, 8),
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  function broadcastPayload(
    sender: ClientRecord,
    payload: Buffer | string,
    isBinary: boolean,
    route: MessageRoute,
  ): void {
    // role 与 group 同时存在时采用 AND 匹配；均缺失时默认包含发送者的全局广播。
    for (const target of clients.values()) {
      if (route.excludeSelf && target.id === sender.id) continue;
      if (route.role && target.role !== route.role) continue;
      if (route.group && target.group !== route.group) continue;
      sendPayload(target, payload, isBinary);
    }
  }

  /** 每条消息先更新活跃状态，再记录入站日志、验证路由、逐个目标发送。 */
  function handleMessage(sender: ClientRecord, data: RawData, isBinary: boolean): void {
    markClientActive(sender);

    try {
      if (isBinary) {
        // 二进制不解析路由字段，也不打印原始字节；按全局广播转发并仅记录长度。
        const binaryPayload = toBuffer(data);
        logger.websocketMessage(
          sender.id.slice(0, 8),
          sender.role,
          sender.group,
          `[BINARY bytes=${binaryPayload.byteLength}]`,
        );
        broadcastPayload(sender, binaryPayload, true, EMPTY_ROUTE);
        return;
      }

      const rawText = toBuffer(data).toString('utf8');
      const parsed = parseTextMessage(rawText);
      // 正文只按入站消息记录一次，不随目标数量重复。合法 JSON 复用转发所需的
      // 紧凑 payload，普通文本才保留原文并由 logger 转义控制字符。
      logger.websocketMessage(
        sender.id.slice(0, 8),
        sender.role,
        sender.group,
        parsed.payload,
        parsed.logAsJson ? 'json' : 'text',
      );
      if (!parsed.valid) {
        // 保留路由字段类型非法时整条丢弃，防止错误输入退化成意外的全局广播。
        logger.websocketEvent('warn', 'message_rejected', {
          clientId: sender.id.slice(0, 8),
          bytes: Buffer.byteLength(rawText),
          reason: parsed.error || 'invalid_route',
        });
        return;
      }
      broadcastPayload(sender, parsed.payload, false, parsed.route);
    } catch (error) {
      logger.websocketEvent('error', 'message_failed', {
        clientId: sender.id.slice(0, 8),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 一个扫描定时器服务所有连接；每个连接最多有一个等待回应的超时定时器。
  const heartbeatIntervalTimer = setInterval(() => {
    for (const client of clients.values()) {
      try {
        if (client.ws.readyState !== WebSocketRuntime.OPEN || client.heartbeatTimer) continue;

        // generation 与定时器对象共同标识一次 ping。即使 clearTimeout 与已经进入
        // 事件队列的旧回调发生竞争，旧回调也无法误杀后来已经活跃的连接。
        const generation = client.heartbeatGeneration + 1;
        client.heartbeatGeneration = generation;
        const heartbeatTimer = setTimeout(() => {
          if (
            client.heartbeatTimer !== heartbeatTimer ||
            client.heartbeatGeneration !== generation
          ) {
            return;
          }
          client.heartbeatTimer = undefined;
          try {
            if (client.ws.readyState !== WebSocketRuntime.OPEN) return;
            logger.websocketEvent('warn', 'heartbeat_timeout', { clientId: client.id.slice(0, 8) });
            client.ws.terminate();
          } catch (error) {
            logger.websocketEvent('error', 'heartbeat_terminate_failed', {
              clientId: client.id.slice(0, 8),
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }, config.heartbeatTimeout);
        client.heartbeatTimer = heartbeatTimer;
        heartbeatTimer.unref();
        client.ws.ping();
      } catch (error) {
        clearClientHeartbeat(client);
        logger.websocketEvent('error', 'ping_failed', {
          clientId: client.id.slice(0, 8),
          error: error instanceof Error ? error.message : String(error),
        });
        try {
          client.ws.terminate();
        } catch (terminateError) {
          logger.websocketEvent('error', 'heartbeat_terminate_failed', {
            clientId: client.id.slice(0, 8),
            error: terminateError instanceof Error ? terminateError.message : String(terminateError),
          });
        }
      }
    }
  }, config.heartbeatInterval);
  heartbeatIntervalTimer.unref();

  wss.on('connection', (ws, request) => {
    if (closing) {
      ws.close(1012, 'Server restarting');
      return;
    }

    const identity = parseConnectionIdentity(request.url, logger);
    // role/group 不是唯一键；UUID 将同一身份的多个物理连接彼此隔离。
    let clientId = randomUUID();
    while (clients.has(clientId)) clientId = randomUUID();
    const client: ClientRecord = {
      id: clientId,
      ws,
      ip: request.socket.remoteAddress || 'unknown',
      role: identity.role,
      group: identity.group,
      heartbeatGeneration: 0,
      heartbeatTimer: undefined,
    };
    clients.set(client.id, client);

    ws.on('message', (data, isBinary) => handleMessage(client, data, isBinary));
    ws.on('pong', () => markClientActive(client));
    ws.on('error', (error) => {
      logger.websocketEvent('error', 'client_error', {
        clientId: client.id.slice(0, 8),
        error: error.message,
      });
    });
    ws.on('close', (code, reason) => {
      clearClientHeartbeat(client);
      if (!clients.delete(client.id)) return;
      logger.websocketEvent('info', 'disconnected', {
        clientId: client.id.slice(0, 8),
        role: client.role,
        group: client.group,
        code,
        reason: normalizeCloseReason(reason.toString()),
      });
    });

    logger.websocketEvent('info', 'connected', {
      clientId: client.id.slice(0, 8),
      ip: client.ip,
      role: client.role,
      group: client.group,
    });
  });

  wss.on('error', (error) => {
    logger.websocketEvent('error', 'server_error', { error: error.message });
  });

  wss.once('close', () => {
    // 清理所有定时器，保证关闭 WS 后没有后台任务继续持有连接记录或阻止资源释放。
    closing = true;
    clearInterval(heartbeatIntervalTimer);
    for (const client of clients.values()) clearClientHeartbeat(client);
    clients.clear();
    if (ownsLogger) void logger.close();
  });

  Object.defineProperty(wss, 'pockethostClientCount', {
    // 仅供进程内测试/诊断读取，不增加网络状态接口，也不暴露客户端详情。
    configurable: false,
    enumerable: false,
    get: () => clients.size,
  });

  return wss;
}
