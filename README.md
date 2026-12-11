# chrome-cdp-bridge

> 用 Chrome 扩展 + 本地桥接服务，把「一个或多个浏览器里的任意标签页」的控制权交给 Agent / 脚本。
> 不依赖 `--remote-debugging-port`，不需要复制用户配置，不需要重启浏览器。

---

## 为什么做这个项目

新版 Chrome（**136+**）出于安全考虑，禁止在默认用户配置目录上开启远程调试端口
（`--remote-debugging-port` 会被忽略）。同时，Chrome 扩展也没有任何 API 能监听 TCP 端口。

于是换了个思路：

- 扩展拥有 `debugger` 权限后，可以调用 **`chrome.debugger`** API，对指定标签页获得
  **完整的 CDP（Chrome DevTools Protocol）控制权**——读 DOM、执行 JS、派发真实鼠标/键盘事件、
  截图、抓 Cookie 都可以。
- 但扩展无法被外部直接调用，所以再加一个 **本地 WebSocket 桥接服务**，
  把「HTTP 请求」翻译成「发给扩展的命令」。

这样就能在**用户已登录、已开着的浏览器**里做自动化，而不用另起一个干净配置。

Chrome、Edge、Brave、Opera、Vivaldi 等 Chromium 浏览器都可以安装同一个扩展。
**多个浏览器可以同时连接**，每条命令通过 `browser` 字段指定目标。

---

## 架构

```
┌──────────────┐   HTTP POST /cmd    ┌──────────────────┐   WebSocket    ┌─────────────────────┐
│ Agent / 脚本 │ ──────────────────▶ │  本地桥接服务     │ ◀────────────▶ │  浏览器 A 的扩展      │
│  (CLI/curl)  │ ◀────────────────── │  server.js       │   ws://.../ws  │  background.js       │
└──────────────┘   JSON 响应          │  127.0.0.1:8765  │                │  chrome.debugger     │
                                      │                  │ ◀────────────▶ ├─────────────────────┤
                                      │                  │                │  浏览器 B 的扩展      │
                                      └──────────────────┘                └──────────┬──────────┘
                                                                                     │ CDP
                                                                                     ▼
                                                                          ┌─────────────────────┐
                                                                          │ 目标标签页 (任意网页) │
                                                                          └─────────────────────┘
```

数据流：

1. Agent 向 `POST /cmd` 发送 `{ browser, cmd, tabId, ... }`。
2. `server.js` 按 `browser` 找到目标浏览器的连接，分配自增 `id`，通过 WebSocket 转发，并挂起 Promise。
3. 扩展用 `chrome.debugger.sendCommand` 执行对应 CDP 命令，把结果回包。
4. `server.js` 按 `id` 找到 Promise，把结果作为 HTTP 响应返回。
5. 扩展同时把 CDP 事件（`Network.*`、`Runtime.consoleAPICalled`、`Log.entryAdded`、`Fetch.*` 等）
   通过 WebSocket 上报；服务端按 `clientId` / `tabId` 存入事件环、网络模型、控制台缓冲。
6. Agent 通过 `/events`、`/network/*`、`/console`、`/intercept/log` 读取。

每个浏览器里的扩展在连接后会上报一个稳定的 `clientId` 和浏览器环境
（浏览器名/版本、系统、语言、时区、扩展版本、UA），服务端据此区分它们。

---

## 目录结构（源码是 TypeScript）

```
chrome-bridge/
├── chrome-bridge-extension/      # 扩展源码（TS + 静态资源）
│   ├── manifest.json
│   ├── popup.html
│   ├── background.ts
│   └── popup.ts
├── skills/chrome-bridge/         # Skill 源码
│   ├── SKILL.md
│   ├── references/cdp-recipes.md
│   └── scripts/
│       ├── server.ts             # 桥接服务
│       └── bridge.ts             # CLI
├── build.mts                     # 构建脚本（esbuild）
├── tsconfig.json
├── package.json
├── README.md
└── output/                       # 构建产物（不提交）
    ├── extension/                # ← 浏览器加载这个目录
    └── skills/chrome-bridge/     # ← 含单文件 scripts/*.js（ws 已内联，无 node_modules）
```

