# 看屏幕吐槽

本MD由小虾仁出品
免费共享任何人皆可转载

> 适用版本 0.4.5 · 2026-11-28
作者：小虾仁（大肥鱼桌宠）

定时截屏 → 交给视觉模型看一眼 → 她用自己那张嘴点评你。

API 自己填，支持任意 OpenAI 兼容端点。

## 支持的端点

| 服务 | baseURL | model 示例 |
|---|---|---|
| 通义千问 VL（阿里） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-vl-max` / `qwen-vl-plus` |
| 智谱 GLM-4V | `https://open.bigmodel.cn/api/paas/v4` | `glm-4v-flash` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` / `gpt-4o` |
| 月之暗面 | `https://api.moonshot.cn/v1` | `moonshot-v1-8k-vision-preview` |
| 本地 Ollama | `http://127.0.0.1:11434/v1` | `llava:13b` / `qwen2-vl:7b` |

**注意：DeepSeek 的 `deepseek-flash` 不支持图片输入**，所以这个插件要单独配一个视觉模型的 Key。

## 配置

打开 `%APPDATA%\大肥鱼桌宠\plugin-config.json`，加一段：

```json
{
  "screen-comment": {
    "apiKey": "sk-xxxxxxxxxxxxxxxx",
    "baseURL": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "model": "qwen-vl-max",
    "intervalMs": 120000,
    "maxWidth": 960
  }
}
```

| 字段 | 说明 | 默认 |
|---|---|---|
| `apiKey` | API Key（**明文存在这个文件里，别把这个文件发给别人**） | 空 |
| `baseURL` | OpenAI 兼容端点（不带到 `/chat/completions`，插件自己拼） | 空 |
| `model` | 视觉模型名 | 空 |
| `intervalMs` | 截屏间隔，单位毫秒，范围 30000 ~ 1800000 | 120000 |
| `maxWidth` | 送模型的图宽，越大越清楚越贵 | 960 |
| `persona` | 评论用的 system prompt，可留空用默认 | 见代码 |

## 用法

右键桌宠 → 插件 ▸ 看屏幕吐槽：

- **看看我在干什么** —— 立刻截一张，让她点评
- **开关定时吐槽** —— 打开后每 `intervalMs` 毫秒自动看一次

## 费用

- `qwen-vl-max`：约 0.02 元/张（960px）
- `glm-4v-flash`：**免费**
- `gpt-4o-mini`：约 0.01 元/张

按 2 分钟一次算，一天约 720 次。**想省钱用 `glm-4v-flash`，或者把 `intervalMs` 调到 600000（10 分钟）。**

## 她会怎么说话

默认 persona：

> 你是「大肥鱼」，住在用户桌面上的胖鱼桌宠。用你自己的语气（有点皮、嘴硬心软）
> 点评用户屏幕上正在做的事，一两句话，不超过 40 字。不要用 Markdown、不要 emoji、
> 不要列表。如果画面是桌面/看不出在干什么，就吐槽一句或者关心一句。

想让她更毒舌 / 更温柔，改 `persona` 就行。

## 隐私

**截图会发到你配的那个 API 服务商。** 屏幕上如果开着密码、私聊、证件，那些也会被发出去。

介意的话：
- 用本地 Ollama（`llava` / `qwen2-vl`），图不出本机
- 或者调长 `intervalMs`，只在需要时手动点「看看我在干什么」
