# 网络、事件、控制台与性能

> 当用户要抓包、过滤请求、导出 HAR、看控制台日志或性能指标时，读这个文件。
> 所有命令都支持 `--json`；多浏览器时必须带 `--browser`。

## 事件模型

扩展通过 `chrome.debugger.onEvent` 转发事件，服务端按 `clientId` + `tabId` 隔离，
每条事件有自增 `seq`，可用 `--since` 增量读取。

常见事件：

- `Network.requestWillBeSent` / `responseReceived` / `loadingFinished` / `loadingFailed`
- `Runtime.consoleAPICalled` / `Runtime.exceptionThrown`
- `Log.entryAdded`
- `Fetch.requestPaused` / `Fetch.authRequired`
- `Page.loadEventFired` / `Page.frameNavigated`

```bash
# 最近 100 条事件
node .../bridge.js events --browser 1 --limit 100

# 只看某个标签页 / 某类事件
node .../bridge.js events --browser 1 --tab 123 --method Network.* --limit 200

# 持续跟随（Ctrl+C 退出）
node .../bridge.js events --browser 1 --follow

# 等某个事件（例如导航完成）
node .../bridge.js wait-event --browser 1 --tab 123 --method Page.loadEventFired --timeout 10000
```

服务端事件缓冲默认 5000 条 / 16 MB，可通过 `BRIDGE_EVENT_LIMIT` / `BRIDGE_EVENT_BYTES` 调整。
返回里的 `dropped` 大于 0 表示溢出，应缩短录制时间。

## Network 请求记录

`Network.enable` 按标签页开启。开启后服务端把事件聚合成请求模型，支持资源类型、
HTTP 方法、状态码、URL 过滤；响应体通过 `Network.getResponseBody` 按需拉取。

```bash
# 开始 / 停止
node .../bridge.js network start --browser 1 --tab 123
node .../bridge.js network stop  --browser 1 --tab 123

# 列表（2xx / 400-499 / 404 等）
node .../bridge.js network list --browser 1 --tab 123 \
  --type xhr,fetch --method GET --status 2xx

# 完整请求/响应详情
node .../bridge.js network detail --browser 1 --request 123.45 --tab 123

# 响应体 / POST body
node .../bridge.js network body --browser 1 --tab 123 --request 123.45 --which response
node .../bridge.js network body --browser 1 --tab 123 --request 123.45 --which request --out body.txt

# 录制 10 秒并导出 HAR（默认包含响应体）
node .../bridge.js network har --browser 1 --tab 123 --duration 10 --out page.har
node .../bridge.js network har --browser 1 --tab 123 --no-bodies --out page.har

# 清空模型
node .../bridge.js network clear --browser 1 --tab 123
```

HAR 会完整保留请求头、响应头、Cookie、Authorization、POST body 和响应体，**默认不脱敏**。
如果页面包含敏感信息，导出后注意保存位置。

### HAR 的边界

- 响应体可能已被浏览器释放，`Network.getResponseBody` 会失败，HAR 条目仍保留并带 `content._error`。
- 尽量在页面加载前开始录制；大页面可以用 `--no-bodies` 先拿请求结构。
- HAR 只包含当前浏览器 + 指定标签页（不传 `--tab` 则是所有标签页）的模型。

## 控制台日志

```bash
# 收集 3 秒（临时 Runtime.enable / Log.enable）
node .../bridge.js console --browser 1 --tab 123 --duration 3

# 只看 error，并保存 JSON
node .../bridge.js console --browser 1 --tab 123 --duration 3 --level error --out console.json

# 直接读取当前缓冲区
node .../bridge.js console --browser 1 --tab 123 --level warning
```

`--duration` 需要 `--tab`；结束后默认关闭 Runtime/Log，`--keep` 可以保留。

## 性能指标

```bash
# Performance.getMetrics 快照
node .../bridge.js perf metrics --browser 1 --tab 123

# 连续采样 5 次，每次间隔 1 秒
node .../bridge.js perf metrics --browser 1 --tab 123 --watch 5 --interval 1000
```

`Performance` 域给的是离散指标（JS 堆、DOM 节点数、Layout/Script 时长等），
**不是** DevTools Performance 面板的完整 trace。完整 trace 见
[tracing.md](tracing.md)。

## 产物目录

HAR、控制台日志、拦截日志、响应体等默认写到：

```text
<当前工作目录>/chrome-bridge-artifacts/
```

可用 `CHROME_BRIDGE_OUT_DIR` 修改目录，或用 `--out <file>` 指定单个文件。

## HTTP 接口

| 接口 | 说明 |
| --- | --- |
| `GET /events?browser=&tabId=&method=&since=&limit=` | 读取事件（`method` 支持 `Network.*`） |
| `GET /events/wait?browser=&method=&since=&timeout=` | 长轮询等待事件 |
| `GET /events/cursor?browser=` | 当前事件游标 |
| `GET /network/requests?browser=&tabId=&type=&method=&status=&url=` | 请求列表 |
| `GET /network/requests/<requestId>?browser=&tabId=` | 请求详情 |
| `GET /network/body?browser=&requestId=&which=response` 或 `which=request` | 响应体 / POST body |
| `GET /network/har?browser=&tabId=&includeBodies=true` | 导出 HAR |
| `POST /network/clear?browser=&tabId=` | 清空网络模型 |
| `GET /console?browser=&tabId=&level=&since=` | 控制台日志 |
| `POST /console/clear?browser=` | 清空控制台缓冲 |

## 推荐顺序

1. `network start`（或 `console --duration`）
2. 触发页面请求 / 重新加载
3. `network list` 确认捕获到数据
4. `network detail` / `network body` 看细节
5. `network har` 导出
6. `network stop`，必要时 `detach`
