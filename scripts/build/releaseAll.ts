/** 从一份 bundle 构建 Windows 和 Linux x64 程序，两端实测通过后切换 bin。 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { assertConfigResources, assertRegularFile, assertSafeDirectoryTree, cleanupBuildIntermediates, errorMessage, readValidatedReleaseConfig } from './artifacts';
import { createSeaSmokeConfig, runSeaSmokeTest } from './smoke';
import { runPostject } from './sea';
import { hashFile, linuxRuntime, removeBuildDirectory, run } from './buildTools';
import { runLinuxSmoke } from './linuxSmoke';
import { publishBundle } from './publishBundle';
import { BUILD_TARGETS, RELEASE_TAG, type BuildPlatform } from './targets';

/**
 * 校验文件头的格式、位宽和 CPU 标记，防止错把 Windows 程序当作 Linux 产物。
 * 这里只检查关键头字段，真正能否启动由后面的隔离冒烟证明。
 */
export function assertBinary(buffer: Buffer, platform: BuildPlatform): void {
  if (platform === 'linux-x64') {
    if (buffer.length < 20 || buffer.subarray(0, 4).toString('hex') !== '7f454c46' || buffer[4] !== 2 || buffer[5] !== 1 || buffer.readUInt16LE(18) !== 62) {
      throw new Error('Linux 产物不是 ELF x64 可执行文件');
    }
  } else {
    if (buffer.length < 64 || buffer.toString('ascii', 0, 2) !== 'MZ') throw new Error('Windows 产物不是 PE 可执行文件');
    // DOS 头内的偏移量指向 PE 头，先验证长度再读取，避免损坏文件造成越界读取。
    const pe = buffer.readUInt32LE(60);
    if (pe + 6 > buffer.length || buffer.toString('ascii', pe, pe + 4) !== 'PE\0\0' || buffer.readUInt16LE(pe + 4) !== 0x8664) {
      throw new Error('Windows 产物不是 PE x64 可执行文件');
    }
  }
}

/**
 * 遍历候选交付目录并输出 sha256sum 可读取的“摘要 + 两空格 + 相对路径”。
 * 路径统一为 /，便于在 Linux 校验。调用时尚未写入清单或迁移日志，因此二者不会被收录。
 */
async function checksumTree(directory: string, relative = ''): Promise<string[]> {
  const checksums: string[] = [];
  for (const entry of (await fs.readdir(path.join(directory, relative), { withFileTypes: true })).sort((a, b): number => a.name.localeCompare(b.name))) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) checksums.push(...await checksumTree(directory, child));
    else if (entry.isFile()) checksums.push(`${await hashFile(path.join(directory, child))}  ${child.split(path.sep).join('/')}`);
    else throw new Error(`产物包含特殊文件：${child}`);
  }
  return checksums;
}

/** 构建锁只保护 dist 和缓存；目录已存在时保留现场，避免两个构建交叉写入。 */
async function acquireBuildLock(root: string): Promise<() => Promise<void>> {
  const directory = path.join(root, '.release-matrix-lock');
  try {
    await fs.mkdir(directory);
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new Error(`构建锁目录已存在：${directory}；请确认没有其他构建进程后再清理该目录。`, { cause: error });
    }
    throw error;
  }
  // 只删除本次创建的空目录，不读取旧版运行记录，也不递归清理残留内容。
  return async (): Promise<void> => { await fs.rmdir(directory); };
}

