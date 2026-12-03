/** 持有发布端口锁期间迁移日志并切换部署目录，切换失败时恢复备份。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as net from 'node:net';
import { randomUUID } from 'node:crypto';
import { assertProjectRoot, assertDirectChild, assertPublishTarget, assertSafeDirectoryTree, assertManagedTemporaryDirectory, ensureLocalDirectory, optionalDirectoryExists, removeManagedDirectory, CERTIFICATE_TOOL, STAGING_PREFIX, BACKUP_PREFIX, isErrnoException, isMissing, errorMessage } from './artifacts';
const fsp = fs.promises;

/**
 * 发布提交窗口持有的 TCP 端口锁。
 *
 * `assertHeld` 用于在日志复制和目录交换前再次确认监听句柄仍然有效；`close` 可重复
 * 调用，便于发布流程无论在哪一步失败都在 finally 中安全释放资源。
 */
export interface ReleasePortLock {
  readonly skipped: boolean;
  assertHeld(): void;
  close(): Promise<void>;
}

/**
 * 占用应用配置的固定监听地址，作为最终发布提交窗口的互斥锁。
 *
 * 这不是跨机器锁，而是利用与 PocketHost 相同的 host/port 绑定规则：旧服务仍在
 * 运行时会得到 EADDRINUSE；锁持有期间，旧版本或其他进程也无法抢在目录交换前
 * 重新监听该端口。端口 0 由操作系统在每次启动时动态分配，不存在稳定的冲突目标，
 * 因此直接返回可关闭的空锁。
 * 检查只覆盖本次配置的监听地址；旧服务使用其他端口时需要先手动停止。
 */
export async function acquireReleasePortLock(
  host: string,
  port: number,
): Promise<ReleasePortLock> {
  if (typeof host !== "string" || !host.trim()) {
    throw new Error("发布端口锁 host 必须是非空字符串");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`发布端口锁 port 必须是 0 到 65535 的整数：${String(port)}`);
  }

  if (port === 0) {
    return {
      skipped: true,
      assertHeld: (): void => undefined,
      close: async (): Promise<void> => undefined,
    };
  }

  const normalizedHost = host.trim();
  const server = net.createServer((socket): void => {
    // 端口锁不提供业务服务；立即销毁误连连接，避免其阻塞 server.close()。
    socket.destroy();
  });
  let unexpectedError: Error | undefined;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener("listening", onListening);
      const detail = isErrnoException(error) && error.code === "EADDRINUSE"
        ? "端口已被占用，请先停止旧服务"
        : error.message;
      reject(
        new Error(
          `无法获取发布端口锁 ${normalizedHost}:${port}：${detail}`,
          { cause: error },
        ),
      );
    };
    const onListening = (): void => {
      server.removeListener("error", onError);
      resolve();
    };

    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen({ host: normalizedHost, port, exclusive: true });
    } catch (error) {
      server.removeListener("error", onError);
      server.removeListener("listening", onListening);
      reject(
        new Error(
          `无法获取发布端口锁 ${normalizedHost}:${port}：${errorMessage(error)}`,
          { cause: error },
        ),
      );
    }
  });

  // 监听成功后的异常必须被记录，避免无监听器 error 事件直接终止发布进程；提交前
  // 的 assertHeld 会把锁丢失转换成正常发布失败，使旧 bin 保持不变。
  server.on("error", (error: Error): void => {
    unexpectedError = error;
  });

  let closePromise: Promise<void> | undefined;
  return {
    skipped: false,
    assertHeld: (): void => {
      if (unexpectedError) {
        throw new Error(`发布端口锁意外失效：${normalizedHost}:${port}`, {
          cause: unexpectedError,
        });
      }
      if (!server.listening) {
        throw new Error(`发布端口锁已失效：${normalizedHost}:${port}`);
      }
    },
    close: (): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error?: Error): void => {
          if (error) reject(error);
          else resolve();
        });
      });
      return closePromise;
    },
  };
}

