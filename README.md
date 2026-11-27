# chrome-cdp-bridge

> 用 Chrome 扩展 + 本地桥接服务，把「任意标签页」的控制权交给 Agent / 脚本。
> 不依赖 `--remote-debugging-port`，不需要复制用户配置，不需要重启浏览器。

---

## 为什么做这个项目

新版 Chrome（**136+**）出于安全考虑，禁止在默认用户配置目录上开启远程调试端口
（`--remote-debugging-port` 会被忽略）。同时，Chrome 扩展也没有任何 API 能监听 TCP 端口。

于是换了个思路：

- 扩展拥有 `debugger` 权限后，可以调用 **`chrome.debugger`** API，对指定标签页获得
  **完整的 CDP（Chrome DevTools Protocol）控制权**——读 DOM、执行 JS、派发真实鼠标/键盘事件、
  截图、抓网络请求都可以。
- 但扩展无法被外部直接调用，所以再加一个 **本地 WebSocket 桥接服务**，
  把「HTTP 请求」翻译成「发给扩展的命令」。

这样就能在**用户已登录、已开着的 Chrome** 里做自动化，而不用另起一个干净配置。

---

## 架构

```
┌──────────────┐   HTTP POST /cmd    ┌──────────────────┐   WebSocket    ┌─────────────────────┐
│ Agent / 脚本 │ ──────────────────▶ │  本地桥接服务     │ ◀────────────▶ │  Chrome 扩展         │
│  (curl/Node) │ ◀────────────────── │  server.js       │   ws://.../ws  │  background.js       │
└──────────────┘   JSON 响应          │  127.0.0.1:8765  │                │  chrome.debugger     │
                                      └──────────────────┘                └──────────┬──────────┘
                                                                                     │ CDP
                                                                                     ▼
                                                                          ┌─────────────────────┐
                                                                          │ 目标标签页 (任意网页) │
                                                                          └─────────────────────┘
```

数据流：

1. Agent 向 `POST /cmd` 发送 `{ cmd, tabId, ... }`。
2. `server.js` 分配一个自增 `id`，通过 WebSocket 转发给扩展，并挂起一个 Promise。
3. 扩展用 `chrome.debugger.sendCommand` 执行对应 CDP 命令，把结果回包。
4. `server.js` 按 `id` 找到 Promise，把结果作为 HTTP 响应返回。

---

## 目录结构

```
chrome-bridge/
├── server.js                 # 本地桥接服务（HTTP + WebSocket）
├── install-extension.js      # 一键启动 Chrome 并自动加载扩展
├── package.json              # 依赖：ws
├── start-bridge.ps1          # Windows 一键后台启动脚本
├── .gitignore
├── README.md
└── extension/                # Chrome 扩展（Manifest V3）
    ├── manifest.json         # 权限、入口、图标配置
    ├── background.js         # Service Worker：连桥接、执行 CDP、更新角标
    ├── popup.html            # 点击图标弹出的状态面板
    └── popup.js              # 面板逻辑：查状态、渲染、每秒刷新
```

---

## 快速开始

### 1. 启动桥接服务

```bash
cd chrome-bridge
npm install
npm start
```

看到下面两行即成功：

```
[bridge] listening on http://127.0.0.1:8765
[bridge] waiting for extension to connect at ws://127.0.0.1:8765/ws
```

Windows 也可以右键运行 `start-bridge.ps1`，它会在后台常驻并写日志到 `server.log`。

### 2. 加载扩展

1. Chrome 地址栏打开 `chrome://extensions`
2. 打开右上角 **开发者模式**
3. 点击 **加载已解压的扩展程序**，选择本项目的 `extension/` 目录

加载后扩展会自动连接桥接服务：

| 状态 | 图标角标 | 悬停提示 |
| --- | --- | --- |
| 已连接 | 🟢 绿点 | OC CDP Bridge · 已连接 |
| 未连接 | ⚪ 灰点 | OC CDP Bridge · 未连接（点击查看） |

点击图标可查看：桥接地址、已处理命令数、最近命令、连接时长、最近错误，并可手动重连。

### 3. 验证

```bash
curl http://127.0.0.1:8765/health
# {"ok":true,"extensionConnected":true}
```

---

## 一键启动（自动加载扩展）

不想每次手动点「加载已解压的扩展程序」，可以直接跑：

```bash
node install-extension.js
# 或
npm run install-ext
```

脚本会依次完成：

1. 检测桥接服务，未运行时在后台拉起
2. 用独立配置目录 `.chrome-profile` 启动 Chrome，并带上 `--load-extension=<扩展目录>`
3. 轮询 `/health`，确认扩展已成功连接

常用参数：

| 参数 | 说明 |
| --- | --- |
| `--url=<地址>` | 启动后打开的页面，默认 `about:blank` |
| `--profile=<目录>` | 指定配置目录，默认 `./.chrome-profile` |
| `--chrome=<路径>` | 指定 Chrome 可执行文件 |
| `--no-bridge` | 不自动启动桥接服务 |
| `--wait=<秒>` | 等待扩展连接的超时，默认 20 秒 |

示例：

```bash
node install-extension.js --url=https://www.bilibili.com
node install-extension.js --profile=./automation-profile --wait=30
```

