# PocketHost

PocketHost 把静态站点、HTTP 反向代理和 WebSocket 消息服务放在同一个端口上，适合在本机或受控局域网中连接网页、展示终端和其他应用。Windows 和 Linux 的发行包自带 Node.js 运行时，配置和站点文件可在部署后替换。

## 下载并运行

在 [GitHub Releases](https://github.com/jasw555/WEB-PocketHost/releases) 选择已发布的版本，也可以使用本地构建的压缩包。

| 平台 | v1.0.1 压缩包 | 解压后启动 |
| --- | --- | --- |
| Windows x64 | `PocketHost-v1.0.1-windows-x64.zip` | `.\PocketHost.exe` |
| Linux x64（glibc） | `PocketHost-v1.0.1-linux-x64.tar.gz` | `./PocketHost` |

将站点的 `index.html` 和资源放入 `web/`。默认配置监听 `0.0.0.0:8080`，本机可打开 `http://127.0.0.1:8080/`，WebSocket 客户端连接 `ws://127.0.0.1:8080/ws`。只在本机使用时，将 `config.json` 的 `host` 改为 `127.0.0.1`。程序支持 `--version`，按 Ctrl+C 停止服务。

在 Windows 上测试 HTTPS 时，双击 `ssl/生成测试证书.exe`。它会在同一目录生成 `cert.pem` 和 `key.pem`。将 `config.json` 的 `https` 改为 `true` 后重启 PocketHost。代理、WebSocket 和证书配置见[使用手册](manual.md)。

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

| 目录 | 内容 |
| --- | --- |
| `bin/` | 可直接运行的程序、配置、手册和站点文件 |
| `artifacts/<版本>/` | 该版本的压缩包和 `SHA256SUMS.txt` |
| `.local/cache/` | 双平台构建可复用的 Node.js 压缩包、Linux 内核和工具安装包 |
| `.local/reports/` | 双平台构建的验证日志 |
| `.local/history/deployments/` | 双平台构建替换下来的旧部署。单平台构建发现旧 `bin/ssl/` 含有自备证书等文件时，也会把旧部署归档到这里 |

双平台构建需要 7-Zip 和系统 tar，首次运行时会下载工具。Windows 程序在本机验证，Linux 程序在 Debian 12 虚拟机内验证。重新构建前，请先停止 `bin/` 中运行的实例并备份自己的配置。如果 Windows 临时阻止旧部署归档，终端会显示备份的实际位置。

GitHub Actions 会检查每个 PR。推送到 `main` 后，Windows 和 Linux 构建机还会分别运行原生程序并打包。发布时更新 `package.json` 的 `version`，提交后推送对应的 Git 标签。例如 `1.0.0` 对应 `v1.0`，`1.0.1` 对应 `v1.0.1`。

```sh
git tag -a v1.0.1 -m "PocketHost v1.0.1"
git push origin v1.0.1
```

标签触发 Windows 和 Linux 两个原生构建任务。两端都通过程序版本、HTTP、WebSocket 和进程退出检查后，工作流才发布两个下载包和 `SHA256SUMS.txt`。在本机准备同样的附件，可在双平台构建后运行 `python scripts/packageRelease.py`（Python 3.11 或更高版本）。本版输出到 `artifacts/v1.0.1/`。
