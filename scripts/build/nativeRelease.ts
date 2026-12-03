/** 在当前平台构建并实测可执行文件，成功后替换 bin 目录。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertProjectRoot, assertDirectChild, assertPublishTarget, assertRegularFile, assertSafeDirectoryTree, optionalDirectoryExists, readValidatedReleaseConfig, assertConfigResources, STAGING_PREFIX, assertStagingLayout, cleanupBuildIntermediates, removeManagedDirectory } from './artifacts';
import { acquireReleasePortLock, copyExistingLogs, publishStagingDirectory, type ReleasePortLock } from './publishNative';
import { runPostject, calculateSha256 } from './sea';
import { runSeaSmokeTest } from './smoke';
import { assertManagedTemporaryDirectory } from './artifacts';
import { EXECUTABLE_NAMES, RELEASE_TAG } from './targets';
const fsp = fs.promises;

/** 要求 dist/index.js 与 sea-prep.blob 已存在；成功后清理中间文件和旧备份。 */
export async function runRelease(): Promise<void> {
  if (process.platform !== "win32" && process.platform !== "linux") {
    throw new Error(`发布脚本仅支持 Windows 和 Linux，当前平台：${process.platform}`);
  }

  const projectRoot = path.resolve(__dirname, "../..");
  assertProjectRoot(projectRoot);

  // 所有可写、可删除路径都在流程开始时收敛为项目根目录的固定直属目标。
  const binDirectory = assertDirectChild(
    projectRoot,
    path.join(projectRoot, "bin"),
    "bin",
  );
  const configPath = assertDirectChild(
    projectRoot,
    path.join(projectRoot, "config.json"),
    "config.json",
  );
  const manualPath = assertDirectChild(projectRoot, path.join(projectRoot, "manual.md"), "manual.md");
  const webDirectory = assertDirectChild(
    projectRoot,
    path.join(projectRoot, "web"),
    "web",
  );
  const sslDirectory = assertDirectChild(
    projectRoot,
    path.join(projectRoot, "ssl"),
    "ssl",
  );
  const blobPath = assertDirectChild(
    projectRoot,
    path.join(projectRoot, "sea-prep.blob"),
    "sea-prep.blob",
  );
  const distDirectory = assertDirectChild(
    projectRoot,
    path.join(projectRoot, "dist"),
    "dist",
  );
  const bundledEntryPath = path.join(distDirectory, "index.js");

  await assertPublishTarget(binDirectory);
  await assertRegularFile(configPath, "config.json", true);
  await assertRegularFile(manualPath, "manual.md", true);
  await assertSafeDirectoryTree(webDirectory, "web 目录");
  await assertRegularFile(bundledEntryPath, "dist/index.js", true);
  await assertRegularFile(blobPath, "sea-prep.blob", true);

  const validatedConfig = readValidatedReleaseConfig(projectRoot);
  const hasSsl = validatedConfig.https && await optionalDirectoryExists(sslDirectory, "ssl 目录");
  await assertConfigResources(
    validatedConfig,
    projectRoot,
    webDirectory,
    sslDirectory,
    hasSsl,
  );
  console.log(`config.json 预检通过（WebSocket 路径：${validatedConfig.wsPath}）`);

  const sourceExecutable = await fsp.realpath(process.execPath);
  if (!path.isAbsolute(sourceExecutable)) {
    throw new Error(`Node.js 可执行文件必须是绝对路径：${sourceExecutable}`);
  }
  const sourceExecutableStat = await fsp.stat(sourceExecutable);
  if (!sourceExecutableStat.isFile() || sourceExecutableStat.size === 0) {
    throw new Error(`Node.js 可执行文件无效：${sourceExecutable}`);
  }

  let stagingDirectory: string | undefined;
  let releasePortLock: ReleasePortLock | undefined;
  try {
    stagingDirectory = await fsp.mkdtemp(path.join(projectRoot, STAGING_PREFIX));
    assertManagedTemporaryDirectory(projectRoot, stagingDirectory, STAGING_PREFIX);

    const executableName = process.platform === "win32" ? EXECUTABLE_NAMES.win32 : EXECUTABLE_NAMES.linux;
    const stagedExecutable = path.join(stagingDirectory, executableName);

    await fsp.copyFile(sourceExecutable, stagedExecutable, fs.constants.COPYFILE_EXCL);
    if (process.platform !== "win32") {
      await fsp.chmod(stagedExecutable, 0o755);
    }

    await runPostject(projectRoot, stagedExecutable, blobPath);
    await fsp.copyFile(
      configPath,
      path.join(stagingDirectory, "config.json"),
      fs.constants.COPYFILE_EXCL,
    );
    // 从根目录维护同一份手册，单平台包与双平台包使用相同的说明内容。
    await fsp.copyFile(manualPath, path.join(stagingDirectory, "manual.md"), fs.constants.COPYFILE_EXCL);
    await fsp.cp(webDirectory, path.join(stagingDirectory, "web"), {
      recursive: true,
      force: false,
      errorOnExist: true,
    });

    if (hasSsl) {
      await fsp.cp(sslDirectory, path.join(stagingDirectory, "ssl"), {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
    }

    await runSeaSmokeTest(stagedExecutable, validatedConfig);
    await fsp.writeFile(path.join(stagingDirectory, 'build-info.json'), JSON.stringify({
      version: RELEASE_TAG,
      node: process.version,
      builtAt: new Date().toISOString(),
      platforms: [{
        platform: `${process.platform === 'win32' ? 'windows' : 'linux'}-${process.arch}`,
        executable: executableName,
        smokeTest: 'passed',
      }],
    }, null, 2) + '\n');
    await assertStagingLayout(stagingDirectory, executableName, hasSsl, false);
    const sha256 = await calculateSha256(stagedExecutable);

    releasePortLock = await acquireReleasePortLock(
      validatedConfig.host,
      validatedConfig.port,
    );
    if (releasePortLock.skipped) {
      console.log("配置使用动态端口 0，跳过发布端口锁");
    } else {
      console.log(`发布端口锁已获取：${validatedConfig.host}:${validatedConfig.port}`);
    }

    releasePortLock.assertHeld();
    const hasLogs = await copyExistingLogs(
      projectRoot,
      binDirectory,
      stagingDirectory,
    );
    await assertStagingLayout(stagingDirectory, executableName, hasSsl, hasLogs);
    releasePortLock.assertHeld();

    // 带备份/恢复保护地提交目录切换；端口持续占用到新 bin 完全生效。
    await publishStagingDirectory(projectRoot, stagingDirectory, binDirectory);
    stagingDirectory = undefined;

    const finalExecutable = path.join(binDirectory, executableName);
    try {
      // 中间文件清理位于发布成功之后；清理失败不能破坏已经验证并提交的 bin。
      await cleanupBuildIntermediates(projectRoot, distDirectory, blobPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`警告：bin 已发布，但构建中间文件清理失败：${message}`);
    }
    console.log(`发布完成：${finalExecutable}`);
    console.log(`SHA-256：${sha256}`);
  } finally {
    try {
      await releasePortLock?.close();
    } finally {
      // 只有尚未提交的 staging 才会走这里；发布成功后变量已置空，绝不会删除 bin。
      if (stagingDirectory) {
        await removeManagedDirectory(projectRoot, stagingDirectory, STAGING_PREFIX);
      }
    }
  }
}
