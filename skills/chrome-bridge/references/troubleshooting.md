# 故障排查

> 当 `ensure`、CDP、网络录制或拦截出现异常时，读这个文件。

| 现象 | 处理 |
| --- | --- |
| `NO_BROWSER` / 退出码 2 | 按 `ensure` 的指引安装扩展或打开浏览器 |
| `MULTIPLE_BROWSERS` | 加 `--browser`，用 `status` 查看可选值 |
| `BROWSER_NOT_FOUND` | 名称写错或浏览器已断开；重新 `status` / `ensure` |
| `browser disconnected` | 浏览器关了或 Service Worker 被挂起；打开浏览器，点扩展图标「重新连接」 |
| `timeout after ...` | 目标标签页可能已 discarded/未加载，先 `reload --tab`；或页面忙、命令重，重试/增大 `--timeout` |
| 网络列表为空 | 先 `network start --tab <id>`；`Network.enable` 是按标签页开启的 |
| HAR 里没有响应体 | 响应体可能已被浏览器释放；在页面加载前开始录制，或增大 `maxResourceBufferSize`；也可 `--no-bodies` |
| `dropped > 0` | 事件缓冲溢出；缩短录制时间，或调大 `BRIDGE_EVENT_LIMIT` / `BRIDGE_EVENT_BYTES` |
| 拦截后页面卡住 | `intercept clear --tab <id>`；查看 `intercept log` 是否有规则报错 |
| 扩展没有事件/网络能力 | 浏览器里加载的还是旧扩展；到 `chrome://extensions` 重新加载 `output/extension`（1.4.0+） |
| `Already attached` / `Another debugger` | 关闭该标签页的 DevTools |
| 端口被占用 | 结束占用 8765 的进程；或同时修改 server/CLI 的 `BRIDGE_PORT` 与扩展里的 `WS_URL`（默认 8765） |
| 页面顶部有黄条 | 这是 `chrome.debugger` 的正常提示；任务结束用 `detach` 移除 |
| 规则明明写了却没生效 | 确认 `stage`、`resourceType`、`url` 是否匹配；看 `intercept log` 是否命中 |
| PowerShell 规则报 JSON 错误 | 复杂规则改用 `--rule-file`；不要依赖内联 JSON |

## 常用诊断命令

```bash
node .../bridge.js status
node .../bridge.js env --browser 1
node .../bridge.js events --browser 1 --limit 20
node .../bridge.js intercept log --browser 1 --tab 123
```

## 区分“扩展没连上”和“没有事件”

- `status` 有浏览器，但 `events` 为空：可能没有开启对应域，或标签页没有产生事件。
  - 网络：先 `network start --tab`
  - 控制台：先 `console --duration`
- `status` 没有浏览器：先解决扩展/浏览器连接，不要继续发 CDP。
- 扩展版本低于 1.4.0：事件流、拦截和自动弹窗不可用，重新加载 `output/extension`。
