# 视口与设备模拟

> 当用户要改视口尺寸、模拟手机/平板、2x retina 截图、覆盖 UA/时区/语言时，读这个文件。

## 视口

```bash
# 1280x720，DPR 1
node .../bridge.js viewport --browser 1 --tab 123 --width 1280 --height 720

# 2x retina（CSS 尺寸不变，截图分辨率更高）
node .../bridge.js viewport --browser 1 --tab 123 --width 1280 --height 720 --dpr 2

# 移动端视口 + 触摸
node .../bridge.js viewport --browser 1 --tab 123 --width 390 --height 844 --dpr 3 --mobile --touch

# 覆盖 UA
node .../bridge.js viewport --browser 1 --tab 123 --width 390 --height 844 --ua "Mozilla/5.0 ..."

# 恢复
node .../bridge.js viewport reset --browser 1 --tab 123
```

底层命令：

- `Emulation.setDeviceMetricsOverride`
- `Emulation.setTouchEmulationEnabled`
- `Emulation.setUserAgentOverride`

## 设备预设

```bash
node .../bridge.js device list
node .../bridge.js device --browser 1 --tab 123 --preset iphone-15
node .../bridge.js device --browser 1 --tab 123 --preset pixel-7
node .../bridge.js device --browser 1 --tab 123 --preset ipad-mini
node .../bridge.js device --browser 1 --tab 123 --preset desktop-1920
node .../bridge.js device reset --browser 1 --tab 123
```

可用预设：

| key | 设备 | 视口 | DPR |
| --- | --- | --- | --- |
| `iphone-15` | iPhone 15 | 393x852 | 3 |
| `iphone-se` | iPhone SE | 375x667 | 2 |
| `pixel-7` | Pixel 7 | 412x915 | 2.625 |
| `galaxy-s23` | Galaxy S23 | 360x780 | 3 |
| `ipad-mini` | iPad mini | 744x1133 | 2 |
| `desktop-1280` | Desktop | 1280x720 | 1 |
| `desktop-1920` | Desktop | 1920x1080 | 1 |
| `macbook-1440` | MacBook | 1440x900 | 2 |

`device --preset` 会同时设置视口、触摸和 UA；还可以加：

```bash
--dpr 2
--width 390 --height 844
--ua "custom user agent"
```

> Chrome 不允许扩展通过 `Emulation.setTimezoneOverride` / `setLocaleOverride` 覆盖时区或语言
> （会返回 “only available to trusted clients”），所以设备预设只改视口、触摸和 UA。

## 截图

`--dpr 2` 会让 `Page.captureScreenshot` 输出更高分辨率，而 CSS 布局尺寸不变：

```bash
node .../bridge.js viewport --browser 1 --tab 123 --width 1280 --height 720 --dpr 2
node .../bridge.js screenshot --browser 1 --tab 123 --file retina.png
node .../bridge.js viewport reset --browser 1 --tab 123
```

## 注意

- 设备模拟只影响当前标签页的渲染/UA，不会改变真实网络或浏览器安装。
- 模拟移动端后页面布局会变化；任务结束用 `device reset` / `viewport reset`。
- 目标标签页如果是 `discarded`，先 `reload --tab`。
- 一个标签页一个调试器；开着 DevTools 会报 `Another debugger is already attached`。