`.opencode/skills/chrome-bridge` 通过目录联接指向 `output/skills/chrome-bridge`，
改源码后 `npm run build` 即自动更新，不再有第二份副本。

---

## 快速开始

### 1. 构建

```bash
cd chrome-bridge
npm install
npm run build        # 产物输出到 output/，并自动重建 .opencode/skills 联接
```

源码是 TypeScript，Chrome 不能直接加载 `.ts`，所以**改完代码后都要 `npm run build`**。
只想检查类型可运行 `npm run typecheck`。

### 2. 启动桥接服务

先启动服务端（前台或后台常驻）：

```bash
node output/skills/chrome-bridge/scripts/server.js
```

再另开一个进程执行检测：

```bash
node output/skills/chrome-bridge/scripts/bridge.js ensure
```

`ensure` **默认只检测、不自动启动**。服务没跑时会打印启动命令并以退出码 `5` 结束，
这样 Agent 框架能感知到运行中的服务进程。需要 `ensure` 自己后台启动时加 `--autostart`。

日志写到 `%LOCALAPPDATA%\chrome-bridge\server.log`（macOS/Linux 为 `~/.local/state/chrome-bridge/`）。

### 3. 加载扩展

1. 在目标浏览器地址栏打开 `chrome://extensions`
2. 打开右上角 **开发者模式**
3. 点击 **加载已解压的扩展程序**，选择 **`output/extension`** 目录

在 Chrome、Edge、Brave 等浏览器里分别重复一次即可实现多浏览器同时连接。

加载后扩展会自动连接桥接服务：

| 状态 | 图标角标 | 悬停提示 |
| --- | --- | --- |
| 已连接 | 🟢 绿点 | OC CDP Bridge · 已连接 · Edge 141 |
| 未连接 | ⚪ 灰点 | OC CDP Bridge · 未连接（点击查看） |

点击图标可查看：桥接地址、浏览器名称/标识、已处理命令数、最近命令、连接时长、最近错误，并可手动重连。

### 4. 验证

```bash
curl http://127.0.0.1:8765/health
```

返回示例：

```json
{
  "ok": true,
  "extensionConnected": true,
  "count": 2,
  "browsers": [
    { "clientId": "…", "name": "Edge 141 · win", "browser": "Edge", "browserVersion": "141.0.0.0" },
    { "clientId": "…", "name": "Chrome 141 · win", "browser": "Chrome", "browserVersion": "141.0.0.0" }
  ]
}
```

---

## 用 Skill / CLI（推荐）

项目内提供了 `.opencode/skills/chrome-bridge`，Agent 加载 skill 后会执行：

```bash
node .opencode/skills/chrome-bridge/scripts/bridge.js ensure
```

`ensure` 的行为：

1. 检查桥接服务是否在运行；
2. **服务没运行时默认不自动启动**，打印 `cd <scripts> && node server.js` 并以退出码 `5` 结束；
3. 服务已运行时，检测是否有浏览器连上；
4. 没有浏览器时打印「安装扩展 / 打开浏览器」的指引，并以退出码 `2` 结束；
5. 有浏览器时读取每个浏览器的环境（窗口、标签页、当前活动页）并输出。

需要自动后台启动时加 `--autostart`。

常用子命令：

