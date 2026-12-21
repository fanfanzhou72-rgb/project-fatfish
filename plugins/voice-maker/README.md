# 语音制作器（voice-maker）· 傻瓜版

本MD由小虾仁出品
免费共享任何人皆可转载

> 适用版本 0.5.1 · 2026-12-16

**一键**：右键菜单 → 插件 ▸ 语音制作器 ▸ **一键补齐缺失语音（自动开服务）**

插件自己干的事：

1. 读台词表（`api.voice.lines()`）+ 语音目录（`api.voice.dir()`），算出缺哪些 `line_XX.wav`
2. 自动找 **GPT-SoVITS 目录 / RVC 目录 / ffmpeg**（常见路径 + 扫 D:/C:/E: 根目录`)；找不到才需要配置里写全路径
3. 服务没开 → **自己把它拉起来**（GPT-SoVITS 等 `/docs` 200；RVC 等 `/health` ok 且 sr=40000）
4. 缺的每条走四步：`9880 /tts` → ffmpeg `loudnorm(-20/TP-3)` → `7866 /convert` → ffmpeg `loudnorm(-22/TP-2)` → `line_XX.wav`
5. 做完 `api.voice.reload()`（渲染层重建台词索引）→ 通知 + 说一句

## 安装（傻瓜：拖到桌宠身上就行）

把 `语音制作器-插件.zip` **直接拖到桌宠角色身上** → 桌宠自动解压装到 `%APPDATA%\大肥鱼桌宠\plugins\voice-maker` 并启用（会弹提示「插件装好了：语音制作器」）→ 没了。

（不行再手动：把 `voice-maker` 文件夹放到 `%APPDATA%\大肥鱼桌宠\plugins\` → 重启桌宠）


## 可选配置（不改也能跑）

| 键 | 默认 | 说明 |
|---|---|---|
| ttsUrl / rvcUrl | http://127.0.0.1:9880 / :7866 | 服务地址 |
| ttsDir / rvcDir | 自动找 | GPT-SoVITS / RVC 安装目录 |
| ffmpeg | 自动找 | ffmpeg 可执行文件 |
| rvcVoice / rvcIndex | guanguanV1.pth / guanguanV1.index | RVC 音色 |
| refAudio | %APPDATA%\大肥鱼桌宠\voice\hn_long.wav | 参考音频 |
| promptText / promptLang | 固定 | 参考文本 |
| speed | 1.0 | 语速 |

## 用到的桌宠接口（voice 权限）

`api.voice.lines()` · `api.voice.dir()` · `api.voice.reload()`
