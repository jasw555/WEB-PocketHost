# PocketHost 使用手册

## 启动与升级

解压所用平台的发行包。Windows 运行 `.\PocketHost.exe`，Linux x64 运行 `./PocketHost`。保留程序旁的 `config.json` 和 `web/`。用 `--version` 查看版本，用 Ctrl+C 停止服务。Linux 如果在复制后丢失执行权限，运行 `chmod +x PocketHost`。

| 位置 | 内容 |
| --- | --- |
| `config.json` | 监听地址、站点目录、代理和 WebSocket 设置，重启时读取 |
| `web/` | 自己的站点文件，入口是 `index.html`。初次解压时目录为空 |
| `build-info.json` | 程序版本、构建所用的 Node.js 版本和平台检查结果 |
| `ssl/` | 初次解压时只有 `生成测试证书.exe`。启用 HTTPS 时，证书和私钥也放在这里 |
| `logs/` | 服务首次启动时创建，进程需要写入权限 |

发布页上的 `SHA256SUMS.txt` 用于校验下载的压缩包。在 Windows 可用 `Get-FileHash .\PocketHost-v1.0.1-windows-x64.zip -Algorithm SHA256`。在 Linux 将清单和下载包放在同一目录，运行 `sha256sum --ignore-missing -c SHA256SUMS.txt`。升级时先停服务，解压新包到独立目录，再迁移自己的配置、站点、证书和需要保留的日志。

## 配置

随包提供的 `config.json` 如下。路径相对于程序所在目录。服务管理器可通过环境变量 `POCKETHOST_BASE_DIR` 指定另一部署目录。

```json
{
  "port": 8080,
  "host": "0.0.0.0",
  "https": false,
  "certPath": "./ssl/cert.pem",
  "keyPath": "./ssl/key.pem",
  "webDir": "./web",
  "wsPath": "/ws",
  "websocket": {
    "heartbeatInterval": 30000,
    "heartbeatTimeout": 10000,
    "maxPayload": 16777216,
    "maxBufferedAmount": 8388608
  },
  "proxy": [],
  "enableWeb": true,
  "enableWebsocket": true,
  "spaFallbackExclude": []
}
```

| 设置 | 行为 |
| --- | --- |
| `host`、`port` | `0.0.0.0` 监听所有 IPv4 网卡。仅本机使用时设为 `127.0.0.1`，这也是省略 `host` 时的默认值。端口可取 0～65535，0 让系统分配 |
| `https`、`certPath`、`keyPath` | 开启后，HTTP 和 WebSocket 一起切换为 HTTPS 和 WSS。证书须覆盖客户端使用的域名或 IP，并受客户端信任。将私钥保存在静态站点目录之外 |
| `enableWeb`、`webDir` | 提供静态文件和单页应用的首页回退。将前端构建结果放入此目录，日志放在独立的 `logs/` 目录 |
| `enableWebsocket`、`wsPath` | 启用消息服务并指定连接路径，默认 `/ws`。客户端应使用相同路径 |
| `proxy`、`spaFallbackExclude` | 配置 HTTP 代理和跳过首页回退的路径。代理路径与 WebSocket 路径自动排除 |
| `heartbeatInterval`、`heartbeatTimeout` | 位于 `websocket` 对象，单位为毫秒。服务默认每 30 秒检查连接，发起心跳后等候响应 10 秒 |
| `maxPayload`、`maxBufferedAmount` | 位于 `websocket` 对象，单位为字节。单条入站消息上限默认 16 MiB，目标连接的发送缓存超过默认 8 MiB 时终止慢连接 |

### 本机测试 HTTPS

1. 在 Windows 上双击 `ssl/生成测试证书.exe`（使用 .NET Framework 4.8）。工具在自身目录生成 `cert.pem` 和 `key.pem`。其中任一文件已存在时，工具会提示并保留原文件。
2. 将 `config.json` 中的 `https` 改为 `true`，重启 PocketHost，然后访问 `https://localhost:8080/`。WebSocket 地址为 `wss://localhost:8080/ws`。

