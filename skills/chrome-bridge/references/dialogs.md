# JavaScript 弹窗

> 当页面弹出 `alert` / `confirm` / `prompt` / `beforeunload`，导致自动化卡住时，读这个文件。

## 一次性处理

```bash
# 接受当前弹窗
node .../bridge.js dialog accept --browser 1 --tab 123

# 取消当前弹窗
node .../bridge.js dialog dismiss --browser 1 --tab 123

# prompt 输入文本
node .../bridge.js dialog accept --browser 1 --tab 123 --text "hello"
```

## 自动处理

适合页面会反复弹窗的场景。规则按标签页保存：

```bash
# 自动接受
node .../bridge.js dialog set --browser 1 --tab 123 --accept

# 自动取消
node .../bridge.js dialog set --browser 1 --tab 123 --dismiss

# prompt 自动填入文本
node .../bridge.js dialog set --browser 1 --tab 123 --accept --text "hello"

node .../bridge.js dialog list  --browser 1 --tab 123
node .../bridge.js dialog clear --browser 1 --tab 123
```

`dialog set` 会调用 `Page.enable`，这样扩展才能收到 `Page.javascriptDialogOpening` 事件。
事件到达后扩展自动调用 `Page.handleJavaScriptDialog`，并写入弹窗日志。

## 日志

```bash
node .../bridge.js dialog log --browser 1 --tab 123
node .../bridge.js dialog log --browser 1 --tab 123 --out dialog.json --json
```

日志字段：`tabId`、`accepted`、`type`（alert/confirm/prompt/beforeunload）、
`message`、`url`、`error`。

## 注意

- 自动规则保存在扩展内存里，Service Worker 重启后需要重新设置。
- `dialog clear` 只清除规则，不会关闭已经打开的弹窗；已经打开的用 `dialog accept/dismiss`。
- 如果页面在弹窗上阻塞，先处理弹窗，再发其他 CDP 命令。
- 后台标签页的 `alert` 可能被 Chrome 延迟到标签页激活时才真正显示；先用 `activate` 激活标签页。
- `dialog accept` / `dismiss` 对当前没有弹窗的页面会报 “No dialog is showing”，属正常。
