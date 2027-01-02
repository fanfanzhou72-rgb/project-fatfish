# qq-bridge · QQ 接入

本MD由小虾仁出品
免费共享任何人皆可转载

> desk-pet 插件（Project Fatfish 0.5.4）

把 QQ 接进桌宠：QQ 消息 → 桌宠自带的 DSH 大脑 → 回复发回 QQ。

## 需要什么

1. **NapCat**（QQ 的 OneBot v11 协议端）已经装好并登录。
   - OneBot HTTP API 默认 `http://127.0.0.1:3000`
   - WebUI 默认 `http://127.0.0.1:6099/webui`（扫码登录用）
2. **NapCat 里把事件上报到本插件**：
   - 配置 → 网络配置 → HTTP 客户端 → 开启，URL 填 `http://127.0.0.1:8081/`
   - 或者直接改 `onebot11_<QQ号>.json` 的 `httpClients`

## 配置（`plugin-config.json` 的 `qq-bridge` 段）

```json
{
  "enabled": true,
  "port": 8081,
  "onebotUrl": "http://127.0.0.1:3000",
  "napcatWebui": "http://127.0.0.1:6099/webui",
  "allowUsers": "你的QQ号",
  "allowGroups": "你的群号",
  "groupRequireAt": true
}
```

| 字段 | 说明 |
|---|---|
| enabled | 开关，默认 false |
| port | 本插件收 OneBot 上报的端口，只绑 127.0.0.1（默认 8081） |
| onebotUrl | NapCat 的 OneBot HTTP API 地址 |
| napcatWebui | 菜单里「QQ 扫码登录」会打开的页面 |
| allowUsers | 私聊白名单（QQ 号，逗号分隔）；**留空 = 不回任何私聊** |
| allowGroups | 群白名单（群号，逗号分隔）；**留空 = 不回任何群** |
| groupRequireAt | 群里要 @ 机器人才回（默认 true） |

## 右键菜单（插件 ▸ QQ 接入）

- **QQ 接入 · 查看状态**：开关、上报口、OneBot 连通、登录 QQ、白名单、队列、最近收/发
- **QQ 接入 · 开关**：开 / 关
- **QQ 扫码登录（打开 NapCat 网页）**：打开 NapCat WebUI，自己扫码
- **QQ 接入 · 发测试消息**：给白名单第一个 QQ 发一条测试消息
- **QQ 接入 · 打开配置文件（填白名单）**：打开 plugin-config.json（没有 qq-bridge 段会先写一份默认模板）
- **QQ 接入 · 重读配置**：重新读 plugin-config.json

## 工作原理

```
QQ → NapCat（OneBot v11）→ POST http://127.0.0.1:8081/
   → 白名单过滤 / 群里 @ 判断 / 防回环
   → 入队列（最多 5 条，串行）
   → api.chat(文本)      ← 把 QQ 来的话注入桌宠对话，触发 DSH 回复
   → onEvent("chat") 拿到回复文本
   → 按行分段（≤6 段，间隔 600~1000ms）
   → POST OneBot send_private_msg / send_group_msg → 发回 QQ（失败重试 1 次）
```

## 已知限制

- 回复文本来自 `onEvent("chat")`，当前 renderer 只传前 200 字（`slice(0,200)`）——超长会被截；
  且 0.5.4 的 renderer 里没有调用 `window.petModels.onPluginChat`，**api.chat 目前并不生效**（见 NOTES.md 的「需要主会话处理」）。
- 同一时间只处理一条（队列串行）。
- 不自己启动 NapCat：需要用户先装好 NapCat 并登录。

## Windows 独立版启动

打开控制台的「QQ 接入」，点击「一键接入 QQ」。如果没有运行中的本机服务，首次使用请选择已经安装的独立版 NapCatWinBootMain.exe。桌宠会记住启动器路径，之后点击一次即可启动。路径变更时点「选择启动器」。不需要手写配置，也不会自动下载第三方程序。

用机器人账号的手机 QQ 扫描面板中的二维码并确认登录。没有二维码可点「打开登录页」。登录后核对面板里的账号，填写私聊或群白名单，点击「保存并应用」。白名单为空时不会回复。旧的手动配置 napcatBoot 仍兼容 bat 和 cmd 脚本。

WebUI 可用只表示登录页可以打开。请核对 OneBot HTTP 服务端、上报地址和桌宠监听端口。建议都使用 127.0.0.1。桌宠不会代改其他软件的网络配置。

## 收发验收

运行 node test/qq-bridge.cjs 可执行本地模拟测试。真实验收需从白名单账号私聊机器人，再在白名单群通过 QQ 成员列表选中机器人发起 @。核对发送方的两个会话、插件收发计数和群回复的 @ 对象。

2027-01-01 在 Windows 安装版上实测，私聊和群 @ 文字消息各一次，两个会话均收到指定回复，群回复正确 @ 发起者。此次未验证重启后免扫码登录。