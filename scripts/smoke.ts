/** Linux 虚拟机内的可执行文件测试入口。 */
import * as fs from 'node:fs';
import { validateConfig } from '../src/config';
import { runSeaSmokeTest } from './build/smoke';

const executable = process.argv[2];
const configFile = process.argv[3];
if (!executable || !configFile) throw new Error('用法：node smoke.cjs <可执行文件> <配置文件>');
const raw: unknown = JSON.parse(fs.readFileSync(configFile, 'utf8'));
void runSeaSmokeTest(executable, validateConfig(raw)).catch((error: unknown): void => {
  console.error(error);
  process.exitCode = 1;
});
