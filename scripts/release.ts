import * as path from 'node:path';
import { runRelease } from './build/nativeRelease';
export { runRelease } from './build/nativeRelease';
export { copyExistingLogs, acquireReleasePortLock } from './build/publishNative';
export { createSeaSmokeConfig } from './build/smoke';
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  void runRelease().catch((error: unknown): void => { console.error('发布失败：', error); process.exitCode = 1; });
}
