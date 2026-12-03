/** 构建目录和交付资源的路径、文件类型与布局检查。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { readConfig, type PocketHostConfig } from '../../src/config';
const fsp = fs.promises;

export const CERTIFICATE_TOOL = '生成测试证书.exe';

export async function copyCertificateTool(ssl: string, destination: string): Promise<void> {
  if (!(await fsp.lstat(ssl)).isDirectory()) throw new Error(`ssl 必须是普通目录：${ssl}`);
  const tool = path.join(ssl, CERTIFICATE_TOOL);
  await assertRegularFile(tool, CERTIFICATE_TOOL, true);
  const target = path.join(destination, 'ssl');
  await fsp.mkdir(target);
  await fsp.copyFile(tool, path.join(target, CERTIFICATE_TOOL), fs.constants.COPYFILE_EXCL);
}

export async function assertPackagedSsl(directory: string): Promise<void> {
  if (!(await fsp.lstat(directory)).isDirectory()) throw new Error(`ssl 必须是普通目录：${directory}`);
  const entries = await fsp.readdir(directory);
  if (entries.length !== 1 || entries[0] !== CERTIFICATE_TOOL) {
    throw new Error(`发行包的 ssl 目录只能包含 ${CERTIFICATE_TOOL}`);
  }
  await assertRegularFile(path.join(directory, CERTIFICATE_TOOL), CERTIFICATE_TOOL, true);
}

// 暂存、备份和冒烟目录都带专用前缀，后续删除前会再次校验前缀与父目录。
export const STAGING_PREFIX = ".release-staging-";

export const BACKUP_PREFIX = ".release-backup-";

export const SMOKE_PREFIX = "pockethost-release-smoke-";

export function assertProjectRoot(projectRoot: string): void {
  // 发布过程包含递归删除；根目录必须是明确的绝对项目路径，文件系统根目录永不合法。
  if (!path.isAbsolute(projectRoot)) {
    throw new Error(`项目根目录必须是绝对路径：${projectRoot}`);
  }

  if (projectRoot === path.parse(projectRoot).root) {
    throw new Error(`拒绝在文件系统根目录发布：${projectRoot}`);
  }
}

export function assertDirectChild(
  projectRoot: string,
  targetPath: string,
  expectedName?: string,
): string {
  // 这里限定的是词法路径边界：受管理产物只能是项目根目录的直接子项。
  // 各目标随后还会通过 lstat 校验类型，二者结合可阻止 ".." 逃逸和符号链接替身。
  if (!path.isAbsolute(targetPath)) {
    throw new Error(`发布目标必须是绝对路径：${targetPath}`);
  }

  const resolvedTarget = path.resolve(targetPath);
  if (path.dirname(resolvedTarget) !== projectRoot) {
    throw new Error(`发布目标必须直接位于项目根目录：${resolvedTarget}`);
  }

  if (expectedName && path.basename(resolvedTarget) !== expectedName) {
    throw new Error(`发布目标名称必须是 ${expectedName}：${resolvedTarget}`);
  }

  return resolvedTarget;
}

export function assertManagedTemporaryDirectory(
  projectRoot: string,
  targetPath: string,
  prefix: string,
): string {
  // 临时目录必须同时满足“项目根目录直属”和“发布专用前缀”两个条件；
  // 调用者不能仅凭一个看似安全的目录名触发递归删除。
  const resolvedTarget = assertDirectChild(projectRoot, targetPath);
  if (!path.basename(resolvedTarget).startsWith(prefix)) {
    throw new Error(`拒绝操作非发布临时目录：${resolvedTarget}`);
  }

  return resolvedTarget;
}

export function assertManagedSmokeDirectory(targetPath: string): string {
  // 冒烟目录不在项目内，故单独约束为系统临时目录的直属、专用前缀子目录。
  const temporaryRoot = path.resolve(os.tmpdir());
  const resolvedTarget = path.resolve(targetPath);
  if (
    path.dirname(resolvedTarget) !== temporaryRoot ||
    !path.basename(resolvedTarget).startsWith(SMOKE_PREFIX)
  ) {
    throw new Error(`拒绝操作非发布冒烟目录：${resolvedTarget}`);
  }
  return resolvedTarget;
}

export function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

export async function ensureLocalDirectory(
  projectRoot: string,
  subdirectory: 'cache' | 'reports' | 'history/deployments',
): Promise<string> {
  let directory = projectRoot;
  // 逐级检查已有目录，避免缓存、报告或部署备份经由链接写到项目外。
  for (const name of ['.local', ...subdirectory.split('/')]) {
    directory = path.join(directory, name);
    try {
      await fsp.mkdir(directory);
    } catch (error: unknown) {
      if (!isErrnoException(error) || error.code !== 'EEXIST') throw error;
      if (!(await fsp.lstat(directory)).isDirectory()) {
        throw new Error(`本地构建路径必须是普通目录：${directory}`);
      }
    }
  }
  return directory;
}

/** 只把 ENOENT 视为缺失；权限错误或其他 I/O 错误必须继续向上报告。 */
export function isMissing(error: unknown): boolean {
  return isErrnoException(error) && error.code === "ENOENT";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isPathInside(parentPath: string, candidatePath: string): boolean {
  // 相同路径视为包含；绝对 relative 或以 ".." 越界的路径一律视为外部路径。
  const relativePath = path.relative(parentPath, candidatePath);
  return (
    relativePath === "" ||
    (!relativePath.startsWith(`..${path.sep}`) && relativePath !== ".." && !path.isAbsolute(relativePath))
  );
}

export function resolveDeploymentPath(projectRoot: string, value: unknown, label: string): string {
  // 配置里的资源路径最终会在 bin 中按相对布局解析，因此拒绝绝对路径和 NUL。
  // 同时检查当前平台与 Windows 语义，避免在 Linux 构建时误把 C:\... 当作相对路径。
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label}必须是非空字符串`);
  }

  const trimmedValue = value.trim();
  if (
    trimmedValue.includes("\0") ||
    path.isAbsolute(trimmedValue) ||
    path.win32.isAbsolute(trimmedValue)
  ) {
    throw new Error(`${label}必须是部署目录下的相对路径：${value}`);
  }

  const resolvedPath = path.resolve(projectRoot, trimmedValue);
  if (!isPathInside(projectRoot, resolvedPath)) {
    throw new Error(`${label}不能指向部署目录之外：${value}`);
  }
  return resolvedPath;
}

/** 调用与运行端相同的配置解析器，补上“预检失败”上下文，不另造一套配置规则。 */
export function readValidatedReleaseConfig(projectRoot: string): PocketHostConfig {
  try {
    return readConfig(projectRoot);
  } catch (error) {
    throw new Error(`config.json 预检失败：${errorMessage(error)}`, { cause: error });
  }
}

/** 校验站点资源与 TLS 路径。ssl 中的证书由用户在部署后生成或放入。 */
export async function assertConfigResources(
  config: PocketHostConfig,
  projectRoot: string,
  webDirectory: string,
  sslDirectory: string,
): Promise<void> {
  /** 配置中启用的资源必须包含在部署目录中。 */
  if (config.enableWeb) {
    const configuredWebDirectory = resolveDeploymentPath(
      projectRoot,
      config.webDir,
      "config.webDir",
    );
    if (!isPathInside(webDirectory, configuredWebDirectory)) {
      throw new Error(`config.webDir 不会被复制到 bin：${config.webDir}`);
    }
    await assertSafeDirectoryTree(configuredWebDirectory, "config.webDir");
  }

  if (!config.https) return;

  const certificateFields: ReadonlyArray<"certPath" | "keyPath"> = [
    "certPath",
    "keyPath",
  ];
  for (const field of certificateFields) {
    const configuredFile = resolveDeploymentPath(projectRoot, config[field], `config.${field}`);
    if (isPathInside(sslDirectory, configuredFile)) {
      if (configuredFile === sslDirectory || path.relative(sslDirectory, configuredFile).toLowerCase() === CERTIFICATE_TOOL.toLowerCase()) {
        throw new Error(`config.${field} 必须指向证书或私钥文件：${config[field]}`);
      }
      continue;
    }
    if (field !== 'certPath' || !isPathInside(webDirectory, configuredFile)) {
      throw new Error(`config.${field} 必须指向部署目录内的 TLS 文件：${config[field]}`);
    }
    await assertRegularFile(configuredFile, `config.${field}`, true);
  }
}

/** requireContent 适用于程序、证书等不能是空文件的输入；lstat 会保留链接本身的信息。 */
export async function assertRegularFile(
  filePath: string,
  label: string,
  requireContent = false,
): Promise<void> {
  let fileStat;

  try {
    fileStat = await fsp.lstat(filePath);
  } catch (error) {
    if (isMissing(error)) {
      throw new Error(`${label}不存在：${filePath}`);
    }
    throw error;
  }

  // 使用 lstat 而非 stat 是刻意的：即使链接最终指向普通文件，也不允许随包复制。
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new Error(`${label}必须是普通文件且不能是符号链接：${filePath}`);
  }

  if (requireContent && fileStat.size === 0) {
    throw new Error(`${label}不能为空：${filePath}`);
  }
}

export async function assertSafeDirectoryTree(directoryPath: string, label: string): Promise<void> {
  /*
   * 递归校验复制源，只允许真实目录和普通文件。符号链接可能把构建机上的任意文件
   * 带入产物，FIFO、socket、设备文件等特殊类型也可能让复制阻塞或产生不可移植结果，
   * 所以两类内容都在 fsp.cp 之前拒绝。
   */
  let directoryStat;

  try {
    directoryStat = await fsp.lstat(directoryPath);
  } catch (error) {
    if (isMissing(error)) {
      throw new Error(`${label}不存在：${directoryPath}`);
    }
    throw error;
  }

  if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    throw new Error(`${label}必须是普通目录且不能是符号链接：${directoryPath}`);
  }

  const entries = await fsp.readdir(directoryPath, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`${label}不能包含符号链接：${entryPath}`);
    }

    if (entry.isDirectory()) {
      await assertSafeDirectoryTree(entryPath, label);
      continue;
    }

    if (!entry.isFile()) {
      throw new Error(`${label}不能包含特殊文件：${entryPath}`);
    }
  }
}

/** 可选目录缺失时返回 false；存在就递归校验，不能把不安全目录当作“没有”。 */
export async function optionalDirectoryExists(
  directoryPath: string,
  label: string,
): Promise<boolean> {
  try {
    await fsp.lstat(directoryPath);
  } catch (error) {
    if (isMissing(error)) {
      return false;
    }
    throw error;
  }

  await assertSafeDirectoryTree(directoryPath, label);
  return true;
}

export async function assertPublishTarget(binDirectory: string): Promise<void> {
  // 已有 bin 只允许是真实目录；不存在是首次发布的正常状态。
  try {
    const targetStat = await fsp.lstat(binDirectory);
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      throw new Error(`bin 发布目标必须是普通目录且不能是符号链接：${binDirectory}`);
    }
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
  }
}

/** 原生单平台的最终根目录白名单；双平台整包布局在 publishBundle 中检查。 */
export async function assertStagingLayout(
  stagingDirectory: string,
  executableName: string,
  hasLogs: boolean,
): Promise<void> {
  // 最终 bin 根层级是白名单；logs 只在上一版确有历史日志时作为可选项出现。
  const expectedEntries = new Set([
    executableName,
    "config.json",
    "manual.md",
    "build-info.json",
    "web",
    "ssl",
    ...(hasLogs ? ["logs"] : []),
  ]);
  const entries = await fsp.readdir(stagingDirectory, { withFileTypes: true });

  for (const entry of entries) {
    if (!expectedEntries.delete(entry.name)) {
      throw new Error(`暂存目录包含非预期产物：${entry.name}`);
    }
  }

  if (expectedEntries.size > 0) {
    throw new Error(`暂存目录缺少产物：${[...expectedEntries].join(", ")}`);
  }
  await assertPackagedSsl(path.join(stagingDirectory, 'ssl'));
}

/** 清理项目根目录下带专用前缀的发布暂存目录或临时备份。 */
export async function removeManagedDirectory(
  projectRoot: string,
  directoryPath: string,
  prefix: string,
): Promise<void> {
  const safePath = assertManagedTemporaryDirectory(projectRoot, directoryPath, prefix);
  await fsp.rm(safePath, { force: true, recursive: true });
}

export async function cleanupBuildIntermediates(
  projectRoot: string,
  distDirectory: string,
  blobPath: string,
): Promise<void> {
  // 两种发布流程只清理固定直属产物，不接受任意调用方路径。
  const safeDist = assertDirectChild(projectRoot, distDirectory, "dist");
  const safeBlob = assertDirectChild(projectRoot, blobPath, "sea-prep.blob");
  const results = await Promise.allSettled([
    fsp.rm(safeDist, { force: true, recursive: true }),
    fsp.rm(safeBlob, { force: true }),
  ]);
  const failures = results.flatMap((result: PromiseSettledResult<void>): unknown[] =>
    result.status === 'rejected' ? [result.reason] : []);
  if (failures.length > 0) {
    throw new AggregateError(failures, `构建中间文件清理失败：${failures.map(errorMessage).join('；')}`);
  }
}
