# 看屏幕 + 摸鼠标（示例插件）

本MD由小虾仁出品
免费共享任何人皆可转载

> 适用版本 0.4.5 · 2026-11-28
作者：小虾仁（大肥鱼桌宠）

演示两个系统级权限，桌宠从「只能被动被摸」变成「能主动看和动」。

## 权限

| 权限 | 说明 |
|---|---|
| `screen` | 截取屏幕画面（整屏 / 指定显示器 / 指定区域），返回 base64 |
| `mouse` | 读位置 / 移动 / 点击 / 滚轮 / 拖拽 |
| `say` | 把结果说出来 |
| `notify` | 弹系统通知 |
| `config` | 读写本插件配置 |
| `menu` | 往右键菜单注册菜单项 |
| `onEvent` | 订阅事件（这里用 `menu`） |

## 能干什么

右键桌宠 → 插件 ▸ 看屏幕 + 摸鼠标：

- **看一眼我的屏幕** —— 截一张，报出分辨率和文件大小
- **光标现在在哪** —— 读出光标坐标
- **把鼠标送到屏幕中央** —— 平滑移动光标到主屏工作区中心

## API

```js
// 截屏
const r = await api.captureScreen({ display: 0, maxWidth: 800, format: "png" });
// r = { ok, width, height, data(base64), bytes, displayBounds, allDisplays }

// 局部裁剪
await api.captureScreen({ rect: { x: 100, y: 100, width: 400, height: 300 } });

// 鼠标
await api.mouseControl({ action: "pos" });                              // { x, y }
await api.mouseControl({ action: "move", x: 960, y: 540, smooth: true });
await api.mouseControl({ action: "click", x: 100, y: 200, button: "left", clicks: 2 });
await api.mouseControl({ action: "scroll", delta: -3 });                // 负数向下
await api.mouseControl({ action: "drag", fromX: 100, fromY: 100, toX: 500, toY: 400 });

// 环境
const info = await api.screenInfo();
// info = { displays: [...], mouse: { available, error }, cursor: { x, y } }
```

## 配置

`plugin-config.json` 里的 `screen-eye` 段：

```json
{
  "screen-eye": {
    "watchSeconds": 0,
    "maxWidth": 800
  }
}
```

`watchSeconds` > 0 时定时截屏（上限 3600 秒），只打印尺寸不落盘。

## 已知边界

- **鼠标控制依赖 koffi**。装不上 / 加载失败时 `screenInfo().mouse.available` 为 false，截屏照常工作，只是移动不了鼠标
- **截屏是 base64 全量数据**。1920×1080 的 PNG 约 200~600KB，base64 再大 33%。别在循环里高频截屏
- **多显示器**：`display` 参数按 index 选（0 = 主屏），`rect` 用的是该显示器内的局部坐标
- **`mouseControl({action:"click"})` 会真的点到东西**。调试时先 `pos` 确认位置
