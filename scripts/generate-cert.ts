/** 为 localhost、127.0.0.1 和 ::1 生成开发证书。 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const fsp = fs.promises;
const CERTIFICATE_DAYS = 365;
const STAGING_PREFIX = ".cert-staging-";

interface OpenSslResult {
  readonly stderr: string;
  readonly stdout: string;
}

/** 标记回滚不完整，通知最外层保留暂存目录中的旧文件，不执行常规清理。 */
class CertificateRecoveryError extends AggregateError {
  constructor(errors: readonly unknown[], stagingDirectory: string) {
    super(errors, `证书安装失败且旧文件未完全恢复，已保留恢复目录：${stagingDirectory}`);
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** 以参数数组调用本机 OpenSSL，保留 stderr 诊断；不会拼接 shell 命令或安装 OpenSSL。 */
function runOpenSsl(args: readonly string[]): Promise<OpenSslResult> {
  return new Promise((resolve, reject): void => {
    execFile(
      "openssl",
      [...args],
      { encoding: "utf8", windowsHide: true },
      (error, stdout, stderr): void => {
        if (error) {
          const detail = stderr.trim() || error.message;
          reject(new Error(`OpenSSL 执行失败：${detail}`, { cause: error }));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

async function assertSafeSslDirectory(sslDirectory: string): Promise<void> {
  try {
    const stats = await fsp.lstat(sslDirectory);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(`ssl 路径必须是普通目录，不能是符号链接：${sslDirectory}`);
    }
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
    await fsp.mkdir(sslDirectory, { recursive: false });
  }
}

/** 返回目标是否已有文件；已有文件仅在 --force 时可替换，链接和非文件始终拒绝。 */
async function assertReplaceableFile(
  filePath: string,
  force: boolean,
): Promise<boolean> {
  try {
    const stats = await fsp.lstat(filePath);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new Error(`证书目标必须是普通文件：${filePath}`);
    }
    if (!force) {
      throw new Error(
        `目标已存在：${filePath}\n如需重建，请执行 npm run cert:renew`,
      );
    }
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}

/**
 * 把证书和私钥作为一组安装：先备份旧文件，再分别改名提交两个新文件。
 * 文件系统没有两文件同时改名操作，因此用四个状态标记记录进度，失败时逐项恢复。
 */
async function installCertificatePair(
  stagedCertificate: string,
  stagedKey: string,
  certificatePath: string,
  keyPath: string,
  certificateExists: boolean,
  keyExists: boolean,
): Promise<void> {
  const stagingDirectory = path.dirname(stagedCertificate);
  const previousCertificate = path.join(stagingDirectory, "previous-cert.pem");
  const previousKey = path.join(stagingDirectory, "previous-key.pem");
  let certificateBackedUp = false;
  let keyBackedUp = false;
  let certificateInstalled = false;
  let keyInstalled = false;

  try {
    // 旧文件先移入同一文件系统中的暂存目录；任一步失败都能恢复原证书对。
    if (certificateExists) {
      await fsp.rename(certificatePath, previousCertificate);
      certificateBackedUp = true;
    }
    if (keyExists) {
      await fsp.rename(keyPath, previousKey);
      keyBackedUp = true;
    }

    await fsp.rename(stagedKey, keyPath);
    keyInstalled = true;
    await fsp.rename(stagedCertificate, certificatePath);
    certificateInstalled = true;
  } catch (error) {
    const recoveryErrors: unknown[] = [];
    // 两个文件独立恢复；其中一个被占用不能阻止另一个恢复，也不能删除剩余备份。
    for (const file of [
      { target: certificatePath, backup: previousCertificate, installed: certificateInstalled, backedUp: certificateBackedUp },
      { target: keyPath, backup: previousKey, installed: keyInstalled, backedUp: keyBackedUp },
    ]) {
      try {
        if (file.installed) await fsp.rm(file.target, { force: true });
        if (file.backedUp) await fsp.rename(file.backup, file.target);
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    if (recoveryErrors.length > 0) {
      throw new CertificateRecoveryError([error, ...recoveryErrors], stagingDirectory);
    }
    throw error;
  }
}

/**
 * 生成 → 校验有效期/私钥 → 比较公钥 → 成对安装。
 * 安装失败会尝试恢复原文件；恢复也失败时保留备份并明确报错。
 * @param force 是否允许替换已有证书和私钥，命令行仅由显式 --force 开启。
 * @param projectRoot 项目根目录，默认取本脚本父目录；测试可注入独立临时目录。
 */
export async function generateCertificate(
  force: boolean,
  projectRoot: string = path.resolve(__dirname, ".."),
): Promise<void> {
  const sslDirectory = path.join(projectRoot, "ssl");
  const certificatePath = path.join(sslDirectory, "cert.pem");
  const keyPath = path.join(sslDirectory, "key.pem");

  await assertSafeSslDirectory(sslDirectory);
  const certificateExists = await assertReplaceableFile(certificatePath, force);
  const keyExists = await assertReplaceableFile(keyPath, force);

  // 先在受控暂存目录中生成并验证，避免 OpenSSL 失败时留下半套证书。
  const stagingDirectory = await fsp.mkdtemp(
    path.join(sslDirectory, STAGING_PREFIX),
  );
  const stagedCertificate = path.join(stagingDirectory, "cert.pem");
  const stagedKey = path.join(stagingDirectory, "key.pem");
  let preserveStaging = false;

  try {
    await runOpenSsl([
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-sha256",
      "-nodes",
      "-days",
      String(CERTIFICATE_DAYS),
      "-keyout",
      stagedKey,
      "-out",
      stagedCertificate,
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1",
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-addext",
      "keyUsage=critical,digitalSignature,keyEncipherment",
      "-addext",
      "extendedKeyUsage=serverAuth",
    ]);

    await runOpenSsl([
      "x509",
      "-in",
      stagedCertificate,
      "-noout",
      "-checkend",
      "0",
    ]);
    await runOpenSsl(["pkey", "-in", stagedKey, "-check", "-noout"]);

    const certificatePublicKey = await runOpenSsl([
      // 证书和私钥分别能解析不代表配对正确，比较它们导出的公钥后才提交。
      "x509",
      "-in",
      stagedCertificate,
      "-pubkey",
      "-noout",
    ]);
    const privateKeyPublicKey = await runOpenSsl([
      "pkey",
      "-in",
      stagedKey,
      "-pubout",
    ]);
    if (certificatePublicKey.stdout.trim() !== privateKeyPublicKey.stdout.trim()) {
      throw new Error("生成的证书与私钥不匹配");
    }

    if (process.platform !== "win32") {
      await fsp.chmod(stagedKey, 0o600);
    }

    await installCertificatePair(
      stagedCertificate,
      stagedKey,
      certificatePath,
      keyPath,
      certificateExists,
      keyExists,
    );

    console.log(`本地自签名证书已生成（有效期 ${CERTIFICATE_DAYS} 天）：`);
    console.log(`证书：${certificatePath}`);
    console.log(`私钥：${keyPath}`);
    console.log("覆盖地址：localhost、127.0.0.1、::1");
    console.log("使用前请把 config.json 的 https 改为 true，然后重启服务。");
  } catch (error) {
    preserveStaging = error instanceof CertificateRecoveryError;
    throw error;
  } finally {
    // 普通成功/失败均清理生成材料；若旧文件未完全恢复，则留下备份供人工恢复。
    if (!preserveStaging) await fsp.rm(stagingDirectory, { recursive: true, force: true });
  }
}

function isDirectExecution(): boolean {
  if (typeof process.argv[1] !== "string") return false;
  return path.resolve(process.argv[1]) === path.resolve(__filename);
}

if (isDirectExecution()) {
  const args = process.argv.slice(2);
  const unknownArgs = args.filter((arg): boolean => arg !== "--force");
  if (unknownArgs.length > 0) {
    console.error(`不支持的参数：${unknownArgs.join(", ")}`);
    process.exitCode = 1;
  } else {
    void generateCertificate(args.includes("--force")).catch(
      (error: unknown): void => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`证书生成失败：${message}`);
        process.exitCode = 1;
      },
    );
  }
}
