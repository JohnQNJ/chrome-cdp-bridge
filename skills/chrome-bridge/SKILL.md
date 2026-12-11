---
name: Chrome Bridge
description: Control the user's real, already-open Chromium browsers (Chrome, Edge, Brave, Opera, Vivaldi) through chrome-bridge's local CDP bridge. Use when the user wants browser automation, to read/click/type on existing pages, take screenshots, run JS in a page, inspect tabs, or mentions chrome-bridge / CDP / 控制已打开的浏览器. Supports several browsers at once, so every CDP call must name its target browser.
---

# Chrome Bridge

用 `chrome-bridge` 控制用户**真实、已登录**的浏览器，而不是另起一个干净的自动化浏览器。

架构：

```text
Agent → scripts/bridge.js → HTTP 127.0.0.1:8765 → WebSocket → 各浏览器里的扩展 → chrome.debugger → 标签页
```

同一台机器上可以同时连接 Chrome、Edge、Brave、Opera、Vivaldi 等多个浏览器。
**多个浏览器同时在线时，每条 CDP 命令都必须通过 `--browser` 指定目标浏览器**。

> 源码是 TypeScript，构建产物在 `output/`。首次使用或改了代码后先运行 `npm run build`；
> 浏览器扩展要加载 **`output/extension`**，不要指向源码目录。

---

## 1. 第一步永远是 bootstrap（不要跳过）

在项目根目录运行：

```bash
node .opencode/skills/chrome-bridge/scripts/bridge.js ensure
```

如果当前目录不是项目根目录，使用 skill 的实际路径：

```bash
node "<skill 目录>/scripts/bridge.js" ensure
```

`ensure` 会依次完成：

1. 检查 `http://127.0.0.1:8765/health`；
2. 如果 `scripts/server.js` 没在运行，自动在后台启动它（日志写到 `%LOCALAPPDATA%\chrome-bridge\server.log`）；
3. 检测是否有浏览器扩展连上；
4. **如果有浏览器**：读取每个浏览器的 `env`（浏览器名/版本、系统、语言、时区、窗口、标签页、当前活动页），打印到 stdout —— 这些内容就是本次会话的浏览器上下文；
5. **如果没有浏览器**：打印安装/打开浏览器的指引，并以退出码 `2` 结束。

如果输出里出现 `legacy extension`，说明浏览器里加载的还是旧版扩展（1.0.0）。
基础命令仍可用，但请到 `chrome://extensions` 重新加载一次扩展，才能拿到完整环境。

### 退出码 2 = 没有浏览器

此时**不要**假装有浏览器，也不要去猜标签页。把 `ensure` 打印的指引转告用户，例如：

- 首次使用：打开 `chrome://extensions` → 开发者模式 → 加载已解压的扩展程序 → 选择 `output/extension`
- 已安装：打开对应浏览器，扩展会自动连接；或点扩展图标 →「重新连接」
- 可选：运行 `... ensure --open` 让脚本尝试打开扩展管理页

等用户确认浏览器已打开后，重新运行 `ensure`。

---

## 2. 选择目标浏览器

`ensure` 的输出里每个浏览器都有：

- `name`：例如 `Edge 141 · win`、`Chrome 141 · win`（同名时会有 `#2`）
- `clientId`：稳定 UUID，最可靠的选择器
- `browser` / `platform` / `tabs` / `activeTab`

后续所有命令都要带：

```bash
--browser <clientId | name | 序号>
```

选择规则：

- 只有一个浏览器：可以省略 `--browser`，服务端会自动选中；
- 多个浏览器：必须显式指定。省略会返回 `MULTIPLE_BROWSERS`；
- 用户说“在 Edge 里”“用 Chrome” → 用名称匹配；
- 名称有歧义时（两个 Chrome）→ 用 `clientId`；
- 任务本身能判断目标（例如“继续我刚才在 B 站看的视频”）→ 先用 `ensure` 的标签页列表找到对应浏览器，再向用户确认。

不要同时向多个浏览器广播同一条写操作。

---

## 3. 常用命令

所有命令都支持 `--json`（便于程序化解析）和 `--browser`。

```bash
# 桥接状态 + 已连接浏览器列表
node .../bridge.js status

# 浏览器基础环境（窗口、标签页、当前活动页）
node .../bridge.js env --browser Edge

# 列出标签页（query 语法同 chrome.tabs.query）
node .../bridge.js tabs --browser 1
node .../bridge.js tabs --browser 1 --query '{active:true}'

# 复杂 query（例如 URL 通配符）建议写入 query.json 再读取
node .../bridge.js tabs --browser 1 --query-file .\query.json

# 在页面里执行 JS
node .../bridge.js eval --browser 1 --tab 123 --expression "({title: document.title, url: location.href})"

# 任意 CDP 命令（参数简单时可以直接写 JSON）
node .../bridge.js cdp --browser 1 --tab 123 --method Runtime.evaluate \
  --params '{"expression":"document.title","returnByValue":true}'

# 参数复杂时从文件读取，避免 shell 引号问题
node .../bridge.js cdp --browser 1 --tab 123 --method Runtime.evaluate --params-file params.json

# 导航
node .../bridge.js navigate --browser 1 --tab 123 --url "https://example.com"

# 重新加载标签页（discarded / 未加载的标签页先 reload）
node .../bridge.js reload --browser 1 --tab 123 [--bypass-cache]

# 截图（默认保存到当前目录）
node .../bridge.js screenshot --browser 1 --tab 123 --file shot.png
node .../bridge.js screenshot --browser 1 --tab 123 --file full.png --full-page

# 直接发原始 /cmd（调试用）
node .../bridge.js send '{"cmd":"ping","browser":"Edge"}'
```