/**
 * 将上一版 bin 中的历史日志复制到候选发布目录。
 *
 * 日志属于运行数据，不是构建输入：不存在时不创建空目录；存在时则在复制前校验
 * 源目录、复制后校验候选目录，只允许真实目录和普通文件。复制源和目标还分别锁定
 * 为 bin/logs 与 staging/logs，避免未来调用方把递归复制扩大到发布边界之外。
 * 任一校验或复制失败都会在目录提交前抛错，外层 finally 只清理 staging，旧 bin
 * 因而仍完整保留。
 */
export async function copyExistingLogs(
  projectRoot: string,
  binDirectory: string,
  stagingDirectory: string,
): Promise<boolean> {
  assertProjectRoot(projectRoot);

  const safeBin = assertDirectChild(projectRoot, binDirectory, "bin");
  const safeStaging = assertManagedTemporaryDirectory(
    projectRoot,
    stagingDirectory,
    STAGING_PREFIX,
  );
  const sourceLogs = assertDirectChild(
    safeBin,
    path.join(safeBin, "logs"),
    "logs",
  );
  const stagedLogs = assertDirectChild(
    safeStaging,
    path.join(safeStaging, "logs"),
    "logs",
  );

  await assertPublishTarget(safeBin);
  await assertSafeDirectoryTree(safeStaging, "发布暂存目录");

  const hasExistingLogs = await optionalDirectoryExists(sourceLogs, "bin/logs");
  if (!hasExistingLogs) return false;

  await fsp.cp(sourceLogs, stagedLogs, {
    recursive: true,
    force: false,
    errorOnExist: true,
  });

  // 复制后再检查实际落盘内容，覆盖源目录在校验与复制之间发生变化的情况。
  await assertSafeDirectoryTree(stagedLogs, "暂存 logs 目录");
  return true;
}

/** 调用方必须已经持有所需端口锁；此函数只负责目录切换、回滚和旧备份清理。 */
export async function publishStagingDirectory(
  projectRoot: string,
  stagingDirectory: string,
  binDirectory: string,
): Promise<void> {
  /*
   * 发布提交采用同一父目录内的 rename：先把旧 bin 移到唯一备份，再把已冒烟的
   * staging 改名为 bin。第二步失败时立即恢复旧 bin；若恢复也失败，则保留备份路径
   * 并通过 AggregateError 同时报告两个错误，避免误报为“旧版本已丢失”。
   */
  const safeStaging = assertManagedTemporaryDirectory(
    projectRoot,
    stagingDirectory,
    STAGING_PREFIX,
  );
  const safeBin = assertDirectChild(projectRoot, binDirectory, "bin");
  const backupDirectory = assertManagedTemporaryDirectory(
    projectRoot,
    path.join(projectRoot, `${BACKUP_PREFIX}${process.pid}-${randomUUID()}`),
    BACKUP_PREFIX,
  );

  let oldBinMoved = false;
  try {
    await fsp.rename(safeBin, backupDirectory);
    oldBinMoved = true;
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
  }

  try {
    await fsp.rename(safeStaging, safeBin);
  } catch (publishError) {
    if (oldBinMoved) {
      try {
        await fsp.rename(backupDirectory, safeBin);
      } catch (restoreError) {
        throw new AggregateError(
          [publishError, restoreError],
          `发布失败，旧 bin 位于备份目录：${backupDirectory}`,
        );
      }
    }

    throw publishError;
  }

  if (oldBinMoved) {
    // 新 bin 已经生效，旧备份清理失败只告警，不回滚一个已验证成功的版本。
    try {
      const ssl = path.join(backupDirectory, 'ssl');
      if (await optionalDirectoryExists(ssl, '旧 ssl 目录') &&
          (await fsp.readdir(ssl)).some(name => name !== CERTIFICATE_TOOL)) {
        const deployments = await ensureLocalDirectory(projectRoot, 'history/deployments');
        const archive = path.join(deployments, `native-${randomUUID()}`);
        await fsp.rename(backupDirectory, archive);
        console.log(`含自有 TLS 文件的上一版部署已归档：${archive}`);
      } else {
        await removeManagedDirectory(projectRoot, backupDirectory, BACKUP_PREFIX);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`新 bin 已发布，旧备份仍在 ${backupDirectory}：${message}`);
    }
  }
}
