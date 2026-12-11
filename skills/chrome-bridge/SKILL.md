---
name: Chrome Bridge
description: Control existing Chromium browsers (Chrome/Edge/Brave/Opera/Vivaldi) through chrome-bridge. Use for browser automation, screenshots, reading/clicking pages, network capture/HAR, console logs, request interception, performance metrics, or when the user mentions chrome-bridge / CDP / 控制已打开的浏览器. Multiple browsers are supported; name the target.
---

# Chrome Bridge

用 `chrome-bridge` 控制用户**真实、已登录**的浏览器：

```text
Agent → scripts/bridge.js → 127.0.0.1:8765 → 各浏览器扩展 → chrome.debugger → 标签页
```

同一台机器可以同时连接 Chrome、Edge、Brave、Opera、Vivaldi。
**多个浏览器在线时，每条 CDP 命令都必须带 `--browser`。**

> 源码是 TypeScript。改了代码先运行 `npm run build`；扩展加载 **`output/extension`**。
> 普通使用不需要改代码，直接运行下面的 CLI。

---

## 1. Bootstrap（每次都先做）

```bash
node .opencode/skills/chrome-bridge/scripts/bridge.js ensure
```

不在项目根目录时，用 skill 的实际路径：

```bash
node "<skill 目录>/scripts/bridge.js" ensure
```

`ensure` 会：

1. 检查桥接服务是否在运行；
2. **服务没运行时不会自动后台启动**，而是打印 `cd <scripts> && node server.js` 并以**退出码 5**结束；
3. 服务已运行时，等待扩展完成身份注册；
4. 没有浏览器时打印安装/打开指引，并以**退出码 2**结束；
5. 有浏览器时输出每个浏览器的 `env`：浏览器名/版本、系统、语言、时区、窗口、标签页、当前活动页。

### 退出码 5：服务未启动

按 `ensure` 打印的命令，在单独的终端 / 后台进程中启动服务，然后重新执行 `ensure`：

```bash
cd "<skill 目录>/scripts"
node server.js          # 前台或后台常驻
# 另开一个进程再检测：
node "<skill 目录>/scripts/bridge.js" ensure
```

这样 Agent 框架能感知到运行中的服务进程。若确实需要 `ensure` 自己后台启动，加 `--autostart`。

### 退出码 2：没有浏览器

不要猜标签页，把指引转告用户：

- 首次使用：`chrome://extensions` → 开发者模式 → 加载 `output/extension`
- 已安装：打开对应浏览器；或点扩展图标 →「重新连接」
- 可选：`... ensure --open`

扩展必须是 **1.4.0+** 才能转发事件、做网络/HAR/拦截和自动弹窗。看到 `legacy extension` 就重新加载扩展。

---

## 2. 选择目标浏览器

`ensure` 输出里的选择器：

- `name`：如 `Edge 141 · win`、`Chrome 141 · win`（重名时有 `#2`）
- `clientId`：稳定 UUID，最可靠
- `browser` / `platform` / `tabs` / `activeTab`

规则：

- 只有一个浏览器：可以省略 `--browser`
- 多个浏览器：必须显式指定；省略会返回 `MULTIPLE_BROWSERS`
- 用户说“在 Edge 里” → 用名称；重名 → 用 `clientId`
- 不要向多个浏览器同时广播写操作

```bash
node .../bridge.js status
node .../bridge.js env --browser Edge
```

---

## 3. 工作流

- [ ] `ensure`：确认服务已运行（退出码 5 时先用 `node server.js` 启动），再读浏览器 + 环境
- [ ] 选浏览器；多浏览器必须 `--browser`
- [ ] `tabs`：选未 `discarded` 的目标页
- [ ] 读页面 / 执行操作
- [ ] 验证结果（标题、URL、文本、事件、HAR、`intercept log`）
- [ ] 清理：`network stop` / `intercept clear` / `detach`

标签页列表里的 `[discarded]` 或 `discarded: true` 表示页面已被 Chrome 卸载。
对这类标签页发 CDP 会一直等到超时；先 `reload --tab <id>`，等 `status: complete` 再操作。

---

## 4. 核心命令

