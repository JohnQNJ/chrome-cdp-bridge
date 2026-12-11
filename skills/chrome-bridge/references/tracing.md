# Tracing（DevTools Performance 风格）

> 当用户要录制完整性能 trace、导出 `trace.json`、在 Perfetto / chrome://tracing 打开时，读这个文件。
> `Performance.getMetrics` 只是离散指标，不是 trace；完整时间线用 `trace`。

## 命令

```bash
# 一次性录制 5 秒（最常用）
node .../bridge.js trace --browser 1 --tab 123 --duration 5 --out trace.json

# 显式开始 / 停止
node .../bridge.js trace start --browser 1 --tab 123 --out trace.json
node .../bridge.js trace stop  --browser 1 --tab 123 --timeout 30000

# 查看 / 取消
node .../bridge.js trace status --browser 1 --tab 123
node .../bridge.js trace cancel --browser 1 --tab 123
```

默认输出：

```text
<当前工作目录>/chrome-bridge-artifacts/trace-<timestamp>.json
```

可用 `--out <file>` 或 `CHROME_BRIDGE_OUT_DIR` 覆盖。

## 预设

`--preset`：

| preset | 内容 |
| --- | --- |
| `minimal` | `devtools.timeline,toplevel` |
| `default` | timeline + v8 + blink + cc + gpu |
| `full` | 再加 netlog、latencyInfo、cpu_profiler、devtools timeline frame |
| `screenshots` | default + `disabled-by-default-devtools.screenshot` |

也可以：

```bash
--categories devtools.timeline,toplevel,v8,my.custom.category
--screenshots          # 追加截图分类
```

## 输出怎么用

1. 打开 [Perfetto UI](https://ui.perfetto.dev/)
2. 把 `trace.json` 拖进去
3. 或打开 `chrome://tracing` → Load → 选择文件
4. 或 DevTools Performance 面板 → Load profile

## 实现方式（给排查用）

- `Tracing.start` 使用 `transferMode: "ReturnAsStream"`，不会把大量事件通过 WebSocket 回传。
- `Tracing.end` 后等待 `Tracing.tracingComplete` 事件，拿 `stream` handle。
- 服务端循环 `IO.read`（1 MB/次）写入文件，最后 `IO.close`。
- 全程只依赖事件流里一个完成事件，不会挤爆事件缓冲。

## 注意

- trace 文件可能很大（几十 MB 到几百 MB），录制时间不要过长；先 3–10 秒。
- `--screenshots` 会显著增大文件。
- 录制期间可以正常操作页面；导航、点击、网络请求都会进入 trace。
- trace 期间如果扩展重连 / 标签页关闭，服务端会报错，重新录制即可。
- `trace stop` 默认等待 30 秒；大 trace 或页面卡顿时可加 `--timeout 60000`。
