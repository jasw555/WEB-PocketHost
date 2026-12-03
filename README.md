# PocketHost

PocketHost 把静态站点、HTTP 反向代理和 WebSocket 消息服务放在同一个端口上，适合在本机或受控局域网中连接网页、展示终端和其他应用。Windows 和 Linux 的发行包自带 Node.js 运行时，配置和站点文件可在部署后替换。

## 下载并运行

从 [GitHub Releases](https://github.com/jasw555/WEB-PocketHost/releases) 下载对应平台的压缩包。

| 平台 | v1.0 下载文件 | 解压后启动 |
| --- | --- | --- |
| Windows x64 | `PocketHost-v1.0-windows-x64.zip` | `.\PocketHost.exe` |
| Linux x64（glibc） | `PocketHost-v1.0-linux-x64.tar.gz` | `./PocketHost` |

将站点的 `index.html` 和资源放入 `web/`。默认配置监听 `0.0.0.0:8080`，本机可打开 `http://127.0.0.1:8080/`，WebSocket 客户端连接 `ws://127.0.0.1:8080/ws`。只在本机使用时，将 `config.json` 的 `host` 改为 `127.0.0.1`。程序支持 `--version`，按 Ctrl+C 停止服务。

[使用手册](manual.md) 包含配置参考、代理示例、WebSocket 收发规则、HTTPS 配置和升级步骤。

## 源码开发

使用 Node.js 24、pnpm 11 和 OpenSSL。包管理器的精确版本记录在 `package.json` 中。

```sh
pnpm install --frozen-lockfile
pnpm start
```

| 命令 | 用途 |
| --- | --- |
| `pnpm run check` | TypeScript 类型检查 |
| `pnpm test` | 模块和集成测试，含 HTTP、TLS、WebSocket 及发布回滚 |
| `pnpm run cert:generate` | 为 localhost 生成开发证书，文件保存在 `ssl/` |
| `pnpm run release:native` | 在 Windows 或 Linux 构建并运行当前平台的可执行文件 |
| `pnpm run release` | 在 Windows x64 上同时构建 Windows x64 和 Linux x64 两个程序 |

服务入口在 `src/index.ts`。HTTP 处理在 `src/httpService.ts`，WebSocket 路由在 `src/websocket.ts`，两者共用 `src/config.ts` 中的部署配置。发布脚本和可执行文件的启动检查在 `scripts/build/`。

## 构建与发布

本机构建输出到 `bin/`。双平台命令需要 7-Zip、系统 tar 和首次下载构建工具的网络连接。Windows 程序就地验证，Linux 程序在 Debian 12 虚拟机内验证。构建报告写入 `build-reports/`。在已有部署目录上重新构建前，请先停止其中运行的实例并保留自己的配置。双平台构建会把旧目录移入 `releases/`。如果 Windows 临时阻止归档，终端会给出旧版备份的位置。

GitHub Actions 会检查每个 PR。推送到 `main` 后，Windows 和 Linux 构建机还会分别运行原生程序并打包。发布时更新 `package.json` 的 `version`，提交后推送对应的 Git 标签。例如 `1.0.0` 对应 `v1.0`，`1.0.1` 对应 `v1.0.1`。

```sh
git tag -a v1.0 -m "PocketHost v1.0"
git push origin v1.0
```

标签触发 Windows 和 Linux 两个原生构建任务。两端都通过程序版本、HTTP、WebSocket 和进程退出检查后，工作流才发布两个下载包和 `SHA256SUMS.txt`。在本机准备同样的附件，可在双平台构建后运行 `python scripts/packageRelease.py`（Python 3.11 或更高版本），输出目录为 `artifacts/`。
