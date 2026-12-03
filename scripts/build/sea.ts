import { spawn } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { assertRegularFile } from './artifacts';

// 这两个值属于 Node.js SEA 注入协议，必须与当前 Node.js 识别的资源名和 fuse 一致。
const RESOURCE_NAME = "NODE_SEA_BLOB";

const SENTINEL_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

/** 用 postject 将 SEA 数据注入暂存的 Node.js 副本。 */
export async function runPostject(
  projectRoot: string,
  executablePath: string,
  blobPath: string,
): Promise<void> {

  const postjectCli = path.join(
    projectRoot,
    "node_modules",
    "postject",
    "dist",
    "cli.js",
  );
  await assertRegularFile(postjectCli, "本地 postject CLI", true);

  const args = [
    postjectCli,
    executablePath,
    RESOURCE_NAME,
    blobPath,
    "--sentinel-fuse",
    SENTINEL_FUSE,
  ];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: projectRoot,
      shell: false,
      stdio: "inherit",
      windowsHide: true,
    });

    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }

      const reason = signal ? `信号 ${signal}` : `退出码 ${String(code)}`;
      reject(new Error(`postject 注入失败（${reason}）`));
    });
  });
}

/** 流式读取原生单平台产物并返回大写 SHA-256，避免为摘要一次加载整个可执行文件。 */
export async function calculateSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const input = fs.createReadStream(filePath);

    input.once("error", reject);
    input.on("data", (chunk: string | Buffer): void => {
      hash.update(chunk);
    });
    input.once("end", () => resolve(hash.digest("hex").toUpperCase()));
  });
}
