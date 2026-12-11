# 请求拦截规则

> 当用户要 block / mock / redirect / 改请求头 / 改请求体时，读这个文件。
> 拦截在扩展侧用 CDP `Fetch` 域执行，规则按标签页隔离。

## 规则结构

```json
{
  "id": "block-ads",
  "enabled": true,
  "priority": 10,
  "times": 5,
  "match": {
    "url": "*ads*",
    "method": ["GET", "POST"],
    "resourceType": ["XHR", "Fetch", "Script", "Image"],
    "stage": "Request",
    "status": "2xx",
    "requestHeaders": { "X-Test": "*" },
    "responseHeaders": { "Content-Type": "*json*" },
    "postData": "*token*"
  },
  "action": "block",
  "errorReason": "BlockedByClient"
}
```

### match 字段

| 字段 | 说明 |
| --- | --- |
| `url` / `urlPattern` | glob（`*`、`?`）或 `regex:^https://...`，也支持 `{ "contains": "..." }`、`{ "exact": "..." }` |
| `method` | 字符串或数组；`*` 表示全部 |
| `resourceType` | `Document` / `XHR` / `Fetch` / `Script` / `Image` / `Stylesheet` / `Font` / `Media` 等 |
| `stage` | `Request`（默认）或 `Response` |
| `status` | 响应状态：`200`、`2xx`、`400-499`，可逗号分隔 |
| `requestHeaders` / `responseHeaders` | `{ "Header-Name": "glob" }` 或 `[{ "name": "...", "value": "..." }]` |
| `postData` / `requestBody` | 匹配 POST body |

### action

| action | 说明 |
| --- | --- |
| `continue` | 放行；可改 `url` / `method` / `headers` / `addHeaders` / `removeHeaders` / `postData` |
| `block` | `Fetch.failRequest`，`errorReason` 默认 `BlockedByClient` |
| `mock` | 直接返回响应：`status` / `statusText` / `headers` / `contentType` / `body` / `bodyBase64` |
| `redirect` | 返回 302（或指定 `status`），`location` 指向新地址 |
| `delay` | 延迟 `delayMs` 后放行；任意 action 都可以加 `delayMs` |

其他字段：`priority`（越大越先匹配）、`times`（命中 N 次后自动失效）、`enabled`。

## 常用示例

```bash
# 1) 拦截广告脚本
node .../bridge.js intercept add --browser 1 --tab 123 --rule '{
  "id": "block-ads",
  "priority": 10,
  "match": { "url": "*ads*", "resourceType": ["Script", "Image"] },
  "action": "block"
}'

# 2) Mock 一个 JSON 接口
node .../bridge.js intercept add --browser 1 --tab 123 --rule '{
  "match": { "url": "*/api/user", "method": "GET" },
  "action": "mock",
  "status": 200,
  "headers": { "Content-Type": "application/json" },
  "body": "{\"name\":\"mock\"}"
}'

# 3) 给所有 API 请求加头
node .../bridge.js intercept add --browser 1 --tab 123 --rule '{
  "match": { "url": "*/api/*", "resourceType": ["XHR", "Fetch"] },
  "action": "continue",
  "addHeaders": { "X-Debug": "1" }
}'

# 4) 把请求重定向到本地
node .../bridge.js intercept add --browser 1 --tab 123 --rule '{
  "match": { "url": "*/old-api/*" },
  "action": "redirect",
  "location": "http://127.0.0.1:3000/new-api/"
}'

# 5) 在响应阶段替换 body
node .../bridge.js intercept add --browser 1 --tab 123 --rule '{
  "match": { "url": "*/config.json", "stage": "Response" },
  "action": "mock",
  "status": 200,
  "headers": { "Content-Type": "application/json" },
  "body": "{\"feature\":true}"
}'

# 查看 / 删除 / 清空
node .../bridge.js intercept list --browser 1 --tab 123
node .../bridge.js intercept remove --browser 1 --tab 123 --id block-ads
node .../bridge.js intercept clear --browser 1 --tab 123

# 查看命中日志
node .../bridge.js intercept log --browser 1 --tab 123
```

## PowerShell 与规则文件

Windows PowerShell 会吞掉内联 JSON 的引号。规则里含 `*`、空格、HTML、CSS 时，
直接写 `--rule-file`：

```powershell
# rule.json
@'
{
  "id": "mock-example",
  "priority": 100,
  "match": { "url": "*example.com*", "stage": "Request" },
  "action": "mock",
  "status": 200,
  "headers": { "Content-Type": "text/html; charset=utf-8" },
  "body": "<html><body><h1>MOCKED</h1></body></html>"
}
'@ | Set-Content -Encoding utf8 rule.json

node .../bridge.js intercept add --browser 1 --tab 123 --rule-file .\rule.json
```

`--rule -` 也可以从 stdin 读取。简单规则（纯字母、数字、无空格）才适合内联 `--rule`。

## 注意事项

- 拦截会让该标签页的所有请求都经过 `Fetch`（`urlPattern: "*"`），有一定延迟。
- 任务结束或调试完请 `intercept clear`，避免规则长期影响用户浏览。
- 没有命中规则的请求会自动 continue；规则执行出错时也会尝试 continue，并写入 `intercept log`。
- 规则保存在扩展内存里，Service Worker 重启后需要重新添加。
- `stage: "Response"` 只能匹配响应阶段；不要用它去改请求头。
- 多个规则按 `priority` 降序匹配，命中第一条后不再继续。

## 验证

1. `intercept list` 确认规则已启用。
2. 触发一次匹配请求（刷新页面 / 调用接口）。
3. `intercept log` 看 `matched`、`action`、`status`、`error`。
4. 用 `eval` 读页面结果或 `network list` 确认请求被替换/放行。
5. **始终** `intercept clear` 收尾。
