# 插件索引

本MD由小虾仁出品
免费共享任何人皆可转载

> 适用版本 0.4.5 · 2026-11-28
> 每个插件跑在独立的 `utilityProcess` 里，只能通过权限白名单碰主程序。

---

## 自带插件

| 插件 | 自动启动 | 干什么 | 权限 |
|---|---|---|---|
| [clock-mood](clock-mood/) | ✓ | 按时辰换表情 | `pet` `log` |
| [drink-water](drink-water/) | ✓ | 定时提醒喝水 | `notify` `log` |
| [screen-comment](screen-comment/) | ✓ | **0.4.5 新增** · 每 3 分钟看屏幕吐槽 | `screen` `pet` `notify` `log` `storage` `say` |
| [screen-eye](screen-eye/) | ✓ | **0.4.5 新增** · 屏幕理解 + 鼠标控制的总开关 | `screen` `mouse` `pet` `log` `storage` `menu` `say` |
| [point-click](point-click/) | ✗ | **0.4.5 新增** · 指哪打哪 demo（定位 → 划过去 → 瞄准 → 点 → 验证） | `screen` `mouse` `log` |
| [wiggle](wiggle/) | ✗ | 让她晃一下 | `pet` |
| [allmight](allmight/) | ✗ | 示例：全都能干 | 9 个 |

---

## 权限白名单（14 种）

| 权限 | 能做的事 |
|---|---|
| `pet` | 切表情、播动作、设参数 |
| `say` | 让她说话（气泡 + TTS） |
| `notify` | 系统通知 |
| `log` | 写 `action.log` |
| `storage` | 插件私有 KV |
| `menu` | 注册右键菜单项 |
| `screen` | **0.4.5 新增** · 截屏、读屏幕信息 |
| `mouse` | **0.4.5 新增** · 移动光标、点击、滚轮、拖拽 |
| `clipboard` | 读写剪贴板 |
| `fs` | 读写文件（限定用户目录） |
| `net` | HTTP 请求 |
| `exec` | 启动外部程序 |
| `timer` | `setInterval` / `setTimeout` |
| `window` | 窗口控制 |

---

## 写自己的插件

看 [../docs/插件开发.md](../docs/插件开发.md)。

**两个必须知道的坑**：

**① `handlers.event` 只有一个槽位**

```js
// ✗ 错误：第二次覆盖第一次
api.onEvent("click", onClick);
api.onEvent("menu", onMenu);

// ✓ 正确：合并成一个回调
api.onEvent(["click", "rub", "menu"], async (kind, payload) => {
  if (kind === "click") { ... }
  if (kind === "menu") { ... }
});
```

**② 菜单项必须先勾选才响应**

插件在主菜单里是 `type: "checkbox"`（勾选 = 运行中）。
插件的 `menuItems` 被推成一个 `submenu`，标签是 `"    " + name + " ▸"`。