这张自签名证书有效期为 365 天，适用于 `localhost`、`127.0.0.1` 和 `::1`。客户端需要信任该证书。局域网和正式部署请使用与访问域名或 IP 匹配的证书。

Linux 部署可将自己的 PEM 证书和私钥放入 `ssl/`。从源码开发时，也可以使用 OpenSSL 和 `pnpm run cert:generate` 生成本机测试证书，需要替换时运行 `pnpm run cert:renew`。

## 静态站点与 HTTP 代理

将 `index.html` 放在 `web/` 顶层后访问 `http://127.0.0.1:8080/`。刷新前端路由时，接受 HTML 的 GET 或 HEAD 请求可以回退到首页。缺少的脚本、样式和图片会返回 404。站点文件可直接替换，修改代理规则后需要重启。

以下配置片段把 `/api` 请求转发到本机的 9000 端口，并去掉上游路径的 `/api` 前缀。

```json
{
  "proxy": [
    {
      "context": "/api",
      "target": "http://127.0.0.1:9000",
      "changeOrigin": true,
      "pathRewrite": { "^/api": "" }
    }
  ]
}
```

代理先于静态文件匹配，路径按完整段比较，最长匹配优先。`context` 也可使用路径数组。省略 `pathRewrite` 时保留原始路径和查询参数。HTTP 代理与内置 WebSocket 服务各自处理自己的连接。

## WebSocket 收发

连接示例为 `ws://127.0.0.1:8080/ws?role=Screen&group=Hall`。局域网客户端将回环地址换成服务器地址。省略角色和分组时分别使用 `Anonymous` 和 `default`。这两个标签由客户端声明，接入不可信网络时应在网关处配置身份验证和访问控制。

普通文本和二进制消息会广播给所有连接。JSON 对象可用顶层 `role`、`group` 和 `excludeSelf` 筛选收件人。角色、分组区分大小写，两者同时出现时须同时匹配。合法 JSON 会紧凑序列化，路由字段保留在正文中。

假设 A 为 `Control/Hall`，B 为 `Screen/Hall`，C 为 `Screen/Lobby`，由 A 发送下表的消息。

| 消息 | 收件人 |
| --- | --- |
| `{"type":"refresh"}` | A、B、C |
| `{"role":"Screen","type":"refresh"}` | B、C |
| `{"group":"Hall","type":"refresh"}` | A、B |
| `{"role":"Screen","group":"Hall","type":"refresh"}` | B |
| `{"group":"Hall","excludeSelf":true,"type":"refresh"}` | B |
| `{"targetRole":"Screen","type":"refresh"}` | A、B、C |
| `{"role":123,"type":"refresh"}` | 无 |

`targetRole` 等自定义字段按业务数据转发。角色或分组传入非字符串、空字符串，或 `excludeSelf` 传入非布尔值时，服务丢弃该条消息并记录 `message_rejected`。

浏览器示例从当前页面取得主机和协议。在 HTTP 页面使用 WS，在 HTTPS 页面使用 WSS。

```javascript
const url = new URL('/ws', location.href);
url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
url.searchParams.set('role', 'Control');
url.searchParams.set('group', 'Hall');
const socket = new WebSocket(url);
socket.addEventListener('open', () => {
  socket.send(JSON.stringify({ role: 'Screen', group: 'Hall', type: 'refresh' }));
});
socket.addEventListener('message', (event) => console.log(event.data));
```

## 日志与排查

日志按天写入 `logs/`，单文件达到 20 MiB 后轮转，最多保留 30 个文件。文本消息会记录正文，二进制消息只记录长度，请按业务数据的访问权限管理日志。

| 现象 | 检查项 |
| --- | --- |
| 打开首页返回 404 | 确认实际部署目录、`enableWeb` 和 `web/index.html` |
| WebSocket 连接失败 | 核对 WS/WSS、端口、`wsPath`、证书信任和 `enableWebsocket` |
| 已连接但收不到消息 | 核对目标是否在线、标签的大小写及 `excludeSelf` |
| 代理返回 502 | 从服务器检查上游地址、端口、TLS 和响应超时 |
| 启动失败 | 查看终端或 `logs/` 中的第一条错误，检查端口占用、配置字段、证书和目录权限 |