```bash
node .../bridge.js status
node .../bridge.js env --browser Edge
node .../bridge.js tabs --browser 1
node .../bridge.js eval --browser 1 --tab 123 --expression "document.title"
node .../bridge.js cdp --browser 1 --tab 123 --method Page.captureScreenshot --params '{"format":"png"}'
node .../bridge.js navigate --browser 1 --tab 123 --url "https://example.com"
node .../bridge.js reload --browser 1 --tab 123 --bypass-cache
node .../bridge.js screenshot --browser 1 --tab 123 --file shot.png
node .../bridge.js send '{"cmd":"ping","browser":"Edge"}'

# 事件 / 网络 / HAR / 控制台 / 性能
node .../bridge.js events --browser 1 --limit 100
node .../bridge.js wait-event --browser 1 --tab 123 --method Page.loadEventFired
node .../bridge.js network start --browser 1 --tab 123
node .../bridge.js network list --browser 1 --tab 123 --type xhr,fetch --status 2xx
node .../bridge.js network har --browser 1 --tab 123 --duration 10 --out page.har
node .../bridge.js console --browser 1 --tab 123 --duration 3 --level error
node .../bridge.js perf metrics --browser 1 --tab 123

# 请求拦截
node .../bridge.js intercept add --browser 1 --tab 123 --rule '{"match":{"url":"*ads*"},"action":"block"}'
node .../bridge.js intercept log --browser 1 --tab 123

# Trace / 视口 / 设备 / 弹窗
node .../bridge.js trace --browser 1 --tab 123 --duration 5 --out trace.json
node .../bridge.js viewport --browser 1 --tab 123 --width 1280 --height 720 --dpr 2
node .../bridge.js device --browser 1 --tab 123 --preset iphone-15
node .../bridge.js dialog accept --browser 1 --tab 123
```

`--browser` 支持 `clientId`、名称（如 `Edge`、`Chrome #2`）或序号（`1`、`2`）。
只有一个浏览器时可以省略；多个浏览器同时在线时必须指定。

---

## 事件、网络与 HAR

- 事件按 `clientId` / `tabId` 隔离，带自增 `seq`，可用 `since` 增量读取。
- `Network.enable` 按标签页开启；开启后服务端聚合请求模型。
- HAR 由事件模型生成，包含请求头、响应头、Cookie、Authorization 和 POST body；
  **默认不做脱敏**，导出后注意保存位置。
- 录制产物默认写到当前工作目录的 `chrome-bridge-artifacts/`，可用
  `CHROME_BRIDGE_OUT_DIR` 或 `--out` 覆盖。

```bash
# 事件
node .../bridge.js events --browser Edge --tab 123 --method Network.* --limit 200
node .../bridge.js events --browser Edge --follow
node .../bridge.js wait-event --browser Edge --tab 123 --method Network.loadingFinished

# 网络
node .../bridge.js network start --browser Edge --tab 123
node .../bridge.js network list --browser Edge --tab 123 --type xhr,fetch --method GET --status 2xx
node .../bridge.js network detail --browser Edge --request 123.45 --tab 123
node .../bridge.js network body --browser Edge --tab 123 --request 123.45 --which response
node .../bridge.js network har --browser Edge --tab 123 --duration 10 --out page.har
node .../bridge.js network har --browser Edge --tab 123 --no-bodies --out page.har
node .../bridge.js network clear --browser Edge --tab 123
node .../bridge.js network stop --browser Edge --tab 123

# 控制台
node .../bridge.js console --browser Edge --tab 123 --duration 3 --level error --out console.json

# 性能指标（离散快照，不是 trace）
node .../bridge.js perf metrics --browser Edge --tab 123 --watch 5 --interval 1000
```

完整的规则、过滤和示例见
[`.opencode/skills/chrome-bridge/SKILL.md`](../.opencode/skills/chrome-bridge/SKILL.md)。

---

## 请求拦截

用 CDP `Fetch` 域，规则在扩展侧执行，按标签页隔离。

