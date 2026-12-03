/**
 * 双平台整包发布：只管理目录提交，不编译、不运行测试。
 * 调用者应先完成两个程序的实测与清单生成，再提交 staging/package。
 * 新版共享一个 bin；旧版平台子目录会随旧 bin 完整归档。
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertRegularFile, assertSafeDirectoryTree } from './artifacts';
import { BUILD_TARGETS } from './targets';

async function exists(file: string): Promise<boolean> {
  try { await fs.lstat(file); return true; }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false; throw error; }
}

/** 不存在时创建，已存在时拒绝文件或链接，避免归档目标被重定向到项目外。 */
async function directory(directoryPath: string): Promise<void> {
  if (!await exists(directoryPath)) await fs.mkdir(directoryPath);
  const stat = await fs.lstat(directoryPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`发布路径必须是普通目录：${directoryPath}`);
}

/**
 * 发布前检查完整交付布局：两个程序和共同元数据必须齐全，资源不能含链接。
 * logs 尚未迁入；发现构建临时文件混入时直接拒绝发布。
 */
async function assertBundle(bundle: string): Promise<void> {
  await assertSafeDirectoryTree(bundle, '双平台交付目录');
  const files = [...BUILD_TARGETS.map((target): string => target.executable), 'config.json', 'manual.md', 'build-info.json', 'SHA256SUMS.txt'];
  const allowed = new Set([...files, 'web', 'ssl']);
  for (const name of await fs.readdir(bundle)) {
    if (!allowed.has(name)) throw new Error(`双平台交付目录包含非预期文件：${name}`);
  }
  for (const name of files) await assertRegularFile(path.join(bundle, name), name, true);
  await assertSafeDirectoryTree(path.join(bundle, 'web'), 'web 资源');
  if (await exists(path.join(bundle, 'ssl'))) await assertSafeDirectoryTree(path.join(bundle, 'ssl'), 'ssl 资源');
}

/**
 * 验证候选包 → 迁移根日志 → 旧 bin 改名归档 → 候选包改名为 bin。
 * 第二次改名失败时尝试恢复旧目录；连恢复也失败则报告归档路径，保留全部旧文件。
 * @param root 项目根目录，会解析为真实路径后再验证各目标的边界。
 * @param staging 项目直属的 .release-multi-* 工作目录，其 package 子目录是完整候选包。
 */
export async function publishBundle(root: string, staging: string): Promise<void> {
  root = await fs.realpath(root);
  if (path.dirname(await fs.realpath(staging)) !== root || !path.basename(staging).startsWith('.release-multi-')) {
    throw new Error('双平台暂存目录越界');
  }
  await assertSafeDirectoryTree(staging, '双平台暂存目录');
  const bundle = path.join(staging, 'package');
  await assertBundle(bundle);
  const bin = path.join(root, 'bin');
  const hadBin = await exists(bin);
  if (hadBin) await assertSafeDirectoryTree(bin, '旧 bin');
  const releases = path.join(root, 'releases');
  await directory(releases);
  const archive = path.join(releases, `multi-${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomUUID().slice(0, 8)}`);
  const logs = path.join(bin, 'logs');
  // 只延续共享根日志；旧平台子目录可能有同名文件，留在完整归档中以免覆盖。
  if (await exists(logs)) {
    await assertSafeDirectoryTree(logs, '历史日志');
    await fs.cp(logs, path.join(bundle, 'logs'), { recursive: true, errorOnExist: true, force: false });
    await assertSafeDirectoryTree(path.join(bundle, 'logs'), '迁移日志');
  }
  // Windows 可能允许同级改名，却拒绝将有打开句柄的目录移到另一个父目录。
  const backup = path.join(root, `.release-backup-${randomUUID()}`);
  if (hadBin) await fs.rename(bin, backup);
  try {
    await fs.rename(bundle, bin);
  } catch (publishError) {
    if (hadBin) {
      try { await fs.rename(backup, bin); }
      catch (restoreError) {
        throw new AggregateError([publishError, restoreError], `发布及恢复失败，旧 bin 位于 ${backup}`);
      }
    }
    throw publishError;
  }
  if (hadBin) {
    try {
      await fs.rename(backup, archive);
      console.log(`上一版 bin 已归档：${archive}`);
    } catch (error: unknown) {
      console.warn(`新版已发布，旧版保存在 ${backup}。移动到归档目录失败：${String(error)}`);
    }
  }
}
