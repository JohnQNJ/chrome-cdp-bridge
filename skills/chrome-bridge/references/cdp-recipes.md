# CDP 常用配方

所有示例都假设：

```bash
BRIDGE="node .opencode/skills/chrome-bridge/scripts/bridge.js"
```

（PowerShell 下不要直接写 `$BRIDGE ...`，请写完整的 `node .../bridge.js`，或使用调用运算符 `& $BRIDGE ...`。）

并已经通过 `ensure` 拿到目标浏览器的 `--browser` 选择器和标签页 `tabId`。

> 桥接现在会把 CDP 事件转发给 Agent（`Network.*`、`Runtime.consoleAPICalled`、`Log.entryAdded`、`Fetch.*` 等）。
> 网络请求、HAR、控制台日志优先用 `network` / `console` / `events` 子命令，见 SKILL.md 第 4 节；
> 原始 `cdp` 仍然可以执行一次性命令。

> **Windows PowerShell 注意**：下面示例使用 bash 风格的单引号 JSON。
> PowerShell 5.1 会吞掉参数内的双引号；简单对象通常能被 CLI 宽松解析，
> 复杂参数（含空格、括号、UA、JS 代码）请改用 `--params-file` 或 `--params -`，
> 见文末「PowerShell 传参」。

---

## 读取页面

```bash
# 标题 / URL / 可见文本
$BRIDGE eval --browser Edge --tab 123 \
  --expression "({title: document.title, url: location.href, text: document.body.innerText.slice(0, 2000)})"

# 某个元素的 HTML / 文本 / 属性
$BRIDGE eval --browser Edge --tab 123 \
  --expression "(() => { const el = document.querySelector('h1'); return el && {html: el.outerHTML, text: el.innerText}; })()"

# 页面里所有链接
$BRIDGE eval --browser Edge --tab 123 \
  --expression "[...document.querySelectorAll('a')].slice(0,50).map(a => ({text:a.innerText.trim(), href:a.href}))"
```

等价的原生 CDP：

```bash
$BRIDGE cdp --browser Edge --tab 123 --method Runtime.evaluate \
  --params '{"expression":"document.title","returnByValue":true}'
```

---

## 导航 / 刷新

```bash
$BRIDGE navigate --browser Edge --tab 123 --url "https://example.com"

$BRIDGE cdp --browser Edge --tab 123 --method Page.navigate \
  --params '{"url":"https://example.com"}'

$BRIDGE cdp --browser Edge --tab 123 --method Page.reload \
  --params '{"ignoreCache":true}'
```

导航是异步的。之后用 `eval` 读 `document.readyState`，或等待某个元素出现：

```bash
$BRIDGE eval --browser Edge --tab 123 \
  --expression "new Promise(r => { const t = setInterval(() => { if (document.querySelector('#main')) { clearInterval(t); r('ready'); } }, 200); setTimeout(() => { clearInterval(t); r('timeout'); }, 10000); })"
```

---

## 点击

先取元素中心坐标：

```bash
$BRIDGE eval --browser Edge --tab 123 \
  --expression "(() => { const el = document.querySelector('button.submit'); if (!el) return null; const r = el.getBoundingClientRect(); return {x: r.left + r.width/2, y: r.top + r.height/2, w: r.width, h: r.height}; })()"
```

再派发真实鼠标事件（把 `x` / `y` 换成上一步结果）：

```bash
$BRIDGE cdp --browser Edge --tab 123 --method Input.dispatchMouseEvent \
  --params '{"type":"mouseMoved","x":300,"y":200}'

$BRIDGE cdp --browser Edge --tab 123 --method Input.dispatchMouseEvent \
  --params '{"type":"mousePressed","x":300,"y":200,"button":"left","clickCount":1}'

$BRIDGE cdp --browser Edge --tab 123 --method Input.dispatchMouseEvent \
  --params '{"type":"mouseReleased","x":300,"y":200,"button":"left","clickCount":1}'
```

坐标是**视口坐标**。如果元素在视口外，先滚动：

```bash
$BRIDGE eval --browser Edge --tab 123 \
  --expression "document.querySelector('button.submit').scrollIntoView({block:'center'})"
```

---

## 输入文本

先聚焦输入框，再插入文本：

```bash
$BRIDGE eval --browser Edge --tab 123 \
  --expression "document.querySelector('input[name=q]').focus()"

$BRIDGE cdp --browser Edge --tab 123 --method Input.insertText \
  --params '{"text":"OpenCode"}'
```

按回车：

```bash
$BRIDGE cdp --browser Edge --tab 123 --method Input.dispatchKeyEvent \
  --params '{"type":"keyDown","key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"nativeVirtualKeyCode":13}'

$BRIDGE cdp --browser Edge --tab 123 --method Input.dispatchKeyEvent \
  --params '{"type":"keyUp","key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"nativeVirtualKeyCode":13}'
```

如果要模拟逐字输入（触发 `keydown` / `input` 事件），用 `Input.dispatchKeyEvent` 的
`type: "char"` + `text`，或直接对元素 `el.value = ...` 后派发 `input` 事件（不推荐用于受控组件）。

---

## 滚动