> **重要说明（2026 实测，Chrome 158）**
> - Google 官方 Chrome 自 **137** 起移除了 `--load-extension`，该参数会被静默忽略，
>   日志只有一行 `--load-extension is not allowed in Google Chrome, ignoring`。
>   因此 `install-extension.js` **只在 Chromium / Chrome for Testing 上有效**，
>   在官方 Chrome 上请改用手动「加载已解压」或企业策略安装。
> - 这是「启动时加载」，不是把扩展永久装进你日常 Chrome 的默认配置。
>   Chrome 出于安全考虑，不允许第三方程序静默安装扩展到默认配置。
> - 独立配置目录是全新的浏览器环境，**首次需要重新登录网站**。
> - 若想装进日常 Chrome，仍需手动「加载已解压的扩展程序」一次（之后会保留），
>   或使用企业策略 `ExtensionSettings` 强制安装（需把扩展打包成 `.crx` 并提供更新源）。

---

## HTTP API

### `GET /health`

健康检查。

```json
{ "ok": true, "extensionConnected": true }
```

### `POST /cmd`

发送一条命令给扩展。请求体为 JSON，响应为 `{ "ok": true, "result": ... }`。

```bash
curl -X POST http://127.0.0.1:8765/cmd \
  -H "Content-Type: application/json" \
  -d '{"cmd":"tabs","query":{"url":"*://*.bilibili.com/*"}}'
```

---

## 命令参考

| `cmd` | 参数 | 说明 |
| --- | --- | --- |
| `ping` | — | 心跳，返回 `"pong"` |
| `status` | — | 返回扩展连接状态、命令计数、角标文本等 |
| `tabs` | `query?` | 列出标签页，`query` 语法同 `chrome.tabs.query` |
| `attach` | `tabId` | 手动附着调试器 |
| `detach` | `tabId` | 手动断开调试器（移除黄条） |
| `cdp` | `tabId`, `method`, `params?` | 执行任意 CDP 命令 |
| `eval` | `tabId`, `expression`, `awaitPromise?` | 在页面中执行 JS 并返回值 |
| `navigate` | `tabId`, `url` | 让标签页跳转到指定地址 |
| `activate` | `tabId`, `windowId?` | 激活标签页，可同时聚焦窗口 |

### 常用 CDP 示例

**读取页面标题 / 地址：**

```json
{ "cmd": "eval", "tabId": 123, "expression": "({url: location.href, title: document.title})" }
```

**派发真实鼠标点击：**

```json
{ "cmd": "cdp", "tabId": 123, "method": "Input.dispatchMouseEvent",
  "params": { "type": "mousePressed", "x": 300, "y": 200, "button": "left", "clickCount": 1 } }
```

**截图（返回 base64）：**

```json
{ "cmd": "cdp", "tabId": 123, "method": "Page.captureScreenshot", "params": { "format": "png" } }
```

---

## 安全说明

- 桥接服务**只监听 `127.0.0.1`**，不对局域网/公网开放。
- 可选设置访问令牌：

  ```bash
  # Windows PowerShell
  $env:BRIDGE_TOKEN="your-secret"; npm start
  ```

  设置后，所有 `/cmd` 请求需带请求头 `X-Bridge-Token: your-secret`。

- 扩展声明了 `debugger` 权限，安装时 Chrome 会提示「可以读取和更改你访问的所有网站上的所有数据」，
  这是 CDP 能力所必需的。
- 扩展附着某个标签页时，页面顶部会出现 **「OC CDP Bridge 正在调试此浏览器」** 黄条，
  这是 Chrome 的安全提示，不是错误。调用 `detach` 可移除。
- 请只在自己信任的环境中使用，不要把桥接端口暴露出去。

---

## 常见问题

**Q：扩展显示未连接，角标是灰点？**
检查桥接服务是否在跑（`curl http://127.0.0.1:8765/health`），或点开弹窗按「重新连接」。

**Q：点开弹窗显示「未连接」，但服务明明在跑？**
扩展的 Service Worker 可能被挂起了。到 `chrome://extensions` 点一下该扩展卡片里的
「服务工作进程」链接唤醒它。

**Q：提示 `Already attached` / `Another debugger is already attached`？**
该标签页已开着 DevTools 或已被其它扩展调试。先关闭 DevTools 再试。

**Q：`cdp` 命令超时？**
默认 20 秒超时。页面卡死或命令本身耗时较长时可能触发，可重试或换用更轻的命令。

**Q：Chrome 重启后还要重新加载扩展吗？**
不用。扩展会保留，服务用 `start-bridge.ps1` 重新拉起即可。

---

## 技术备注

- `manifest.json` 与 `package.json` 是标准 JSON，**不支持注释**（JSON 规范限制），
  因此这两个文件的说明统一放在本 README 中。
- `background.js` 是 MV3 Service Worker，会被 Chrome 挂起；
  项目用 `chrome.alarms` 每 30 秒唤醒一次，并依靠 WebSocket 活动续命，保证断线自动重连。
- 扩展通过「空格文本 + 绿色背景」的角标实现纯色小圆点效果。

---

## License

MIT
