// Project Fatfish · 全屏加载页（0.4.6）
//
// 为什么要独立窗口而不是复用桌宠窗口：
//   桌宠窗口是一个 546×806 的透明小窗，跟着鼠标拖、跟着配置走。
//   加载页要「整图铺满屏幕、固定不动」—— 两者形态根本不同，硬塞会让
//   窗口在启动时跳一下尺寸，观感很差。
//
// 生命周期：
//   1. 主进程 ready 后立刻创建本窗口（全屏、不透明、置顶）
//   2. 同时创建桌宠窗口（隐藏），开始加载模型
//   3. 渲染层发 pet:ready → 本窗口淡出 → 关闭 → 桌宠窗口显示
//
// ⚠️ 踩过的坑（都别改回去）：
//   · skipTaskbar 必须是 false —— true 时窗口 isVisible 为 true、capturePage
//     有完整内容，但屏幕上和 desktopCapturer 里都是黑的（DWM 不合成）。
//   · 必须用 show() 而不是 showInactive() —— 同样的黑屏问题。
//   · 初始尺寸直接用主屏尺寸，不要 1×1 再 setBounds。
//   · focusable 必须 true。

import { BrowserWindow, screen } from "electron";
import fs from "node:fs";
import path from "node:path";

let bootWin = null;

export function createBootWindow({ log = () => {}, url = "app://local/boot.html" } = {}) {
  try {
    const d0 = screen.getPrimaryDisplay();
    bootWin = new BrowserWindow({
      x: d0.bounds.x,
      y: d0.bounds.y,
      width: d0.bounds.width,
      height: d0.bounds.height,
      useContentSize: false,
      frame: false,
      transparent: false,
      backgroundColor: "#05070c",
      hasShadow: false,
      roundedCorners: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: false,   // ⚠️ 必须 false，见文件头
      alwaysOnTop: true,
      focusable: true,      // ⚠️ 必须 true
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        webgl: false,
        webgl2: false,
      },
    });

    const d = screen.getPrimaryDisplay();
    bootWin.setBounds({ x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height });
    try { bootWin.setAlwaysOnTop(true, "screen-saver"); } catch {}
    try { bootWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}

    bootWin.webContents.on("did-finish-load", () => {
      log("[boot] did-finish-load", bootWin && !bootWin.isDestroyed() ? bootWin.webContents.getURL() : "?");
    });
    bootWin.webContents.on("did-fail-load", (_e, code, desc, u) => {
      log("[boot] did-fail-load", code, desc, u);
    });

    bootWin.loadURL(url).catch((e) => log("[boot] loadURL 失败", String((e && e.message) || e)));

    bootWin.once("ready-to-show", () => {
      try { bootWin.show(); } catch {}
      try { bootWin.setAlwaysOnTop(true, "screen-saver"); } catch {}
      log("[boot] 加载页已显示", d.bounds.width + "x" + d.bounds.height);
    });

    bootWin.on("closed", () => { bootWin = null; });
    return bootWin;
  } catch (e) {
    log("[boot] 创建失败", String((e && e.message) || e));
    return null;
  }
}

export function raiseBootWindow({ log = () => {} } = {}) {
  try {
    if (!bootWin || bootWin.isDestroyed()) return false;
    bootWin.setAlwaysOnTop(true, "screen-saver");
    bootWin.moveTop();
    log("[boot] 提到最前");
    return true;
  } catch (e) {
    log("[boot] 提前失败", String((e && e.message) || e));
    return false;
  }
}

export function setBootProgress(p) {
  try {
    if (!bootWin || bootWin.isDestroyed()) return;
    bootWin.webContents.executeJavaScript("window.__bootSetProgress && window.__bootSetProgress(" + Number(p) + ")").catch(() => {});
  } catch {}
}

export function setBootText(t) {
  try {
    if (!bootWin || bootWin.isDestroyed()) return;
    bootWin.webContents.executeJavaScript("window.__bootSetText && window.__bootSetText(" + JSON.stringify(String(t)) + ")").catch(() => {});
  } catch {}
}

export function closeBootWindow({ delayMs = 780, log = () => {} } = {}) {
  try {
    if (!bootWin || bootWin.isDestroyed()) return;
    const w = bootWin;
    bootWin = null;
    w.webContents.executeJavaScript("window.__bootHide && window.__bootHide()").catch(() => {});
    setTimeout(() => {
      try { if (!w.isDestroyed()) w.close(); } catch {}
      log("[boot] 加载页已关闭");
    }, delayMs);
  } catch (e) {
    log("[boot] 关闭失败", String((e && e.message) || e));
  }
}

export function forceCloseBootWindow() {
  try { if (bootWin && !bootWin.isDestroyed()) bootWin.close(); } catch {}
  bootWin = null;
}

export const isBootOpen = () => !!(bootWin && !bootWin.isDestroyed());
