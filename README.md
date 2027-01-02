# Project Fatfish · 肥鱼计划

> **Windows 上的 AI 桌面宠物 / Live2D 桌宠** —— Electron 桌面应用，接 DeepSeek 大模型（DSH Agent），有长期记忆、场景聊天、摄像头头部追踪、表情包、本地 TTS。

一个跑在 Windows 桌面上的 **Live2D 桌面宠物**：透明置顶窗口、摄像头头部追踪、场景聊天大窗、SQLite + RAG 长期记忆、Agent 内核（能看屏幕、看摄像头、替你干活）、本地语音（GPT-SoVITS）。

**关键词**：大肥鱼 · 大肥鱼桌宠 · 大肥鱼桌面宠物 · 肥鱼计划 · Project Fatfish · Live2D 桌宠 · 桌面宠物 Windows · AI 桌宠 · Electron 桌面应用 · DeepSeek 桌宠 · 桌宠 大模型 · Live2D 桌面宠物开源 · 二次元桌宠 · 桌宠 记忆系统 · AI Agent 桌面助手 · 非商用开源

## 功能

- **Live2D 桌宠**：透明置顶窗口；点击 / 摸头互动（按身体分区触发表情、动作、台词）；表情、装扮、体型、大小、视线跟随
- **摄像头追踪**：MediaPipe Face Landmarker（头部/视线跟随）
- **场景聊天大窗**：Live2D 舞台 + 聊天气泡 + 头像；消息入场动画；上滚时「回到底部」
- **记忆系统**：SQLite（消息 / 事实 / 摘要）+ 本地 BM25 RAG 检索注入对话
- **Agent 内核**：内置 DeepSeek Harness（DSH）工具调用，能看屏幕、看摄像头、读写文件
- **控制台**：统计 / 菜单 / 日记 / 记忆海（记忆可视化）
- **表情包**：聊天回复按概率带一张表情包
- **语音**：GPT-SoVITS 本地 TTS（可选）；RVC 变声（可选）
- **自动更新**：读取官网 latest.json → 下载 → 静默安装 → 重启

## 运行

需要 Windows 10/11、Node.js 20+。

```bash
npm install
npx electron .
```

或者双击根目录的 `启动桌宠.bat`。

首次启动先在设置里填 DeepSeek API Key（或使用内置 DSH 的账号）。语音（GPT-SoVITS / RVC）要另外起本地服务，不开也能跑。

## 构建

```bash
npm run build      # electron-builder --win --x64 → release/
```

## 目录结构

```
electron/    主进程：main.js、menu.mjs、preload.cjs、ipc/、rag.mjs、updater.mjs、tts.mjs、scene-tools.mjs …
dist/        渲染层：index.html（桌宠）、chat.html（场景聊天）、console.html（控制台）、memorysea/、boot/
plugins/     插件（桌面插件系统）
build/       打包图标等资源
```

## 文档

- [功能总览](docs/功能总览.md)
- [功能实现](docs/功能实现/)：鼠标交互、外观系统、语音系统、DSH 联动、聊天窗口、面捕、物理系统、右键菜单、插件系统、性能、Agent 工具层、记忆系统、看世界
- [使用说明](docs/使用说明.txt)
- [构建与发布](docs/构建与发布.md)
- [插件开发](docs/插件开发.md)
- [技术笔记](docs/技术笔记.md)
- [已知问题](docs/已知问题.md)
- [更新日志](docs/更新日志-0.5.1到0.5.3.md)
- [更新日志 0.5.4 → 0.5.5](docs/更新日志-0.5.4到0.5.5.md)
- [更新日志 0.5.5 → 0.5.6](docs/更新日志-0.5.5到0.5.6.md)

## 仓库里没有的东西

- `node_modules/`、`release/`、`vendor/`（依赖 / 打包产物 / DSH 运行时，`npm install` + 自备 DSH 运行时）
- `dist/assets/model*`：**Live2D 模型**（版权归原作者，请在设置里导入自己的模型）
- `dist/wasm/`、`dist/models/`：MediaPipe 的 wasm 与 face_landmarker（`npm i @mediapipe/tasks-vision` 可取）
- `build/voice/`：预生成语音
- `dist/assets/*.bak*`、`*.bak`：本地备份文件

## 许可

**非商业使用许可**（见 [LICENSE](./LICENSE)）—— 可以免费学习、修改、非商业使用与分发，**禁止商业用途**，商业使用需联系作者授权。

第三方组件（pixi.js、pixi-live2d-display、Live2D Cubism Core、MediaPipe、React、memorysea client.js 等）遵循各自协议。