```bash
# 状态 / 环境 / 标签页
node .../bridge.js status
node .../bridge.js env --browser 1
node .../bridge.js tabs --browser 1
node .../bridge.js tabs --browser 1 --query '{active:true}'

# 读取和执行 JS
node .../bridge.js eval --browser 1 --tab 123 --expression "({title: document.title, url: location.href})"
node .../bridge.js cdp --browser 1 --tab 123 --method Runtime.evaluate \
  --params '{"expression":"document.title","returnByValue":true}'

# 导航 / 重载 / 截图 / 激活 / 断开
node .../bridge.js navigate --browser 1 --tab 123 --url "https://example.com"
node .../bridge.js reload --browser 1 --tab 123 [--bypass-cache]
node .../bridge.js screenshot --browser 1 --tab 123 --file shot.png [--full-page]
node .../bridge.js send '{"cmd":"activate","tabId":123,"browser":1}'
node .../bridge.js send '{"cmd":"detach","tabId":123,"browser":1}'

# 等待导航/加载完成
node .../bridge.js wait-event --browser 1 --tab 123 --method Page.loadEventFired --timeout 10000

# 原始命令（调试）
node .../bridge.js send '{"cmd":"ping","browser":1}'
```

点击、输入、滚动、DOM、Cookie 等原始 CDP 配方见
[references/cdp-recipes.md](references/cdp-recipes.md)。

### PowerShell 传 JSON

PowerShell 会吞掉原生命令参数里的双引号。简单对象可以用单引号包住：

```powershell
node .../bridge.js tabs --browser 1 --query '{active:true}'
```

复杂参数（含空格、括号、HTML、JS 代码）用文件或 stdin：

```powershell
node .../bridge.js cdp --browser 1 --tab 123 --method Runtime.evaluate --params-file .\params.json
node .../bridge.js tabs --browser 1 --query-file .\query.json

@'
{"expression":"document.body.innerText.slice(0,500)","returnByValue":true}
'@ | node .../bridge.js cdp --browser 1 --tab 123 --method Runtime.evaluate --params -
```

读取页面文本优先用 `eval --expression`，不经过 JSON，引号问题最少。

---

## 5. 按需加载的详细能力

不要一次性把所有细节读进来。按用户意图选择：

| 用户要做的事 | 读取 |
| --- | --- |
| 抓包、过滤请求、导出 HAR、看控制台/性能指标 | [references/network-har.md](references/network-har.md) |
| 录制完整性能 trace、导出 trace.json | [references/tracing.md](references/tracing.md) |
| 改视口、模拟手机/平板、2x retina | [references/device-emulation.md](references/device-emulation.md) |
| block / mock / redirect / 改请求头或请求体 | [references/intercept-rules.md](references/intercept-rules.md) |
| alert / confirm / prompt 弹窗 | [references/dialogs.md](references/dialogs.md) |
| 点击、输入、滚动、Cookie、DOM、网络原始 CDP | [references/cdp-recipes.md](references/cdp-recipes.md) |
| 报错、超时、连接异常 | [references/troubleshooting.md](references/troubleshooting.md) |

快速入口：

```bash
# 网络
node .../bridge.js network start --browser 1 --tab 123
node .../bridge.js network list --browser 1 --tab 123 --type xhr,fetch --status 2xx
node .../bridge.js network har --browser 1 --tab 123 --duration 10 --out page.har
node .../bridge.js network stop --browser 1 --tab 123

# 事件
node .../bridge.js events --browser 1 --tab 123 --method Network.* --limit 100
node .../bridge.js events --browser 1 --follow

# 控制台 / 性能
node .../bridge.js console --browser 1 --tab 123 --duration 3 --level error
node .../bridge.js perf metrics --browser 1 --tab 123 --watch 5

# 完整 trace
node .../bridge.js trace --browser 1 --tab 123 --duration 5 --out trace.json

# 视口 / 设备
node .../bridge.js viewport --browser 1 --tab 123 --width 1280 --height 720 --dpr 2
node .../bridge.js device --browser 1 --tab 123 --preset iphone-15
node .../bridge.js device reset --browser 1 --tab 123

# 弹窗
node .../bridge.js dialog accept --browser 1 --tab 123
node .../bridge.js dialog set --browser 1 --tab 123 --dismiss

# 拦截
node .../bridge.js intercept add --browser 1 --tab 123 --rule-file .\rule.json
node .../bridge.js intercept log --browser 1 --tab 123
node .../bridge.js intercept clear --browser 1 --tab 123
```

