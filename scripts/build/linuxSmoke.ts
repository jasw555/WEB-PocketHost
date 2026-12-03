/**
 * 在 Windows 构建机上用 QEMU 启动 Debian 12 内存系统，真实执行 Linux SEA 产物。
 * 不依赖 WSL/Docker，不挂载主机磁盘，不启用外部网络；HTTP/WS 测试只使用虚拟机回环地址。
 * QEMU、内核和系统库仅用于构建验证，不进入最终 bin。
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { download, run } from './buildTools';
import { EXECUTABLE_NAMES } from './targets';

/** name 是镜像内相对路径，data 是文件字节，mode 同时携带文件类型和权限位。 */
export interface InitramfsEntry { name: string; data: Buffer; mode: number }

/** Linux newc 格式：只包含调用方给出的普通文件，不展开归档中的路径。 */
export function createInitramfs(entries: InitramfsEntry[]): Buffer {
  const buffers: Buffer[] = [];
  // newc 的头部/文件名区和数据区分别补齐到 4 字节边界，尾部条目标记归档结束。
  const padding = (length: number): Buffer => Buffer.alloc((4 - length % 4) % 4);
  for (const [index, entry] of [...entries, { name: 'TRAILER!!!', data: Buffer.alloc(0), mode: 0 }].entries()) {
    if (entry.name.startsWith('/') || entry.name.split('/').includes('..') || entry.name.includes('\0')) {
      throw new Error(`非法 initramfs 路径：${entry.name}`);
    }
    const name = Buffer.from(`${entry.name}\0`);
    const fields = [index + 1, entry.mode, 0, 0, 1, 0, entry.data.length, 0, 0, 0, 0, name.length, 0];
    const header = Buffer.from(`070701${fields.map((value: number): string => value.toString(16).padStart(8, '0')).join('')}`);
    buffers.push(header, name, padding(header.length + name.length), entry.data, padding(entry.data.length));
  }
  return gzipSync(Buffer.concat(buffers), { level: 1 });
}