```bash
# 拦截广告脚本
node .../bridge.js intercept add --browser Edge --tab 123 --rule '{
  "match": { "url": "*ads*", "resourceType": ["Script", "Image"] },
  "action": "block"
}'

# Mock JSON 接口
node .../bridge.js intercept add --browser Edge --tab 123 --rule '{
  "match": { "url": "*/api/user", "method": "GET" },
  "action": "mock",
  "status": 200,
  "headers": { "Content-Type": "application/json" },
  "body": "{\"name\":\"mock\"}"
}'

# 给 API 请求加头
node .../bridge.js intercept add --browser Edge --tab 123 --rule '{
  "match": { "url": "*/api/*" },
  "action": "continue",
  "addHeaders": { "X-Debug": "1" }
}'

node .../bridge.js intercept list --browser Edge --tab 123
node .../bridge.js intercept remove --browser Edge --tab 123 --id block-ads
node .../bridge.js intercept clear --browser Edge --tab 123
node .../bridge.js intercept log --browser Edge --tab 123
```

支持的匹配字段：`url`（glob / `regex:` / contains / exact）、`method`、`resourceType`、
`stage`（Request / Response）、`status`、`requestHeaders`、`responseHeaders`、`postData`。
支持的 action：`continue`、`block`、`mock`、`redirect`、`delay`；可加 `delayMs`、`times`、`priority`。

没有命中规则的请求会自动 continue；规则出错时会尝试 continue 并写入 `intercept log`。
任务结束请 `intercept clear`，避免长期影响用户浏览。

---

## Tracing

用 `Tracing` 域录制 DevTools Performance 风格的完整 trace：

```bash
node .../bridge.js trace --browser Edge --tab 123 --duration 5 --out trace.json
node .../bridge.js trace --browser Edge --tab 123 --preset full --screenshots --out trace.json
node .../bridge.js trace start|stop|status|cancel --browser Edge --tab 123
```

