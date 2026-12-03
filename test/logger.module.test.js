'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');

const {
  createRuntimeLogger,
  escapeLogContent,
  formatConsoleLog,
  formatStartupBanner,
  supportsConsoleColor,
} = require('../src/logger.ts');

const ANSI_SEQUENCE = /\u001B\[[0-?]*[ -/]*[@-~]/u;
const ISO_TIMESTAMP = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z';

test('终端颜色尊重 TTY 与禁用设置，管道输出保持纯文本', () => {
  assert.equal(supportsConsoleColor({ isTTY: true }, {}), true);
  assert.equal(supportsConsoleColor({}, { FORCE_COLOR: '1' }), false);
  for (const environment of [
    { NO_COLOR: '' }, { NO_COLOR: '1' }, { NODE_DISABLE_COLORS: '1' },
    { FORCE_COLOR: '0' }, { TERM: 'dumb' },
  ]) {
    assert.equal(supportsConsoleColor({ isTTY: true }, environment), false);
  }
});

test('彩色与纯文本日志保留相同完整正文，控制字符不能篡改终端布局', () => {
  const message = `首行\n第二行\u001b[2J\u009b31m\u2028${'完整正文'.repeat(100)}`;
  const prefixes = [];
  for (const kind of ['success', 'info', 'notice', 'warn', 'error', 'message']) {
    const record = { kind, level: 'info', timestamp: '10:28:10.802', message };
    const plain = formatConsoleLog(record);
    const colored = formatConsoleLog(record, true);
    assert.match(colored, ANSI_SEQUENCE);
    assert.equal(stripVTControlCharacters(colored), plain);
    assert.doesNotMatch(plain, /[\r\n\u001b\u009b\u2028]/u);
    assert.ok(plain.endsWith('完整正文'.repeat(100)));
    prefixes.push(plain.indexOf('首行'));
  }
  assert.equal(new Set(prefixes).size, 1, '各级别正文应从同一列开始');
});

test('标题和日志左边界一致，级别标签均为两个汉字且没有补位空格', () => {
  const banner = formatStartupBanner();
  assert.equal(stripVTControlCharacters(formatStartupBanner(true)), banner);
  for (const line of banner.split('\n').filter(Boolean)) {
    assert.match(line, /^\S/u);
  }
  for (const kind of ['success', 'info', 'notice', 'warn', 'error', 'message']) {
    const line = formatConsoleLog({ kind, level: 'info', timestamp: '10:28:10.802', message: '正文' });
    assert.match(line, /^\[10:28:10\.802\] \[\p{Unified_Ideograph}{2}\] │ 正文$/u);
  }
  // 固定汉字标签每字占两列，避免英文标签内部补空格造成视觉空洞。
  const headers = banner.split('\n').filter((line) => /^(服务能力|退出方式)/u.test(line));
  assert.equal(headers.length, 2);
  assert.ok(headers.every((line) => /^\p{Unified_Ideograph}{4} {2}\S/u.test(line)));
});

/** @param {import('node:test').TestContext} t @returns {string} */
function createFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pockethost-logger-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {string} directory @returns {{ filename: string, content: string, lines: string[] }} */
function readLog(directory) {
  const logDirectory = path.join(directory, 'logs');
  assert.equal(fs.lstatSync(logDirectory).isDirectory(), true);
  const filenames = fs.readdirSync(logDirectory).filter((filename) => filename.endsWith('.log'));
  assert.equal(filenames.length, 1);
  const [filename] = filenames;
  const content = fs.readFileSync(path.join(logDirectory, filename), 'utf8');
  return {
    filename,
    content,
    lines: content.trimEnd().split(/\r?\n/u),
  };
}

test('文件日志写入 fixture/logs，按日命名并保留无颜色的完整 ISO 时间戳', async (t) => {
  const directory = createFixture(t);
  const logger = createRuntimeLogger(directory, { console: false });

  logger.success('启动成功');
  logger.info('普通信息');
  logger.warn('警告信息');
  logger.error('错误信息');
  await logger.close();

  const { filename, content, lines } = readLog(directory);
  assert.match(filename, /^pockethost-\d{4}-\d{2}-\d{2}\.log$/u);
  assert.doesNotMatch(content, ANSI_SEQUENCE);
  assert.deepEqual(
    lines.map((line) => line.replace(new RegExp(`^\\[${ISO_TIMESTAMP}\\] `, 'u'), '')),
    [
      '[INFO] 启动成功',
      '[INFO] 普通信息',
      '[WARN] 警告信息',
      '[ERROR] 错误信息',
    ],
  );

  for (const line of lines) {
    const match = line.match(new RegExp(`^\\[(${ISO_TIMESTAMP})\\]`, 'u'));
    assert.ok(match, `日志行缺少完整 ISO 时间戳：${line}`);
    assert.equal(new Date(match[1]).toISOString(), match[1]);
  }
});

test('WebSocket 普通文本可逆转义、JSON 紧凑且 close 刷新末行', async (t) => {
  const directory = createFixture(t);
  const logger = createRuntimeLogger(directory, { console: false });
  const content = [
    '第一行\r\n第二行\t"引号"\\反斜杠\u0000\u0085\u009b\u2028\u2029\u001b[31m',
    '长消息开始',
    '汉字-0123456789-'.repeat(600),
    '长消息结束',
  ].join('|');
  const prettyJson = JSON.stringify({
    role: 'user1',
    group: 'web2',
    API_WEB_SwitchPage: '页面1',
  }, null, 4).replace(/\n/gu, '\r\n');
  const compactJson = JSON.stringify(JSON.parse(prettyJson));

  logger.websocketMessage('a7c0f901', 'user1', 'web1', content);
  logger.websocketMessage('b7d8cdfc', 'user1', 'web1', compactJson, 'json');
  for (let index = 0; index < 100; index += 1) logger.info(`待刷新-${index}`);
  logger.info('close-flush-marker');

  const closePromise = logger.close();
  assert.strictEqual(logger.close(), closePromise);
  await closePromise;

  const { content: fileContent, lines } = readLog(directory);
  const messagePrefix = '[LOG] a7c0f901 (user1, web1):';
  const messageLine = lines.find((line) => line.includes(messagePrefix));
  assert.ok(messageLine, '未找到 WebSocket 文本日志');
  const escapedContent = messageLine.slice(messageLine.indexOf(messagePrefix) + messagePrefix.length);

  assert.equal(escapedContent, escapeLogContent(content));
  assert.equal(JSON.parse(`"${escapedContent}"`), content);
  assert.doesNotMatch(fileContent, /\u001B/u);
  assert.ok(escapedContent.length > 256, '长文本被截断到字段摘要长度');
  assert.ok(lines.some((line) => line.endsWith(
    `[LOG] b7d8cdfc (user1, web1):${compactJson}`,
  )), '紧凑 JSON 日志未保留正常结构引号');
  assert.doesNotMatch(fileContent, /b7d8cdfc[^\r\n]*\\r\\n/u);
  assert.doesNotMatch(fileContent, /b7d8cdfc[^\r\n]*\\"role\\"/u);
  assert.match(lines.at(-1) || '', /\[INFO\] close-flush-marker$/u);
});