/** 执行一次完整构建；两端全部通过才发布，失败时保留工作目录用于定位原因。 */
export async function runReleaseAll(): Promise<void> {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('双平台统一构建目前需要 Windows x64 构建机；当前平台单独构建可用 pnpm release:native');
  }
  const root = await fs.realpath(path.resolve(__dirname, '../..'));
  const releaseBuildLock = await acquireBuildLock(root);
  let staging: string | undefined;
  let completed = false;
  try {
    // 手册是交付内容，提前拒绝缺失、空文件和符号链接，避免产出没有使用说明的包。
    const manual = path.join(root, 'manual.md');
    await assertRegularFile(manual, 'manual.md', true);
    console.log('执行源码测试、TypeScript 检查及共用代码打包…');
    console.log(await run(process.execPath, ['--import', 'tsx', '--test', 'test/*.test.js'], root));
    await run(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'], root);
    const ncc = path.join(root, 'node_modules', '@vercel', 'ncc', 'dist', 'ncc', 'cli.js');
    console.log(await run(process.execPath, [ncc, 'build', 'src/index.ts', '-o', 'dist', '--minify'], root));
    const config = readValidatedReleaseConfig(root);
    // 部署配置和资源先校验；跨平台可执行文件共用同一份 config/web/ssl。
    const web = path.join(root, 'web');
    const ssl = path.join(root, 'ssl');
    const hasSsl = config.https && await fs.lstat(ssl).then((): boolean => true, (error: unknown): boolean => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
      throw error;
    });
    await assertSafeDirectoryTree(web, 'web 目录');
    if (hasSsl) await assertSafeDirectoryTree(ssl, 'ssl 目录');
    await assertConfigResources(config, root, web, ssl, hasSsl);
    const cache = path.join(root, '.cache', 'pockethost-build');
    await fs.mkdir(cache, { recursive: true });
    staging = await fs.mkdtemp(path.join(root, '.release-multi-'));
    const linuxNode = await linuxRuntime(cache);
    // Linux Node 版本跟随当前 Windows Node。跨平台复用 blob 时关闭平台相关代码缓存和快照。
    const blob = path.join(staging, 'sea.blob');
    const seaConfig = path.join(staging, 'sea.json');
    await fs.writeFile(seaConfig, JSON.stringify({ main: path.join(root, 'dist', 'index.js'), output: blob, useCodeCache: false, useSnapshot: false, disableExperimentalSEAWarning: true }));
    await run(process.execPath, ['--experimental-sea-config', seaConfig], root);
    const destination = path.join(staging, 'package');
    await fs.mkdir(destination);
    const executables = new Map<BuildPlatform, string>();
    for (const target of BUILD_TARGETS) {
      const { platform } = target;
      const executable = path.join(destination, target.executable);
      await fs.copyFile(platform === 'windows-x64' ? process.execPath : linuxNode, executable);
      await runPostject(root, executable, blob);
      assertBinary(await fs.readFile(executable), platform);
      executables.set(platform, executable);
    }
    await fs.copyFile(path.join(root, 'config.json'), path.join(destination, 'config.json'));
    await fs.copyFile(manual, path.join(destination, 'manual.md'));
    await fs.cp(web, path.join(destination, 'web'), { recursive: true, force: false, errorOnExist: true });
    if (hasSsl) await fs.cp(ssl, path.join(destination, 'ssl'), { recursive: true, force: false, errorOnExist: true });
    const windowsExecutable = executables.get('windows-x64');
    const linuxExecutable = executables.get('linux-x64');
    if (!windowsExecutable || !linuxExecutable) throw new Error('平台产物不完整');
    await runSeaSmokeTest(windowsExecutable, config);
    const probeDirectory = path.join(staging, 'probe');
    await run(process.execPath, [ncc, 'build', path.join(root, 'scripts', 'smoke.ts'), '-o', probeDirectory, '--minify'], root);
    await runLinuxSmoke(cache, staging, linuxNode, linuxExecutable, path.join(probeDirectory, 'index.js'), JSON.stringify(createSeaSmokeConfig(config)));
    const verification = path.join(root, 'build-reports');
    await fs.mkdir(verification, { recursive: true });
    const stamp = new Date().toISOString();
    // 只有两端实测成功才写入 passed；测试日志另外留在项目验证目录中。
    await fs.copyFile(path.join(staging, 'linux-smoke.log'), path.join(verification, `linux-${stamp.replace(/[:.]/gu, '-')}.log`));
    await fs.writeFile(path.join(destination, 'build-info.json'), JSON.stringify({
      version: RELEASE_TAG,
      node: process.version,
      builtAt: stamp,
      platforms: BUILD_TARGETS.map((target): { platform: string; executable: string; smokeTest: string } => ({
        ...target, smokeTest: 'passed',
      })),
      checks: ['HTTP', 'WebSocket', '同目录多实例', '强杀后重启', '进程退出和端口释放', '不生成运行锁目录'],
    }, null, 2) + '\n');
    await fs.writeFile(path.join(destination, 'SHA256SUMS.txt'), (await checksumTree(destination)).join('\n') + '\n');
    await publishBundle(root, staging);
    completed = true;
    const publishedPaths = BUILD_TARGETS.map((target): string => path.join(root, 'bin', target.executable));
    console.log(`双平台构建及实测完成（共用配置和资源）：\n${publishedPaths.join('\n')}`);
  } finally {
    // 发布成功后清理固定中间产物及本次工作目录；失败现场保留，构建锁始终释放。
    try {
      if (completed) {
        try {
          await cleanupBuildIntermediates(root, path.join(root, 'dist'), path.join(root, 'sea-prep.blob'));
        } catch (error: unknown) {
          console.warn(`警告：bin 已发布，但构建中间文件清理失败：${errorMessage(error)}`);
        }
        if (staging) {
          try { await removeBuildDirectory(root, staging); }
          catch (error: unknown) {
            console.warn(`警告：bin 已发布，但本次构建目录清理失败：${staging}（${errorMessage(error)}）`);
          }
        }
      } else if (staging) {
        console.error(`失败现场已保留：${staging}；现有平台产物未确认更新，请按错误提示核实。`);
      }
    } finally { await releaseBuildLock(); }
  }
}