```bash
# 鼠标滚轮（x/y 为视口坐标）
$BRIDGE cdp --browser Edge --tab 123 --method Input.dispatchMouseEvent \
  --params '{"type":"mouseWheel","x":600,"y":400,"deltaX":0,"deltaY":800}'

# 或直接滚到某处
$BRIDGE eval --browser Edge --tab 123 --expression "window.scrollTo(0, document.body.scrollHeight)"
```

---

## 截图

```bash
# 当前视口
$BRIDGE screenshot --browser Edge --tab 123 --file shot.png

# 整页（captureBeyondViewport）
$BRIDGE screenshot --browser Edge --tab 123 --file full.png --full-page

# JPEG + 质量
$BRIDGE cdp --browser Edge --tab 123 --method Page.captureScreenshot \
  --params '{"format":"jpeg","quality":80}'
```

原生 CDP 返回 base64；`screenshot` 子命令会帮你解码并写文件。

---

## DOM 查询

```bash
$BRIDGE cdp --browser Edge --tab 123 --method DOM.getDocument --params '{"depth":1}'
# 返回 root.nodeId，例如 1

$BRIDGE cdp --browser Edge --tab 123 --method DOM.querySelector \
  --params '{"nodeId":1,"selector":"#app"}'
# 返回 nodeId，例如 42

$BRIDGE cdp --browser Edge --tab 123 --method DOM.getOuterHTML \
  --params '{"nodeId":42}'
```

大多数场景直接用 `Runtime.evaluate` + `querySelector` 更简单。

---

## Cookie / 存储

```bash
# 当前页面的 Cookie
$BRIDGE cdp --browser Edge --tab 123 --method Network.getCookies \
  --params '{"urls":["https://example.com"]}'

# 所有 Cookie
$BRIDGE cdp --browser Edge --tab 123 --method Network.getAllCookies

# 设置 Cookie
$BRIDGE cdp --browser Edge --tab 123 --method Network.setCookie \
  --params '{"name":"foo","value":"bar","domain":".example.com","path":"/"}'

# localStorage / sessionStorage
$BRIDGE eval --browser Edge --tab 123 \
  --expression "({local: {...localStorage}, session: {...sessionStorage}})"
```

---

## 网络

```bash
# 启用 Network 域（事件会转发给桥接服务；更推荐用 network start）
$BRIDGE network start --browser Edge --tab 123

# 清缓存
$BRIDGE cdp --browser Edge --tab 123 --method Network.clearBrowserCache

# 设置额外请求头
$BRIDGE cdp --browser Edge --tab 123 --method Network.setExtraHTTPHeaders \
  --params '{"headers":{"X-Debug":"1"}}'

# 读取某个请求的响应体（需要 requestId；也可以用 network body）
# $BRIDGE network body --browser Edge --tab 123 --request <requestId> --which response
```

---

## 视口 / UA / 时区

```bash
# 模拟移动端视口
$BRIDGE cdp --browser Edge --tab 123 --method Emulation.setDeviceMetricsOverride \
  --params '{"width":390,"height":844,"deviceScaleFactor":3,"mobile":true}'

# 清除模拟
$BRIDGE cdp --browser Edge --tab 123 --method Emulation.clearDeviceMetricsOverride

# 覆盖 UA
$BRIDGE cdp --browser Edge --tab 123 --method Network.setUserAgentOverride \
  --params '{"userAgent":"Mozilla/5.0 ..."}'

# 覆盖时区
$BRIDGE cdp --browser Edge --tab 123 --method Emulation.setTimezoneOverride \
  --params '{"timezoneId":"Asia/Shanghai"}'
```

---

## 性能 / 可访问性

```bash
$BRIDGE cdp --browser Edge --tab 123 --method Performance.enable
$BRIDGE cdp --browser Edge --tab 123 --method Performance.getMetrics

$BRIDGE cdp --browser Edge --tab 123 --method Accessibility.getFullAXTree
```

---

## 调试器管理

```bash
# 查看/激活标签页
$BRIDGE cdp --browser Edge --tab 123 --method Page.bringToFront

# 断开调试器，移除页面顶部黄条
$BRIDGE send '{"cmd":"detach","tabId":123,"browser":"Edge"}'
```

---

## PowerShell 传参

- 简单对象用**单引号**包住，内部可以省略双引号：`--query '{active:true}'`、
  `--params '{type:mousePressed,x:300,y:200,button:left,clickCount:1}'`
- 含空格 / 括号 / JS 代码 / UA 等复杂 JSON，用 here-string 从 stdin 传入：

```powershell
@'
{
  "expression": "document.body.innerText.slice(0, 500)",
  "returnByValue": true
}
'@ | node .opencode/skills/chrome-bridge/scripts/bridge.js cdp `
  --browser Edge --tab 123 --method Runtime.evaluate --params -
```

- 或者先写文件，再 `--params-file` / `--query-file`：

```powershell
'{"expression":"document.title","returnByValue":true}' | Set-Content -Encoding utf8 params.json
node .opencode/skills/chrome-bridge/scripts/bridge.js cdp --browser Edge --tab 123 `
  --method Runtime.evaluate --params-file params.json
```

- 读取页面内容时优先用 `eval --expression`，它不经过 JSON：

```powershell
node .opencode/skills/chrome-bridge/scripts/bridge.js eval --browser Edge --tab 123 `
  --expression "({title: document.title, text: document.body.innerText.slice(0,500)})"
```

- 含中文时确保终端/文件使用 UTF-8。