已包含事件流、网络模型/HAR、控制台、`Performance.getMetrics`、完整 `Tracing`、
`viewport` / `device` 预设、Fetch 拦截和 JavaScript 弹窗处理。

---

## 6. Gotchas

- **discarded 标签页**：`discarded: true` 时 CDP 会挂到超时；先 `reload --tab`，等 `status: complete`。
- **PowerShell JSON**：含 `*`、空格、HTML、CSS 的规则/参数用 `--rule-file` / `--params-file`，不要内联。
- **HAR 响应体**：可能已被浏览器释放；提前开始录制，或加 `--no-bodies`；失败条目会带 `content._error`。
- **网络事件要先开启**：`Network.enable` 按标签页开启，没跑 `network start` 就没有网络事件。
- **拦截有延迟**：Fetch 会让该标签页所有请求经过扩展；任务结束必须 `intercept clear`。
- **拦截规则在扩展内存**：Service Worker 重启后需要重新添加。
- **产物不脱敏**：HAR / 控制台 / 拦截日志默认保留 Cookie、Authorization、POST body；写入 `chrome-bridge-artifacts/`。
- **`chrome://` 页面不可调试**：`chrome.debugger` 不能控制这类页面。
- **调试黄条**：附着后页面顶部会出现「正在调试此浏览器」，是 Chrome 正常提示；`detach` 可移除。
- **一个标签页一个调试器**：页面开着 DevTools 时会报 `Another debugger is already attached`，先关闭 DevTools。
- **trace 文件可能很大**：先录 3–10 秒；`--screenshots` 会显著增大文件。
- **设备模拟按标签页生效**：任务结束用 `device reset` / `viewport reset` 恢复。
- **时区/语言不能由扩展覆盖**：Chrome 会报 “only available to trusted clients”；设备预设只改视口、触摸和 UA。
- **自动弹窗规则在扩展内存**：Service Worker 重启后需要重新 `dialog set`。
- **不要重启用户的浏览器**，也不要在未确认时关闭标签页。
- **不可逆操作先确认**：付款、删除、发送消息、提交表单前必须让用户确认。

---

## 7. 清理

任务完成后按需收尾：

```bash
node .../bridge.js network stop --browser 1 --tab 123
node .../bridge.js intercept clear --browser 1 --tab 123
node .../bridge.js send '{"cmd":"detach","tabId":123,"browser":1}'
```

- `network stop`：停止网络事件（模型仍保留，可继续 list/har）
- `intercept clear`：关闭 Fetch 拦截并删除规则
- `detach`：移除页面顶部黄条

---

## 8. HTTP API（备用）

CLI 只是薄封装。需要直接调用时：

```powershell
Invoke-RestMethod http://127.0.0.1:8765/health
Invoke-RestMethod http://127.0.0.1:8765/browsers

Invoke-RestMethod -Method Post -ContentType 'application/json' `
  -Body '{"browser":"Edge","cmd":"tabs","query":{"active":true}}' `
  http://127.0.0.1:8765/cmd
```

核心接口：

- `GET /health` / `GET /browsers` / `GET /env?browser=`
- `POST /cmd`：`{ browser, cmd, ... }`
- 事件 / 网络 / HAR / 控制台：见 [references/network-har.md](references/network-har.md)

设置 `BRIDGE_TOKEN` 后，除 `/health` 外都要带 `X-Bridge-Token`；CLI 会自动读取。

---

## 9. 故障排查（摘要）

| 现象 | 处理 |
| --- | --- |
| `NO_BROWSER` / 退出码 2 | 安装扩展或打开浏览器 |
| `MULTIPLE_BROWSERS` | 加 `--browser` |
| `timeout after ...` | 先检查是否 discarded；再 `reload` 或增大 `--timeout` |
| 没有网络/事件 | 先 `network start`；确认扩展 1.4.0+ |
| 拦截后页面卡住 | `intercept clear`，看 `intercept log` |
| `Another debugger` | 关闭 DevTools |

完整列表见 [references/troubleshooting.md](references/troubleshooting.md)。