/** 优先使用显式指定的 7z.exe，否则查找系统默认安装位置；只读取，不安装任何软件。 */
async function sevenZip(): Promise<string> {
  const candidates = [process.env.POCKETHOST_7ZIP, path.join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe')];
  for (const candidate of candidates) {
    if (candidate && await fs.stat(candidate).then((stat): boolean => stat.isFile(), (): boolean => false)) return candidate;
  }
  throw new Error('Linux 隔离验证需要 7-Zip；请安装它，或通过 POCKETHOST_7ZIP 指定 7z.exe');
}

/**
 * 准备验证工具缓存：下载固定摘要的 QEMU、Debian 启动文件和 Node 所需的额外系统库。
 * QEMU 安装包只解压指定文件，不运行安装程序；若上游内容变化，摘要失败会中止构建。
 */
async function prepareVm(cache: string, work: string): Promise<{ qemu: string; kernel: string; initrd: string; libraries: InitramfsEntry[] }> {
  const downloads = path.join(cache, 'downloads');
  const installer = path.join(downloads, 'qemu.exe');
  const kernel = path.join(downloads, 'linux');
  const initrd = path.join(downloads, 'initrd.gz');
  await download('https://qemu.weilnetz.de/w64/qemu-w64-setup-20260811.exe', installer,
    '5bcf9eed634e8575a37b74f445af41a2fe4106da512d0c30c368301d4c105037fdfab40a5287367a28a957624cddebbc8c07e16c88ab6634f554cdf3d16bf543', 'sha512', 206615928);
  const qemuRoot = path.join(work, 'qemu');
  await fs.mkdir(qemuRoot, { recursive: true });
  await run(await sevenZip(), ['x', installer, `-o${qemuRoot}`, '-y', 'qemu-system-x86_64.exe', '*.dll', 'share/*'], cache);
  const debian = 'https://deb.debian.org/debian';
  const boot = `${debian}/dists/bookworm/main/installer-amd64/current/images/netboot/debian-installer/amd64`;
  await download(`${boot}/linux`, kernel, 'd8808aa4ca188560da1e6d749dcb930c87a5fd8b11ebff1f3fa6d728af35203d');
  await download(`${boot}/initrd.gz`, initrd, 'cb24a28a5ba13dfb22e6e75bdd8ab997dbdee6e3ec6c1102f6c7f93044bd817d');
  const libraries: InitramfsEntry[] = [];
  const packages = [
    { name: 'libstdc++6', sha: '5cd3171216d4ab0fc911cfe9c35509bf2dd8f47761c43b7f6a4296701551a24d', source: 'usr/lib/x86_64-linux-gnu/libstdc++.so.6.0.30', target: 'lib/x86_64-linux-gnu/libstdc++.so.6' },
    { name: 'libgcc-s1', sha: '3016e62cb4b7cd8038822870601f5ed131befe942774d0f745622cc77d8a88f7', source: 'lib/x86_64-linux-gnu/libgcc_s.so.1', target: 'lib/x86_64-linux-gnu/libgcc_s.so.1' },
  ];
  for (const pkg of packages) {
    const archive = path.join(downloads, `${pkg.name}.deb`);
    await download(`${debian}/pool/main/g/gcc-12/${pkg.name}_12.2.0-14+deb12u1_amd64.deb`, archive, pkg.sha);
    const unpacked = path.join(work, pkg.name);
    await fs.mkdir(unpacked, { recursive: true });
    await run('tar', ['-xf', archive, '-C', unpacked, 'data.tar.xz'], cache);
    await run('tar', ['-xf', path.join(unpacked, 'data.tar.xz'), '-C', unpacked, `./${pkg.source}`], cache);
    libraries.push({ name: pkg.target, data: await fs.readFile(path.join(unpacked, pkg.source)), mode: 0o100755 });
  }
  return { qemu: path.join(qemuRoot, 'qemu-system-x86_64.exe'), kernel, initrd, libraries };
}

/**
 * 组装测试镜像、启动虚拟机并检查本次测试的唯一成功标记。
 * @param cache 保存已下载的安装包、内核和内存盘。
 * @param work 当前构建工作目录，用于解压工具、生成镜像并记录启动日志。
 * @param runtime Linux Node，用于执行测试脚本；被测 PocketHost 自身不依赖这个 Node。
 * @param executable 注入完成的 Linux SEA 程序。
 * @param probe ncc 打包后的独立测试脚本，与 Windows 复用同一套冒烟逻辑。
 * @param config 序列化后的隔离测试配置，不是要覆盖到 bin 的部署配置。
 */
export async function runLinuxSmoke(cache: string, work: string, runtime: string, executable: string, probe: string, config: string): Promise<void> {
  const vm = await prepareVm(cache, work);
  const nonce = randomUUID();
  // init 先挂载最小运行环境，再执行 probe；将其退出码写入串口后关闭虚拟机。
  const init = `#!/bin/sh
export PATH=/bin:/sbin:/usr/bin:/usr/sbin
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev
mkdir -p /tmp /run
ip link set lo up
echo 'Linux 验证环境已启动'
/node /smoke.cjs /${EXECUTABLE_NAMES.linux} /config.json
result=$?
echo 'POCKETHOST_LINUX_${nonce}_RESULT='"$result"
poweroff -f
`;
  const entries: InitramfsEntry[] = [
    { name: 'init', data: Buffer.from(init), mode: 0o100755 },
    { name: 'node', data: await fs.readFile(runtime), mode: 0o100755 },
    { name: EXECUTABLE_NAMES.linux, data: await fs.readFile(executable), mode: 0o100755 },
    { name: 'smoke.cjs', data: await fs.readFile(probe), mode: 0o100644 },
    { name: 'config.json', data: Buffer.from(config), mode: 0o100644 },
    ...vm.libraries,
  ];
  const initrd = path.join(work, 'linux-smoke-initrd.gz');
  // 在 Debian 基础镜像后追加本次文件，覆盖 init 并放入程序、测试脚本和配置。
  await fs.writeFile(initrd, Buffer.concat([await fs.readFile(vm.initrd), createInitramfs(entries)]));
  console.log('正在启动 Debian 12 内存系统，验证 Linux x64 程序（不挂载主机磁盘、不启用网络）…');
  const output = await run(vm.qemu, [
    // TCG 为软件模拟；串口写 stdout；无图形界面、无网卡且不添加任何磁盘驱动器。
    '-machine', 'pc', '-accel', 'tcg', '-cpu', 'max', '-smp', '2', '-m', '1536',
    '-kernel', vm.kernel, '-initrd', initrd, '-append', 'console=ttyS0 quiet panic=-1 rdinit=/init',
    '-display', 'none', '-serial', 'stdio', '-monitor', 'none', '-nic', 'none', '-no-reboot',
  ], work, 300_000);
  await fs.writeFile(path.join(work, 'linux-smoke.log'), output);
  // QEMU 正常退出不足以证明应用测试成功，必须找到本次 nonce 对应的零退出码。
  if (!output.includes(`POCKETHOST_LINUX_${nonce}_RESULT=0`)) throw new Error(`Linux 可执行文件实测失败：\n${output.slice(-15_000)}`);
  console.log(output.split(/\r?\n/u).filter((line: string): boolean => /通过|Linux 验证|POCKETHOST_LINUX/u.test(line)).join('\n'));
}
