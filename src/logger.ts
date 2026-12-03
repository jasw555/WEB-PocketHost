/** 终端使用本地时间，轮转日志使用 UTC 时间。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';

import { VERSION_LABEL } from './version';

export type RuntimeLogLevel = 'info' | 'warn' | 'error';

/** kind 决定终端标签，level 决定严重程度；“就绪/通知/消息”在文件中仍属于 info。 */
type RuntimeLogKind = 'success' | 'info' | 'notice' | 'warn' | 'error' | 'message';

interface RuntimeLogRecord {
  readonly kind: RuntimeLogKind;
  readonly level: RuntimeLogLevel;
  readonly message: string;
  readonly timestamp: string;
  readonly consoleMessage?: string;
}

/** 业务模块只依赖这个接口；Winston 的 transport、轮转与关闭细节封装在本文件。 */
export interface RuntimeLogger {
  success(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  websocketEvent(
    level: RuntimeLogLevel,
    event: string,
    fields?: Readonly<Record<string, unknown>>,
  ): void;
  websocketMessage(
    clientId: string,
    role: string,
    group: string,
    content: string,
    format?: 'text' | 'json',
  ): void;
  close(): Promise<void>;
}

export interface RuntimeLoggerOptions {
  /** 测试可以关闭终端 transport，生产运行保持默认 true。 */
  readonly console?: boolean;
}

const LOG_VALUE_LENGTH = 256;
const LOGGER_CLOSE_TIMEOUT = 10_000;
const LOG_MAX_SIZE = '20m';
const LOG_MAX_FILES = 30;
const SINGLE_LINE_CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/gu;
const CONSOLE_STYLES: Readonly<Record<RuntimeLogKind, { label: string; color: string }>> = {
  success: { label: '就绪', color: '92' },
  info: { label: '信息', color: '94' },
  notice: { label: '通知', color: '94' },
  warn: { label: '警告', color: '93' },
  error: { label: '错误', color: '91' },
  message: { label: '消息', color: '96' },
};

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

function localTime(date = new Date()): string {
  return [
    pad(date.getHours()),
    pad(date.getMinutes()),
    `${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`,
  ].join(':');
}

function isRuntimeLogKind(value: unknown): value is RuntimeLogKind {
  return (
    value === 'success' ||
    value === 'info' ||
    value === 'notice' ||
    value === 'warn' ||
    value === 'error' ||
    value === 'message'
  );
}

function isRuntimeLogLevel(value: unknown): value is RuntimeLogLevel {
  return value === 'info' || value === 'warn' || value === 'error';
}

function isRuntimeLogRecord(value: unknown): value is RuntimeLogRecord {
  if (value === null || typeof value !== 'object') return false;
  return (
    'kind' in value &&
    'level' in value &&
    'message' in value &&
    'timestamp' in value &&
    isRuntimeLogKind(value.kind) &&
    isRuntimeLogLevel(value.level) &&
    typeof value.message === 'string' &&
    typeof value.timestamp === 'string' &&
    (!('consoleMessage' in value) || typeof value.consoleMessage === 'string')
  );
}

function readRuntimeLogRecord(value: unknown): RuntimeLogRecord {
  if (isRuntimeLogRecord(value)) return value;
  return {
    kind: 'error',
    level: 'error',
    message: '日志格式化失败',
    timestamp: new Date().toISOString(),
  };
}

/** 把控制换行保留为可逆转义，确保一条 WebSocket 消息始终只占一行日志。 */
export function escapeLogContent(content: string): string {
  const json = JSON.stringify(content);
  return json.slice(1, -1).replace(/[\u0085\u009B\u2028\u2029]/gu, unicodeEscape);
}

function unicodeEscape(character: string): string {
  const codePoint = character.codePointAt(0);
  if (codePoint === undefined) return '';
  return `\\u${codePoint.toString(16).padStart(4, '0')}`;
}

/** 转义换行与终端控制字符，避免一条外部消息伪造多条日志或改变终端显示。 */
function singleLine(content: string): string {
  return content.replace(SINGLE_LINE_CONTROL, (character): string => {
    const jsonEscaped = JSON.stringify(character).slice(1, -1);
    return jsonEscaped === character ? unicodeEscape(character) : jsonEscaped;
  });
}

/** 限长的是连接事件等元数据；业务消息正文走单独的 websocketMessage 流程。 */
function formatLogValue(value: unknown): string {
  const normalized = singleLine(String(value)).slice(0, LOG_VALUE_LENGTH);
  return JSON.stringify(normalized);
}

function formatWebSocketFields(fields: Readonly<Record<string, unknown>>): string {
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${formatLogValue(value)}`)
    .join(' ');
}

/** 文件日志保留稳定的英文事件名和键值字段，方便检索；终端显示另行本地化。 */
export function formatWebSocketEvent(
  event: string,
  fields: Readonly<Record<string, unknown>> = {},
): string {
  const details = formatWebSocketFields(fields);
  return `[WebSocket] event=${event}${details ? ` ${details}` : ''}`;
}

function formatConsoleWebSocketEvent(
  event: string,
  fields: Readonly<Record<string, unknown>>,
): string {
  if (event !== 'connected' && event !== 'disconnected') return formatWebSocketEvent(event, fields);
  const label = event === 'connected' ? '已连接' : '已断开';
  const details = formatWebSocketFields(fields);
  return `[WebSocket ${label}]${details ? ` ${details}` : ''}`;
}

/** 仅交互式终端使用颜色，重定向输出可直接交给日志采集器。 */
export function supportsConsoleColor(
  stream: Pick<NodeJS.WriteStream, 'isTTY'>,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return stream.isTTY === true && environment.TERM !== 'dumb'
    && environment.NO_COLOR === undefined && environment.NODE_DISABLE_COLORS !== '1'
    && environment.FORCE_COLOR !== '0';
}

function paint(content: string, color: string, enabled: boolean): string {
  return enabled ? `\u001b[${color}m${content}\u001b[0m` : content;
}

/** 每行固定为“时间 + 双字中文标签 + 分隔符 + 正文”，统一标签宽度使日志列对齐。 */
export function formatConsoleLog(recordValue: unknown, color: boolean = false): string {
  const record = readRuntimeLogRecord(recordValue);
  const style = CONSOLE_STYLES[record.kind];
  const timestamp = paint(`[${singleLine(record.timestamp)}]`, '37', color);
  const label = paint(`[${style.label}]`, style.color, color);
  const separator = paint('│', '90', color);
  const message = singleLine(record.consoleMessage ?? record.message);
  return `${timestamp} ${label} ${separator} ${message}`;
}

/** 标题仅写终端，避免将装饰行混入结构化文件日志。 */
export function formatStartupBanner(color: boolean = false): string {
  const divider = paint('─'.repeat(64), '90', color);
  return [
    '',
    paint(VERSION_LABEL, '1;96', color),
    divider,
    `${paint('服务能力', '37', color)}  静态 Web / HTTP 代理 / WebSocket`,
    `${paint('退出方式', '37', color)}  Ctrl+C 安全退出`,
    divider,
    '',
  ].join('\n');
}

export function printStartupBanner(): void {
  console.log(formatStartupBanner(supportsConsoleColor(process.stdout)));
}

/** 日志基础设施不可用时，仍以相同格式向 stderr 报告错误。 */
export function writeConsoleError(message: string): void {
  console.error(formatConsoleLog({
    kind: 'error', level: 'error', message, timestamp: localTime(),
  }, supportsConsoleColor(process.stderr)));
}

/** 文件使用无颜色单行文本；消息正文标记为 LOG，其余记录使用严重程度标签。 */
export function formatFileLog(recordValue: unknown): string {
  const record = readRuntimeLogRecord(recordValue);
  const label = record.kind === 'message' ? 'LOG' : record.level.toUpperCase();
  return `[${record.timestamp}] [${label}] ${singleLine(record.message)}`;
}

function assertLogDirectory(baseDir: string): string {
  const logDirectory = path.join(baseDir, 'logs');
  try {
    const stats = fs.lstatSync(logDirectory);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(`日志路径必须是普通目录，不能是符号链接：${logDirectory}`);
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    fs.mkdirSync(logDirectory, { recursive: false, mode: 0o700 });
  }
  // POSIX 下完整 WS 正文只允许当前运行账号读取；Windows 继续使用 NTFS ACL。
  if (process.platform !== 'win32') fs.chmodSync(logDirectory, 0o700);
  return logDirectory;
}

function createConsoleTransport(): winston.transport {
  return new winston.transports.Console({
    stderrLevels: ['error', 'warn'],
    format: winston.format.combine(
      winston.format.timestamp({ format: (): string => localTime() }),
      winston.format.printf((record): string => {
        const stream = record.level === 'error' || record.level === 'warn'
          ? process.stderr : process.stdout;
        return formatConsoleLog(record, supportsConsoleColor(stream));
      }),
    ),
  });
}

function createLogErrorReporter(): (error: unknown) => void {
  const reportedErrors = new WeakSet<object>();
  return (error: unknown): void => {
    // Winston 会把 transport error 再转发到 logger；同一 Error 只向终端报告一次。
    if (typeof error === 'object' && error !== null) {
      if (reportedErrors.has(error)) return;
      reportedErrors.add(error);
    }
    const message = error instanceof Error ? error.message : String(error);
    writeConsoleError(`日志输出失败：${message}`);
  };
}

function createFileTransport(
  logDirectory: string,
  reportError: (error: unknown) => void,
): DailyRotateFile {
  const transport = new DailyRotateFile({
    dirname: logDirectory,
    filename: 'pockethost-%DATE%.log',
    datePattern: 'YYYY-MM-DD',
    zippedArchive: false,
    maxSize: LOG_MAX_SIZE,
    maxFiles: LOG_MAX_FILES,
    // 新建轮转文件在 POSIX 下默认仅当前账号可读写；目录权限同时保护审计元数据。
    options: { flags: 'a', mode: 0o600 },
    level: 'info',
    format: winston.format.combine(
      winston.format.timestamp(),
      winston.format.uncolorize(),
      winston.format.printf((record): string => formatFileLog(record)),
    ),
  });
  // 5.x 会把底层文件系统错误作为 error 事件抛出；必须监听，避免未处理事件终止服务。
  transport.on('error', reportError);
  return transport;
}

function write(
  logger: winston.Logger,
  level: RuntimeLogLevel,
  kind: RuntimeLogKind,
  message: string,
  consoleMessage?: string,
): void {
  logger.log({
    level, kind, message: singleLine(message),
    ...(consoleMessage === undefined ? {} : { consoleMessage: singleLine(consoleMessage) }),
  });
}

function waitForDailyTransportClose(transport: DailyRotateFile): Promise<void> {
  return new Promise((resolve): void => {
    // DailyRotateFile.close() 会在底层 file-stream-rotator 真正 end 后再次发出 finish。
    transport.once('finish', resolve);
  });
}

/**
 * 两阶段关闭：先等待 Winston 把队列交给 transport，再等待真实轮转文件流关闭。
 * 最多等待 LOGGER_CLOSE_TIMEOUT；超时会报告最后记录可能不完整，避免退出永久卡住。
 */
function closeLogger(
  logger: winston.Logger,
  dailyTransports: readonly DailyRotateFile[],
): Promise<void> {
  return new Promise((resolve): void => {
    let settled = false;
    let transportsClosing = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve();
    };
    const closeTransports = (): void => {
      if (transportsClosing) return;
      transportsClosing = true;
      const transportFinishes = dailyTransports.map(waitForDailyTransportClose);
      // logger.close() 触发 unpipe，DailyRotateFile.close() 随后关闭真实文件流。
      logger.close();
      void Promise.all(transportFinishes).then(finish, finish);
    };
    const timeout = setTimeout((): void => {
      writeConsoleError(`日志关闭等待超过 ${LOGGER_CLOSE_TIMEOUT}ms，最后记录可能未完整落盘`);
      closeTransports();
      finish();
    }, LOGGER_CLOSE_TIMEOUT);
    // logger.finish 只保证消息已经交给 transport；还要继续等待上面的底层文件流关闭。
    logger.once('finish', closeTransports);
    logger.end();
  });
}

/** 将底层日志器适配成业务接口，并缓存 close Promise，使多处清理可以安全重用。 */
function createLoggerFacade(
  logger: winston.Logger,
  dailyTransports: readonly DailyRotateFile[] = [],
): RuntimeLogger {
  let closePromise: Promise<void> | undefined;
  return {
    success(message: string): void {
      write(logger, 'info', 'success', message);
    },
    info(message: string): void {
      write(logger, 'info', 'info', message);
    },
    warn(message: string): void {
      write(logger, 'warn', 'warn', message);
    },
    error(message: string): void {
      write(logger, 'error', 'error', message);
    },
    websocketEvent(
      level: RuntimeLogLevel,
      event: string,
      fields: Readonly<Record<string, unknown>> = {},
    ): void {
      // 普通连接事件归为通知；异常事件继续保留警告或错误级别。
      const kind: RuntimeLogKind = level === 'info' ? 'notice' : level;
      write(logger, level, kind, formatWebSocketEvent(event, fields), formatConsoleWebSocketEvent(event, fields));
    },
    websocketMessage(
      clientId: string,
      role: string,
      group: string,
      content: string,
      format: 'text' | 'json' = 'text',
    ): void {
      const identity = `${clientId} (${escapeLogContent(role)}, ${escapeLogContent(group)})`;
      // JSON 已由 WebSocket 模块完成 stringify，可直接保留结构引号；普通文本仍做
      // 可逆转义。这样漂亮 JSON 不会显示成 {\r\n \"role\"...}，同时保持单行安全。
      const logContent = format === 'json' ? singleLine(content) : escapeLogContent(content);
      write(logger, 'info', 'message', `${identity}:${logContent}`, `${identity} → ${logContent}`);
    },
    close(): Promise<void> {
      closePromise ??= closeLogger(logger, dailyTransports);
      return closePromise;
    },
  };
}

/** 独立使用 WS 模块时的默认日志器；不创建文件，调用方负责其生命周期。 */
export function createConsoleRuntimeLogger(): RuntimeLogger {
  const reportError = createLogErrorReporter();
  const logger = winston.createLogger({
    level: 'info',
    exitOnError: false,
    transports: [createConsoleTransport()],
  });
  logger.on('error', reportError);
  return createLoggerFacade(logger);
}

/**
 * 创建正式运行日志器：文件输出始终开启，终端输出可供测试关闭。
 * 关闭服务时通过 close 等待日志写完。
 */
export function createRuntimeLogger(
  baseDir: string,
  options: RuntimeLoggerOptions = {},
): RuntimeLogger {
  const logDirectory = assertLogDirectory(baseDir);
  const reportError = createLogErrorReporter();
  const fileTransport = createFileTransport(logDirectory, reportError);
  const transports: winston.transport[] = [fileTransport];
  if (options.console !== false) transports.unshift(createConsoleTransport());

  const logger = winston.createLogger({
    level: 'info',
    exitOnError: false,
    transports,
  });
  // Winston 会把 transport error 冒泡到 logger；消费后退化到原始 stderr，避免递归写坏文件。
  logger.on('error', reportError);
  return createLoggerFacade(logger, [fileTransport]);
}
