import { runReleaseAll } from './build/releaseAll';
void runReleaseAll().catch((error: unknown): void => { console.error('双平台发布失败：', error); process.exitCode = 1; });