服务端用 `transferMode: "ReturnAsStream"` 启动，`Tracing.end` 后等
`Tracing.tracingComplete`，再用 `IO.read` 把 stream 写入文件。输出可直接拖进
[Perfetto UI](https://ui.perfetto.dev/) 或 `chrome://tracing`。

`Performance.getMetrics` 只是离散指标，完整时间线要用 `trace`。

## 视口与设备模拟

```bash
node .../bridge.js viewport --browser Edge --tab 123 --width 1280 --height 720 --dpr 2
node .../bridge.js viewport --browser Edge --tab 123 --width 390 --height 844 --mobile --touch
node .../bridge.js viewport reset --browser Edge --tab 123

node .../bridge.js device list
node .../bridge.js device --browser Edge --tab 123 --preset iphone-15
node .../bridge.js device --browser Edge --tab 123 --preset pixel-7
node .../bridge.js device reset --browser Edge --tab 123
```

`--dpr 2` 会让截图分辨率翻倍而 CSS 尺寸不变。设备模拟只影响当前标签页。

## JavaScript 弹窗

```bash
node .../bridge.js dialog accept --browser Edge --tab 123
node .../bridge.js dialog dismiss --browser Edge --tab 123
node .../bridge.js dialog set --browser Edge --tab 123 --dismiss
node .../bridge.js dialog list|clear --browser Edge --tab 123
node .../bridge.js dialog log --browser Edge --tab 123
```

`dialog set` 会启用 `Page.enable`，扩展收到 `Page.javascriptDialogOpening` 后自动处理，
并记录到 `/dialog/log`。规则保存在扩展内存，Service Worker 重启后需重新设置。

---

## HTTP API

### `GET /health`

健康检查 + 已连接浏览器列表。不需要令牌。

```json
{
  "ok": true,
  "extensionConnected": true,
  "count": 1,
  "browsers": [
    {
      "clientId": "a1b2c3…",
      "name": "Edge 141 · win",
      "browser": "Edge",
      "browserVersion": "141.0.0.0",
      "os": "win",
      "arch": "x86-64",
      "language": "zh-CN",
      "timezone": "Asia/Shanghai",
      "extensionVersion": "1.4.0",
      "connectedForMs": 12345,
      "registered": true
    }
  ],
  "server": { "version": "2.2.3", "port": 8765, "uptimeMs": 12345 }
}
```

### `GET /browsers`

只返回浏览器列表，结构同上。

### `GET /env?browser=<选择器>`

直接获取某个浏览器的基础环境（等价于 `POST /cmd` 的 `env` 命令）。

### `POST /cmd`

发送一条命令给指定浏览器。请求体为 JSON：

```json
{
  "browser": "Edge",
  "cmd": "tabs",
  "query": { "url": "*://*.bilibili.com/*" }
}
```

- `browser` 可选值：`clientId`、名称、序号。
- 只有一个浏览器时可省略；多个浏览器省略会返回 `409 MULTIPLE_BROWSERS`。
- 响应为 `{ "ok": true, "browser": {...}, "result": ... }`。

```bash
curl -X POST http://127.0.0.1:8765/cmd \
  -H "Content-Type: application/json" \
  -d '{"browser":"Edge","cmd":"tabs","query":{"active":true}}'
```

### 事件 / 网络 / 控制台接口

| 接口 | 说明 |
| --- | --- |
| `GET /events?browser=&tabId=&method=&since=&limit=` | 读取事件（`method` 支持 `Network.*`） |
| `GET /events/wait?browser=&method=&since=&timeout=` | 长轮询等待事件 |
| `GET /events/cursor?browser=` | 当前事件游标 |
| `GET /network/requests?browser=&tabId=&type=&method=&status=&url=` | 请求列表 |
| `GET /network/requests/<requestId>?browser=&tabId=` | 请求详情 |
| `GET /network/body?browser=&requestId=&which=response|request` | 响应体 / POST body |
| `GET /network/har?browser=&tabId=&includeBodies=true` | 导出 HAR |
| `POST /network/clear?browser=&tabId=` | 清空网络模型 |
| `GET /console?browser=&tabId=&level=&since=` | 控制台日志 |
| `POST /console/clear?browser=` | 清空控制台缓冲 |
| `GET /intercept/log?browser=&tabId=` | 拦截命中日志 |
| `POST /intercept/log/clear?browser=` | 清空拦截日志 |
| `POST /trace/start` | 开始 trace（body: `browser`, `tabId`, `categories`, `out`） |
| `POST /trace/stop` | 停止并写入文件 |
| `GET /trace/status?browser=&tabId=` | 当前 trace 状态 |
| `POST /trace/cancel` | 取消 trace |
| `GET /dialog/log?browser=&tabId=` | 弹窗日志 |
| `POST /dialog/log/clear?browser=` | 清空弹窗日志 |

事件缓冲默认上限：5000 条 / 16 MB（`BRIDGE_EVENT_LIMIT`、`BRIDGE_EVENT_BYTES`）。
溢出时返回 `dropped` 计数，建议缩短录制时间或调大上限。

---

## 扩展命令参考

| `cmd` | 参数 | 说明 |
| --- | --- | --- |
| `ping` | — | 心跳，返回 `"pong"` |
| `status` | — | 返回扩展连接状态、命令计数、角标文本等 |
| `info` | — | 只返回浏览器身份/环境 |
| `env` | — | 浏览器环境 + 窗口 + 全部标签页 + 当前活动页（不附着调试器） |
| `tabs` | `query?` | 列出标签页，`query` 语法同 `chrome.tabs.query` |
| `attach` | `tabId` | 手动附着调试器 |
| `detach` | `tabId` | 手动断开调试器（移除黄条） |
| `cdp` | `tabId`, `method`, `params?` | 执行任意 CDP 命令 |
| `eval` | `tabId`, `expression`, `awaitPromise?` | 在页面中执行 JS 并返回值 |
| `navigate` | `tabId`, `url` | 让标签页跳转到指定地址 |
| `reload` | `tabId`, `bypassCache?` | 重新加载标签页（对 discarded 标签页先调用它） |
| `activate` | `tabId`, `windowId?` | 激活标签页，可同时聚焦窗口 |
| `intercept` | `op`, `tabId`, `rules` / `rule` / `id` | 设置 Fetch 拦截规则（扩展侧执行） |
| `dialog` | `op`, `tabId`, `accept`, `promptText?` | 处理或自动处理 JavaScript 弹窗 |

扩展还会主动上报 CDP 事件（`{ type: "event", tabId, method, params }`），
服务端自动写入事件环、网络模型和控制台缓冲，不需要额外命令。

### 常用示例

**读取页面标题 / 地址：**

```json
{ "browser": "Edge", "cmd": "eval", "tabId": 123, "expression": "({url: location.href, title: document.title})" }
```

**派发真实鼠标点击：**

```json
{ "browser": "Edge", "cmd": "cdp", "tabId": 123, "method": "Input.dispatchMouseEvent",
  "params": { "type": "mousePressed", "x": 300, "y": 200, "button": "left", "clickCount": 1 } }
```

**截图（返回 base64）：**

```json
{ "browser": "Edge", "cmd": "cdp", "tabId": 123, "method": "Page.captureScreenshot",
  "params": { "format": "png" } }
```

更多配方见 [`.opencode/skills/chrome-bridge/references/cdp-recipes.md`](../.opencode/skills/chrome-bridge/references/cdp-recipes.md)。

---

## 安全说明

- 桥接服务**只监听 `127.0.0.1`**，不对局域网/公网开放。
- 可选设置访问令牌：

  ```bash
  # Windows PowerShell
  $env:BRIDGE_TOKEN="your-secret"; node output/skills/chrome-bridge/scripts/bridge.js ensure
  ```

  设置后，除 `/health` 外所有请求需带请求头 `X-Bridge-Token: your-secret`。
  CLI 会自动读取同名环境变量。

- 扩展声明了 `debugger` 权限，安装时 Chrome 会提示「可以读取和更改你访问的所有网站上的所有数据」，
  这是 CDP 能力所必需的。
- 扩展附着某个标签页时，页面顶部会出现 **「OC CDP Bridge 正在调试此浏览器」** 黄条，
  这是 Chrome 的安全提示，不是错误。调用 `detach` 可移除。
- 网络事件、HAR、控制台日志会**完整保留**请求头、响应头、Cookie、Authorization 和 POST body，
  默认不做脱敏。导出文件默认写入当前工作目录的 `chrome-bridge-artifacts/`，请自行注意敏感信息。
- 拦截规则会暂停标签页的请求；没有命中规则时自动 continue。任务结束请清理规则，
  避免页面长期处于 Fetch 拦截状态。
- 请只在自己信任的环境中使用，不要把桥接端口暴露出去。

---

## 常见问题

**Q：扩展显示未连接，角标是灰点？**
检查桥接服务是否在跑（`curl http://127.0.0.1:8765/health`），或点开弹窗按「重新连接」。

**Q：同时开了 Chrome 和 Edge，怎么指定？**
先 `curl /browsers` 或运行 CLI 的 `status`，拿到 `clientId` / `name`，然后在 `/cmd` 里加
`"browser": "Edge"` 或 `"browser": "<clientId>"`。

**Q：只有一个浏览器，也必须写 `browser` 吗？**
不用。服务端会自动选中唯一的浏览器。

**Q：提示 `MULTIPLE_BROWSERS`？**
有多个浏览器在线且没有指定目标。加 `browser` 字段即可。

**Q：点开弹窗显示「未连接」，但服务明明在跑？**
扩展的 Service Worker 可能被挂起了。到 `chrome://extensions` 点一下该扩展卡片里的
「服务工作进程」链接唤醒它，或点扩展图标按「重新连接」。

**Q：提示 `Already attached` / `Another debugger is already attached`？**
该标签页已开着 DevTools 或已被其它扩展调试。先关闭 DevTools 再试。

**Q：`cdp` 命令超时？**
先确认目标标签页没有 `discarded: true`（Chrome 已卸载该页面）。对 discarded 标签页发 CDP 会一直等到超时，
先 `reload --tab <id>` 并等 `status: "complete"`。其他情况可重试、加 `timeout` 字段，或换用更轻的命令。

**Q：网络列表为空？**
`Network.enable` 是按标签页开启的，先运行 `network start --tab <id>`，再触发页面请求。
如果标签页是 discarded，先 `reload --tab <id>`。

**Q：HAR 里没有响应体？**
响应体可能已被浏览器释放。尽量在页面加载前开始录制，或调大 `Network.enable` 的
`maxResourceBufferSize`。也可以用 `network body --request <id>` 单独尝试拉取。

**Q：`events` 返回 `dropped > 0`？**
事件缓冲溢出。缩短录制时间，或调大 `BRIDGE_EVENT_LIMIT` / `BRIDGE_EVENT_BYTES`。

**Q：拦截后页面卡住 / 请求一直 pending？**
先 `intercept clear --tab <id>`。查看 `intercept log` 是否有规则报错；没有命中规则的请求会自动放行，
但如果 Fetch 会话异常，清除规则并重新 `intercept add` 即可。

**Q：旧版扩展还能用吗？**
能。低于 1.4.0 的扩展不会上报身份、也不会转发 CDP 事件，服务端会在 4 秒宽限期后根据
WebSocket 握手 UA 推断浏览器（例如 `Chrome 158 · win`），`ping` / `tabs` / `cdp` / `eval`
等命令仍可用；`env` / `info` / 网络 / HAR / 控制台 / 拦截 / 自动弹窗需要重新加载 `output/extension`（1.4.0+）。
CLI 的 `ensure` / `env` 会自动退化为用 `tabs` 拼环境。

**Q：Chrome 重启后还要重新加载扩展吗？**
不用。扩展会保留。先运行 `node output/skills/chrome-bridge/scripts/server.js` 启动服务，再运行 `ensure` 检测。

**Q：端口 8765 被占用怎么办？**
先结束占用端口的进程。高级用法也可以同时修改 `scripts/server.js` / CLI 的 `BRIDGE_PORT`
以及扩展 `background.js` 里的 `WS_URL`（默认 `ws://127.0.0.1:8765/ws`）。

---

## 技术备注

- `manifest.json` 与 `package.json` 是标准 JSON，**不支持注释**（JSON 规范限制），
  因此这两个文件的说明统一放在本 README 中。
- 源码为 TypeScript，`npm run build` 用 esbuild 编译并压缩到 `output/`；扩展由 `background.ts` 生成 `background.js`。
- `background.js` 是 MV3 Service Worker，会被 Chrome 挂起；
  项目用 `chrome.alarms` 每 30 秒唤醒一次，并依靠 WebSocket 活动续命，保证断线自动重连。
- `clientId` 保存在 `chrome.storage.local`，同一个浏览器重连后保持不变；
  同一 `clientId` 建立新连接时，服务端会替换旧连接并拒绝旧连接上的未完成命令。
- 扩展通过 `chrome.debugger.onEvent` 转发 CDP 事件；`Network.dataReceived` 等高频事件会被过滤。
  服务端事件环默认 5000 条 / 16 MB，网络模型默认 5000 条，控制台默认 2000 条，均可通过环境变量调整。
- HAR 由 `Network.requestWillBeSent` / `responseReceived` / `loadingFinished` 等事件聚合生成；
  响应体通过 `Network.getResponseBody` 按需拉取。
- Fetch 拦截规则在扩展侧匹配，未命中时自动 `continueRequest` / `continueResponse`；
  规则支持 `Request` 和 `Response` 两个阶段，按 `priority` 降序匹配，`times` 用完后自动失效。
- 扩展通过「空格文本 + 绿色背景」的角标实现纯色小圆点效果。

---

## License

MIT
