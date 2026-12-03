/** 双平台构建共用的下载校验、子进程和缓存工具。 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createReadStream } from 'node:fs';

/**
 * 运行构建子进程，返回合并后的 stdout/stderr 尾部；非零退出或超时都抛出异常。
 * shell:false 使含空格的路径按参数传递，windowsHide 避免弹出额外命令行窗口。
 * timeout 单位毫秒，默认 5 分钟；输出最多保留约 10 万字符，防止日志无限占用内存。
 */
export async function run(command: string, args: string[], cwd: string, timeout = 300_000): Promise<string> {
  return new Promise((resolve, reject): void => {
    const child = spawn(command, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    // 多字节中文可能跨 data 块到达；两个流各自解码，避免 Buffer 直接转文本产生乱码。
    const stdout = new StringDecoder('utf8');
    const stderr = new StringDecoder('utf8');
    const timer = setTimeout((): void => { child.kill(); reject(new Error(`命令超时：${command}`)); }, timeout);
    child.stdout.on('data', (chunk: Buffer): void => { output = (output + stdout.write(chunk)).slice(-100_000); });
    child.stderr.on('data', (chunk: Buffer): void => { output = (output + stderr.write(chunk)).slice(-100_000); });
    child.once('error', (error: Error): void => { clearTimeout(timer); reject(error); });
    child.once('close', (code: number | null): void => {
      clearTimeout(timer);
      output += stdout.end() + stderr.end();
      if (code === 0) resolve(output); else reject(new Error(`命令失败（${code}）：${command}\n${output}`));
    });
  });
}

/** 对文件当前完整内容计算小写摘要；下载工具包还会使用 sha512。 */
export async function hashFile(file: string, algorithm = 'sha256'): Promise<string> {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** 按完整文件名从官方 SHA-256 清单取值，避免将 .old 等近似名称误认为目标文件。 */
export function checksumFor(manifest: string, filename: string): string {
  const entry = manifest.split(/\r?\n/u).find((line: string): boolean => line.trim().split(/\s+/u)[1]?.replace(/^\*/u, '') === filename);
  const digest = entry?.trim().split(/\s+/u)[0];
  if (!digest || !/^[a-f0-9]{64}$/iu.test(digest)) throw new Error(`官方校验清单缺少 ${filename}`);
  return digest.toLowerCase();
}

const RANGE_SIZE = 1_048_576;

/**
 * 已知总大小的大文件采用 1 MiB 分块、最多 4 个并发请求，每块最多尝试 6 次。
 * .parts 中长度正确的分块供重试复用；分块长度正确不等于内容可信，拼接后仍需摘要校验。
 */
async function downloadRanges(url: string, size: number, target: string): Promise<Buffer> {
  // 大型工具包按固定区间并发下载；每段长度与最终官方摘要都必须匹配。
  const count = Math.ceil(size / RANGE_SIZE);
  const pieces: Buffer[] = new Array<Buffer>(count);
  const parts = `${target}.parts`;
  await fs.mkdir(parts, { recursive: true });
  let next = 0;
  let completed = 0;
  await Promise.all(Array.from({ length: Math.min(4, count) }, async (): Promise<void> => {
    while (next < count) {
      const index = next++;
      const start = index * RANGE_SIZE;
      const end = Math.min(size - 1, start + RANGE_SIZE - 1);
      const part = path.join(parts, `${index}.part`);
      const cached = await fs.readFile(part).catch((): undefined => undefined);
      if (cached?.length === end - start + 1) { pieces[index] = cached; completed++; continue; }
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(120_000) });
          if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${start}-${end}/${size}`) throw new Error('服务器未返回指定下载区间');
          const data = Buffer.from(await response.arrayBuffer());
          if (data.length !== end - start + 1) throw new Error('下载区间长度不完整');
          pieces[index] = data;
          await fs.writeFile(part, data);
          completed++;
          if (completed % 25 === 0) console.log(`工具包下载：${completed}/${count} 个区间`);
          break;
        } catch (error) { if (attempt >= 5) throw error; }
      }
    }
  }));
  return Buffer.concat(pieces);
}

/**
 * 下载到唯一临时文件，校验通过才改名覆盖缓存；失败保留原有目标文件。
 * expected 存在时，已有缓存也必须匹配摘要才能复用；不提供时每次重新下载，
 * 例如官方摘要清单。size 存在时启用分块下载，普通下载按数据流写盘。
 */
export async function download(url: string, target: string, expected?: string, algorithm = 'sha256', size?: number): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  if (expected) {
    try { if (await hashFile(target, algorithm) === expected) return; }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
  }
  const temporary = `${target}.${randomUUID()}.download`;
  try {
    console.log(`下载构建资源：${url}`);
    if (size) await fs.writeFile(temporary, await downloadRanges(url, size, target), { flag: 'wx' });
    else {
      const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
      if (!response.ok || !response.body) throw new Error(`下载失败（HTTP ${response.status}）：${url}`);
      const reader = response.body.getReader();
      const file = await fs.open(temporary, 'wx');
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          await file.writeFile(chunk.value);
        }
      } finally { await file.close(); reader.releaseLock(); }
    }
    if (expected && await hashFile(temporary, algorithm) !== expected) throw new Error(`下载文件校验失败：${url}`);
    await fs.rename(temporary, target);
    if (size && expected) {
      const parts = `${target}.parts`;
      try {
        if ((await fs.lstat(parts)).isDirectory()) {
          for (let index = 0; index < Math.ceil(size / RANGE_SIZE); index++) {
            await fs.rm(path.join(parts, `${index}.part`), { force: true });
          }
          await fs.rmdir(parts);
        }
      } catch (error: unknown) {
        console.warn(`下载已校验，分片未完全清理：${parts}（${String(error)}）`);
      }
    }
  } finally { await fs.rm(temporary, { force: true }); }
}

/** 清理前使用真实路径验证父目录和专用前缀，防止把 bin、历史归档或项目外目录删掉。 */
export async function removeBuildDirectory(root: string, directory: string): Promise<void> {
  const realRoot = await fs.realpath(root);
  const target = path.resolve(directory);
  if (path.dirname(target) !== realRoot || !path.basename(target).startsWith('.release-multi-')) {
    throw new Error(`拒绝清理非构建目录：${directory}`);
  }
  const stat = await fs.lstat(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`构建目录必须是普通目录且不能是符号链接：${directory}`);
  }
  const realDirectory = await fs.realpath(target);
  if (path.dirname(realDirectory) !== realRoot || path.basename(realDirectory) !== path.basename(target)) {
    throw new Error(`构建目录真实路径不符合预期：${directory}`);
  }
  await fs.rm(target, { recursive: true, force: true });
}

/** 获取与构建机 Node 完全同版本的 Linux x64 程序，官方归档校验通过后只提取 node。 */
export async function linuxRuntime(cache: string, work: string): Promise<string> {
  const version = process.version;
  const filename = `node-${version}-linux-x64.tar.gz`;
  const manifest = path.join(cache, `${version}-SHASUMS256.txt`);
  const base = `https://nodejs.org/dist/${version}`;
  await download(`${base}/SHASUMS256.txt`, manifest);
  const checksum = checksumFor(await fs.readFile(manifest, 'utf8'), filename);
  const archive = path.join(cache, filename);
  await download(`${base}/${filename}`, archive, checksum);
  // 只提取已校验归档中的指定文件，不展开任意路径或链接。
  await run('tar', ['-xzf', archive, '-C', work, `node-${version}-linux-x64/bin/node`], work);
  return path.join(work, `node-${version}-linux-x64`, 'bin', 'node');
}