常用 CDP 方法（点击、输入、滚动、读取 DOM、网络、控制台等）见
[references/cdp-recipes.md](references/cdp-recipes.md)。

### PowerShell 下传 JSON

Windows PowerShell 会吞掉原生命令参数里的双引号。CLI 会尽量宽松解析
（`{active:true}` 这种裸 key 也能用），但复杂参数建议用下面任一方式：

```powershell
# 1) 从文件读取
node .../bridge.js cdp --browser 1 --tab 123 --method Network.setCookie --params-file .\params.json
node .../bridge.js tabs --browser 1 --query-file .\query.json

# 2) 从 stdin 读取（here-string 保留引号）
@'
{"expression":"document.body.innerText.slice(0,500)","returnByValue":true}
'@ | node .../bridge.js cdp --browser 1 --tab 123 --method Runtime.evaluate --params -

# 3) 简单对象可以省略引号
node .../bridge.js tabs --browser 1 --query '{active:true}'
```

读取页面文本时优先用 `eval --expression`，它不经过 JSON，引号问题最少。

---

## 4. 推荐工作流

1. 运行 `ensure`，把浏览器环境读进上下文；
2. 用 `tabs` 找到目标标签页的 `tabId`（优先复用用户已经打开的页面）；
   - 标签页列表里带 `[discarded]` 或 `discarded: true` 表示页面已被 Chrome 卸载，
     对这类标签页发 CDP 会一直等到超时。先 `reload --tab <id>`，等 `tabs` 显示
     `status: "complete"` 再操作；或者直接选一个未 discarded 的标签页；
3. 需要读取内容时先用 `eval` 或 `Runtime.evaluate`，不要盲目点击；
4. 需要交互时用真实 CDP 事件（`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`），
   而不是只改 DOM；
5. 每次操作后验证结果（读标题、URL、关键文本或截图）；
6. 任务完成后，如果用户在意页面顶部的调试黄条，对该标签页执行 `detach`：

```bash
node .../bridge.js send '{"cmd":"detach","tabId":123,"browser":1}'
```

---

## 5. 注意事项

- **必须指定浏览器**：多浏览器在线时，漏掉 `--browser` 会得到 409，不会随便挑一个执行。
- **一个标签页只能有一个调试器**：如果用户开着 DevTools，`chrome.debugger` 会报
  `Another debugger is already attached`。请用户先关闭 DevTools。
- **调试黄条**：附着后页面顶部会出现「OC CDP Bridge 正在调试此浏览器」，这是 Chrome 的正常提示，不是错误。
- **不要操作敏感页面**：`chrome://`、扩展商店、支付/密码页面可能受限制或风险较高；涉及付款、删除、发送消息等不可逆操作前必须向用户确认。
- **超时**：默认 20 秒。页面卡死或命令很重时会超时，可加 `--timeout 60000`，或换更轻的命令。
- **不要重启用户的浏览器**，也不要在没有确认的情况下关闭标签页。

---

## 6. 直接使用 HTTP API（备用）

CLI 只是薄封装，必要时可以直接调用：

```powershell
# 健康检查 / 浏览器列表
Invoke-RestMethod http://127.0.0.1:8765/health
Invoke-RestMethod http://127.0.0.1:8765/browsers

# 发送命令（PowerShell cmdlet 会保留 JSON 字符串里的引号）
Invoke-RestMethod -Method Post -ContentType 'application/json' `
  -Body '{"browser":"Edge","cmd":"tabs","query":{"active":true}}' `
  http://127.0.0.1:8765/cmd
```

- `GET /health`：服务状态 + 所有已连接浏览器（含 UA、平台、连接时长）
- `GET /browsers`：只返回浏览器列表
- `GET /env?browser=<sel>`：直接取某个浏览器的环境
- `POST /cmd`：`{ browser, cmd, ... }`；`browser` 支持 clientId / 名称 / 序号

如果设置了 `BRIDGE_TOKEN`，除 `/health` 外的请求都要带 `X-Bridge-Token`。
CLI 会自动读取同名环境变量。

---

## 7. 故障排查

| 现象 | 处理 |
| --- | --- |
| `NO_BROWSER` / 退出码 2 | 按 `ensure` 的指引安装扩展或打开浏览器 |
| `MULTIPLE_BROWSERS` | 加 `--browser`，用 `status` 查看可选值 |
| `BROWSER_NOT_FOUND` | 名称写错或浏览器已断开；重新 `status` / `ensure` |
| `browser disconnected` | 浏览器关了或 Service Worker 被挂起；打开浏览器，点扩展图标「重新连接」 |
| `timeout after ...` | 目标标签页可能已 discarded/未加载，先 `reload --tab`；或页面忙、命令重，重试/增大 `--timeout` |
| `Already attached` / `Another debugger` | 关闭该标签页的 DevTools |
| 端口被占用 | 结束占用 8765 的进程；或同时修改 server/CLI 的 `BRIDGE_PORT` 与扩展里的 `WS_URL`（默认 8765） |
