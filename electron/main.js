// Project Fatfish 肥鱼计划 · Electron 主进程（装配层）
// 透明无边框窗口 + 悬停驱动的鼠标穿透 + 置顶 + 手动拖动 + 托盘常驻 + 单实例
// IPC 注册按域拆到 electron/ipc/{window,app,pet}.mjs，这里只负责状态、窗口、托盘、生命周期
import { app, BrowserWindow, ipcMain, screen, protocol, net, Tray, Menu, nativeImage, dialog, powerMonitor, shell, clipboard, Notification, globalShortcut, crashReporter } from "electron";
import { spawn, execFileSync } from "node:child_process";
import nodeNet from "node:net";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ACTIVE_FPS, IDLE_FPS, LOW_FPS, IDLE_AFTER_MS, pickFps, describeFps } from "./fps.mjs";
import { register as registerWindowIpc } from "./ipc/window.mjs";
import { register as registerAppIpc } from "./ipc/app.mjs";
import { register as registerPetIpc } from "./ipc/pet.mjs";
import { register as registerAiIpc } from "./ipc/ai.mjs";
import { register as registerModelsIpc } from "./ipc/models.mjs";
import { register as registerPhysicsIpc, normalizePhysics as normalizePhysicsCfg, physicsMenu } from "./ipc/physics.mjs";
import * as modelsLib from "./models.mjs";
import { buildMenuTemplate, serializeTemplate, normalizeFace, emptyFace } from "./menu.mjs";
import { startBridge } from "./bridge.mjs";
import { register as registerSizeIpc } from "./ipc/size.mjs";
import { register as registerTtsIpc } from "./ipc/tts.mjs";
import { register as registerDshLinkIpc, normalizeDshLink as normalizeDshLinkCfg, EASINGS as DSH_EASINGS } from "./ipc/dsh-link.mjs";
import { startVisionApi } from "./ipc/vision-api.mjs";
import { ensureMemoryFolder } from "./memory-folder.mjs";
import { createBootWindow, closeBootWindow, raiseBootWindow, forceCloseBootWindow, isBootOpen } from "./boot-window.mjs";

// Windows 上透明窗口 + WebGL 的开关
// 注：enable-transparent-visuals 是 Chromium 内部开关，不在 Electron 官方 command-line-switches
//     文档里，跨大版本可能漂移。这里保留是因为部分显卡的透明合成仍然需要它，升 Electron 大版本时要复核。
// 署名：每次启动都写进日志，翻开日志第一眼就能看到
const AUTHOR_NOTICE = "Project Fatfish 肥鱼计划 · 作者 小虾仁 · 免费分享，禁止倒卖";
const SITE_URL = "http://8.213.129.132/";
const QQ_GROUP = "1129440892";
console.log("\n========================================\n" +
  "  " + AUTHOR_NOTICE + "\n" +
  "  模型：原画及拆分 神宫凉子 / Live2D 建模 霓虹猫_NeonNeko\n" +
  "  如果你是从别人手里拿到的，他不是作者。\n" +
  "========================================\n");

app.commandLine.appendSwitch("enable-transparent-visuals");
// 桌宠没有"用户手势"这个环节，不放开这条策略 AudioContext 会一直是 suspended，
// 表现就是「合成成功但没声音」。
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
// 曾经这里还有 appendSwitch("disable-gpu-compositing")，已删除：
// 它是 Electron #40515 黑底的错误解法，实测只把上限帧率从 103 压到 79、CPU/内存毫无改善。
// GPU 调优是单独一档活，本轮不引入其它开关。

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  // 用户导入的模型在 %APPDATA% 下，渲染进程读不到；用自定义协议映射绝对路径
  { scheme: "petmodel", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DEV = !!process.env.PET_DEV;
// ===== 数据目录锁定 =====
// productName 从「大肥鱼桌宠」改成了「Project Fatfish」，
// 而 Electron 的 userData 默认跟随 productName —— 不锁的话，
// 老用户的配置、插件、语音样本会全部"消失"（其实还在旧目录里）。
// 这里在 ready 之前显式指定回旧目录，改名对已有用户完全无感。
{
  const appDataRoot = app.getPath("appData");
  // 对比模式：PET_USERDATA 指定另一个 userData 目录。
  // 单实例锁是按 userData 判断的，换个目录就能同时开两个实例（一旧一新并排看）。
  const userDataName = process.env.PET_USERDATA || "大肥鱼桌宠";
  app.setPath("userData", path.join(appDataRoot, userDataName));
  if (process.env.PET_USERDATA) {
    console.log("[pet-main] 对比模式 userData =", userDataName);
  }
}

// 注意：app ready 之前 getPath("userData") 还拿不到应用名，路径会指向 Electron 默认目录，
// 于是「写进去了、读不回来」。所以配置路径必须等 ready 之后才算。
let CFG_PATH = null;

// 桌宠默认尺寸（逻辑 DIP）
const DEFAULT_W = 420;
const DEFAULT_H = 620;

// 光标轮询间隔（悬停命中 + 头部跟随）：32ms ≈ 31Hz。
// 只在光标「动过」时才发 IPC / 触发采样，静止时这里什么都不做。
const POLL_MS = 32;
// 渲染进程连续崩溃多少次就放弃
const MAX_RELOAD = 3;

let win = null;
let _bridge = null;   // DSH 联动桥
let tray = null;
let quitting = false;
let drag = null;        // 拖动会话：{ cx, cy, x, y, w, h }
let ignoring = null;    // 当前穿透状态，避免重复下发
let hoverHit = false;   // 渲染进程报上来的「光标是否压在角色身上」
let lastFps = null;     // 上一次下发的帧率档（null = 停）
let lastPoll = { x: NaN, y: NaN };
let crashCount = 0;
let crashTimer = null;
let interactionAt = Date.now();
let onBattery = false;    // 电池供电 -> LOW
let fullscreenApp = false; // 全屏应用检测（见 detectFullscreen 注释）
const activities = new Set();   // 渲染进程/后续模块上报的「正在忙」：action / stream ...

let cfg = {
  width: DEFAULT_W, height: DEFAULT_H, x: null, y: null, scale: 1, debug: false, escToQuit: true,
  // 生效模型：{ id, dir, entry }；null = 还没选过（启动按内置高清）
  model: null,
  // 表情 / 装扮 / 体型 / 手势的持久化状态（渲染进程上报，下次启动恢复）
  face: emptyFace(),
  // 物理：唯一真源，菜单/渲染进程都从这里读写（见 electron/ipc/physics.mjs）
  physics: normalizePhysicsCfg(null),
  // 情绪值（0~100，控制台总览的进度条）：随时间漂移 + 互动加值
  mood: { mood: 68, energy: 76, intimacy: 20, focus: 70, trust: 25 },
};
// 渲染进程上报的当前外观（右键菜单勾选就靠它）
let uiState = emptyFace();

// ---- 情绪值（0~100）：心情 / 精力 / 亲密度 / 口渴 / 饥饿 ----
const MOOD_KEYS = ["mood", "energy", "intimacy", "focus", "trust"];
const MOOD_DEFAULTS = { mood: 68, energy: 76, intimacy: 20, focus: 70, trust: 25 };
function normalizeMood(x) {
  const out = {};
  for (const k of MOOD_KEYS) {
    let v = Number(x && x[k]);
    if (!Number.isFinite(v)) v = MOOD_DEFAULTS[k];
    out[k] = Math.max(0, Math.min(100, v));
  }
  return out;
}
let moodBumpAt = 0;
function moodBump(kind) {
  const now = Date.now(); if (now - moodBumpAt < 1500) return; moodBumpAt = now;
  const mm = (cfg.mood = normalizeMood(cfg.mood));
  // 软上限：越接近 100 加得越少（到 100 只剩 25%）—— 防止互动把四维钉死在 100
  const add = (cur, d) => Math.min(100, cur + d * Math.max(0.25, 1 - cur / 100));
  if (kind === "touch") {
    mm.mood = add(mm.mood, 1.2); mm.intimacy = add(mm.intimacy, 0.3);
    mm.energy = Math.min(100, mm.energy + 0.15);
    mm.trust = add(mm.trust, 0.15); mm.focus = Math.min(100, mm.focus + 2);
  } else if (kind === "chat") {
    mm.mood = add(mm.mood, 0.8); mm.intimacy = add(mm.intimacy, 0.6); mm.trust = add(mm.trust, 0.4);
    mm.energy = Math.min(100, mm.energy + 0.6);
  }
  try { saveCfg(); } catch (e) {}
}
function moodTick() {
  const mm = (cfg.mood = normalizeMood(cfg.mood));
  // 自然衰减（每 60 秒一次；touch / chat 时 moodBump 会加回来）
  // 精力：深夜（0~7 点）或电量见底 → 休息回升；其它时间慢慢掉
  { const hr = new Date().getHours(); if (hr < 7 || mm.energy < 15) mm.energy = Math.min(100, mm.energy + 0.6); else mm.energy = Math.max(0, mm.energy - 0.25); }
  if (mm.mood > 50) mm.mood = Math.max(50, mm.mood - 0.3);                // 心情：高于 50 慢慢落回 50（低于 50 不再往下掉）
  mm.intimacy = Math.max(0, mm.intimacy - 0.06);                           // 亲密度 -0.06/分（100 → 0 约 28 小时）
  mm.trust = Math.max(0, mm.trust - 0.04);                                 // 信任 -0.04/分（100 → 0 约 42 小时）
  // 专注：2 分钟内还在互动就涨，闲着就掉
  const quiet = Date.now() - interactionAt > 120000;
  mm.focus = Math.max(0, Math.min(100, mm.focus + (quiet ? -0.8 : 0.6)));
  try { saveCfg(); } catch (e) {}
}
setInterval(function () { try { moodTick(); } catch (e) {} }, 60000);

function initConfig() {
  CFG_PATH = path.join(app.getPath("userData"), "desk-pet.json");
  try {
    Object.assign(cfg, JSON.parse(fs.readFileSync(CFG_PATH, "utf8").replace(/^\uFEFF/, "")));
    cfg.face = normalizeFace(cfg.face);
    cfg.physics = normalizePhysicsCfg(cfg.physics);   // 老 cfg 没有这一段 / 字段被手改坏都能回到合法值
    cfg.mood = normalizeMood(cfg.mood);
    uiState = normalizeFace(cfg.face);
    console.log("[pet-main] 已读取桌宠配置");
  } catch {
    console.log("[pet-main] 没有历史配置，用默认位置", CFG_PATH);
  }
}

let cfgSaveTimer = null;
const saveCfg = () => {
  // 最后一道保险：位置越界就不写（宁可保持上次的好值）
  try {
    if (typeof cfg.x === "number" && typeof cfg.y === "number" && win && !win.isDestroyed()) {
      const wa = screen.getDisplayNearestPoint({ x: cfg.x, y: cfg.y }).workArea;
      const TOL = 40;
      const scChk = Number(cfg.scale) || 1;
      const W = (Number(cfg.width) || 420) * scChk;
      const H = (Number(cfg.height) || 620) * scChk;
      // 四个边都要检查：只查左上角的话，右下角出界的位置照样能写进来，
      // 下次启动被夹取后窗口就跑到屏幕中间偏下的地方去了。
      if (cfg.x < wa.x - TOL || cfg.y < wa.y - TOL
        || cfg.x + W > wa.x + wa.width + TOL
        || cfg.y + H > wa.y + wa.height + TOL) {
        // 修：以前这里 return → 只要窗口坐标越界，saveCfg 整单被放弃（连 API Key 一起丢）。
        // 现在只把越界的坐标拉回工作区，其余字段照写。
        const nx = Math.min(Math.max(cfg.x, wa.x), Math.max(wa.x, wa.x + wa.width - W));
        const ny = Math.min(Math.max(cfg.y, wa.y), Math.max(wa.y, wa.y + wa.height - H));
        console.log("[pet-main] [saveCfg] 坐标越界 → 拉回工作区", cfg.x + "," + cfg.y, "→", nx + "," + ny, W + "x" + H, "workArea", JSON.stringify(wa));
        cfg.x = nx; cfg.y = ny;
      }
    }
  } catch {}
  // 调试开关：PET_DEBUG_POS=1 时打印每次写配置的坐标和调用链
  if (process.env.PET_DEBUG_POS === "1") {
    const st = new Error().stack.split("\n").slice(1, 4).map(s => s.trim().split(" ")[1] || "?").join(" <- ");
    console.log("[pet-main] [saveCfg] x=" + cfg.x + " y=" + cfg.y + " 调用链: " + st);
  }
  if (!CFG_PATH) return;
  // 防抖：物理/语音/面捕的参数拖动会连续触发 saveCfg，
  // 每次都同步写整个 JSON 是没必要的 IO。攒 120ms 写一次。
  if (cfgSaveTimer) clearTimeout(cfgSaveTimer);
  cfgSaveTimer = setTimeout(() => {
    cfgSaveTimer = null;
    try {
      fs.mkdirSync(path.dirname(CFG_PATH), { recursive: true });
      fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2));
    } catch (e) { console.error("[pet-main] save cfg fail", e); }
  }, 120);
};

// 退出前把没落盘的配置强制写出去
const flushCfg = () => {
  if (!cfgSaveTimer) return;
  clearTimeout(cfgSaveTimer);
  cfgSaveTimer = null;
  try {
    if (CFG_PATH) fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2));
  } catch (e) { console.error("[pet-main] flush cfg fail", e); }
};

const debugOn = () => !!process.env.PET_DEBUG || !!cfg.debug;

// ---------- 窗口位置 / 尺寸 ----------

// 把窗口夹进「重合面积最大的那块屏幕」的工作区；屏幕拔掉/改缩放后靠它纠偏
function clampToWorkArea(x, y, w, h) {
  let best = null;
  let bestArea = -1;
  for (const d of screen.getAllDisplays()) {
    const wa = d.workArea;
    const ix = Math.max(0, Math.min(x + w, wa.x + wa.width) - Math.max(x, wa.x));
    const iy = Math.max(0, Math.min(y + h, wa.y + wa.height) - Math.max(y, wa.y));
    const area = ix * iy;
    if (area > bestArea) { bestArea = area; best = d; }
  }
  const wa = (best || screen.getPrimaryDisplay()).workArea;
  const nx = Math.round(Math.max(wa.x, Math.min(x, wa.x + wa.width - w)));
  const ny = Math.round(Math.max(wa.y, Math.min(y, wa.y + wa.height - h)));
  return { x: nx, y: ny, changed: nx !== x || ny !== y };
}

// DSH 工作模式状态（模块级：correctPosition / before-quit / setWorkMode 都要用）
// 声明必须在 correctPosition 之前 —— 否则那里面访问会触发 TDZ 报错。
let workMode = false;
let workSavedBounds = null;
// 窗口平滑移动的动画句柄（模块级：correctPosition 要检查它，避免动画期间被纠偏打断）
let moveAnim = null;

function correctPosition(why) {
  if (!win || win.isDestroyed()) return;
  if (moveAnim) { console.log("[pet-main] display change:", why, "→ 正在平滑移动，跳过纠偏"); return; }
  const b = win.getBounds();
  const c = clampToWorkArea(b.x, b.y, b.width, b.height);
  console.log("[pet-main] display change:", why, "bounds", JSON.stringify(b), "->", c.x + "," + c.y);
  if (!c.changed) return;
  win.setBounds({ x: c.x, y: c.y, width: b.width, height: b.height });
  // 工作模式下的坐标是临时的（右下角），不能写进配置 ——
  // 否则 done 还原窗口后配置里还是右下角，下次启动就跑到角落去了。
  if (!workMode) {
    cfg.x = c.x; cfg.y = c.y;
    saveCfg();
  } else {
    console.log("[pet-main] 工作模式中，跳过配置回写（保持原位置记录）");
  }
}

// ---------- 穿透 ----------

let htmlMenuOpen = false;   // 菜单开着时禁止鼠标穿透（否则 hover=false 会把窗口设成穿透）

function setIgnore(ignore, reason) {
  // 场景窗开着（桌面小窗隐身中）→ 不接受「改成可交互」，否则鼠标扫过透明位置会被摸
  if (sceneHidden && !ignore) return;
  // 测试模式：PET_NOHOVER=1 时窗口永不穿透。
  // Windows 上 setIgnoreMouseEvents(true, { forward: true }) 的鼠标转发
  // 只认真实硬件事件，mouse_event / SendInput 合成的移动进不来，
  // 自动化测试点不到模型。测试时用这个开关把穿透关死。
  if (process.env.PET_NOHOVER === "1") ignore = false;
  if (!win || win.isDestroyed()) return;
  // 菜单开着时不许开启穿透 —— 否则鼠标移到菜单上，hover 报 false，
  // 窗口立刻变穿透，菜单看得见却点不到。
  if (ignore && htmlMenuOpen) {
    if (ignoring !== false) { ignoring = false; win.setIgnoreMouseEvents(false); }
    return;
  }
  // 验收模式：窗口永远保持点击穿透，自动化跑数时鼠标划过 / 误点不会打断录制
  if (process.env.PET_BENCH === "1" && !ignore) {
    if (ignoring !== true) console.log("[pet-main] bench 模式：保持穿透，忽略 setIgnoreMouseEvents(false) ·", reason);
    return;
  }
  if (ignoring === ignore) return;
  ignoring = ignore;
  if (ignore) win.setIgnoreMouseEvents(true, { forward: true });
  else win.setIgnoreMouseEvents(false);
  console.log("[pet-main] setIgnoreMouseEvents", ignore, "·", reason);
}

// ---------- 帧率档位（唯一出口） ----------

function touchInteraction() {
  if (sceneHidden) return;   // 桌面小窗隐身时，鼠标摸不到它（场景窗里的摸头走 chatscene:touch）
  interactionAt = Date.now();
  try { moodBump("touch"); } catch (e) {}
}

// 目前拿不到「前台窗口是否全屏」：Electron 没有这个 API，需要 Win32 GetForegroundWindow
// 或第三方原生模块。这里先留桩并明确返回 false，接上后只改这一个函数即可。
function detectFullscreen() {
  return false;
}

function computeFps() {
  return pickFps({
    hidden: !win || win.isDestroyed() || !win.isVisible(),
    dragging: !!drag,
    busy: activities.size > 0,
    hover: hoverHit,
    fullscreen: fullscreenApp,
    onBattery,
    sinceInteraction: Date.now() - interactionAt,
  });
}

// force=true 时即使档位没变也重发（reload 后渲染进程是空白状态，必须重发一次）
function applyFps(reason, force = false) {
  const fps = computeFps();
  if (!force && fps === lastFps) return;
  lastFps = fps;
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send("pet:fps", fps);
  }
  console.log("[pet-main] fps ->", describeFps(fps), "·", reason);
}

// ---------- 窗口 ----------

function createWin() {
  if (win && !win.isDestroyed()) return win;

  const disp = screen.getPrimaryDisplay();
  const wa = disp.workArea;

  // 窗口尺寸 = 基础尺寸 × 缩放倍数。
  // 之前这里只读 cfg.width/height，忽略了 cfg.scale —— 于是「记住的大小」
  // 只在 size.mjs 的 apply() 里生效，而那个是 300ms 后异步跑的，
  // 窗口还没 ready 时会被忽略，表现就是「改了 cfg.scale 重启没反应」。
  const sc0 = Number(cfg.scale) || 1;
  const w = Math.round((Number(cfg.width) || DEFAULT_W) * sc0);
  const h = Math.round((Number(cfg.height) || DEFAULT_H) * sc0);
  // 默认落在屏幕右下角；有存档就回到存档位置（先夹一次，防跨屏/改缩放后跑到屏幕外）
  const wantedX = cfg.x != null ? cfg.x : wa.x + wa.width - w - 40;
  const wantedY = cfg.y != null ? cfg.y : wa.y + wa.height - h - 20;
  const pos = clampToWorkArea(wantedX, wantedY, w, h);

  win = new BrowserWindow({
    width: w,
    height: h,
    x: pos.x,
    y: pos.y,
    // ---- Windows 透明窗口必备项 ----
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    roundedCorners: false,   // Win11 的系统圆角会把透明窗口裁出黑角
    resizable: false,
    skipTaskbar: true,       // 任务栏不留图标，常驻靠托盘
    alwaysOnTop: true,
    focusable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // backgroundThrottling 回到默认 true：窗口隐藏/最小化后不再满帧渲染烧电
      webgl: true,
      // 桌宠是常驻窗口，用户可能几天都不"点击"一次，
      // Chromium 默认的自动播放策略会把 AudioContext 挂起 → 完全没声音。
      autoplayPolicy: "no-user-gesture-required",
    },
  });
  // 隐藏（开场景窗时）也要继续跑渲染层：物理/口型/呼吸由主窗渲染层算 → 509 参数继续发
  try { win.webContents.setBackgroundThrottling(false); } catch (e) {}


  // ---- 尺寸：配置存「逻辑 DIP 请求值」，实际 bounds 有系统边框带来的固定增量 ----
  // 实测：请求 420x620 -> 实际 422x622，固定 +2/+2（Windows 无边框窗口的不可见边框）。
  // 如果按「以实际为准」回写配置，下次就会请求 422 -> 实际 424，每次启动 +2 无限漂移
  // （实测过 420 -> 422 -> 424 -> 426）。所以：配置只存逻辑尺寸，位置夹取用实际尺寸。
  const rb = win.getBounds();
  const dw = rb.width - w, dh = rb.height - h;
  if (dw || dh) {
    console.log("[pet-main] 实际尺寸", rb.width + "x" + rb.height, "= 请求", w + "x" + h,
                "加", dw + "/" + dh, "（系统边框，不回写配置以免逐次漂移）");
  }
  const fixed = clampToWorkArea(rb.x, rb.y, rb.width, rb.height);
  if (fixed.changed) {
    win.setBounds({ x: fixed.x, y: fixed.y, width: rb.width, height: rb.height });
  }
  // 位置一律以窗口实际值为准（位置没有边框增量问题，回写不会漂移）
  const fb = win.getBounds();
  if (cfg.x !== fb.x || cfg.y !== fb.y) {
    console.log("[pet-main] 位置回写", (cfg.x + "," + cfg.y), "->", (fb.x + "," + fb.y));
    cfg.x = fb.x; cfg.y = fb.y;
  }
  saveCfg();
  console.log("[pet-main] 建窗 请求", wantedX + "," + wantedY, "夹取后", pos.x + "," + pos.y,
              "| 实际 bounds", JSON.stringify(win.getBounds()), "| workArea", JSON.stringify(wa));

  // 置顶层级压过任务栏（screen-saver 是 Windows 上最高的常规层级）
  try { win.setAlwaysOnTop(true, "screen-saver"); } catch {}
  try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}

  // 对比模式：PET_NOHPM=1 时关掉高精度遮罩（渲染层读 localStorage.noHpm）
  try {
    if (process.env.PET_NOHPM === "1") {
      win.webContents.executeJavaScript('try{localStorage.setItem("noHpm","1")}catch(e){}').catch(() => {});
      console.log("[pet-main] 对比模式 高精度遮罩关闭");
    } else {
      win.webContents.executeJavaScript('try{localStorage.removeItem("noHpm")}catch(e){}').catch(() => {});
    }
    // 演示用：PET_TEASE_ALWAYS=1 让嘲讽动作 100% 触发，便于截图
    if (process.env.PET_TEASE_ALWAYS === "1") {
      win.webContents.executeJavaScript('try{localStorage.setItem("teaseAlways","1")}catch(e){}').catch(() => {});
      console.log("[pet-main] 演示模式：嘲讽 100% 触发");
    } else {
      win.webContents.executeJavaScript('try{localStorage.removeItem("teaseAlways")}catch(e){}').catch(() => {});
    }
  } catch {}

  win.once("ready-to-show", () => {
    // showInactive：桌宠常驻，启动不抢前台焦点（不打断用户正在用的程序）
    win.showInactive();
    // 桌宠显示后立刻把加载页重新提到最前（否则会被压在下面）
    raiseBootWindow({ log: (...a) => console.log("[pet-main]", ...a) });
    touchInteraction();

    // 默认全窗穿透，等渲染进程报「压在角色身上」再切回可交互
    ignoring = null;
    setIgnore(true, "startup");
    lastPoll = { x: NaN, y: NaN };
    console.log("[pet-main] window ready", JSON.stringify(win.getBounds()), "scale", disp.scaleFactor);
    win.webContents.send("pet:size", { width: win.getBounds().width, height: win.getBounds().height });
  });

  if (DEV) {
    win.loadURL("http://127.0.0.1:5175/");
  } else {
    win.loadURL("app://local/index.html");
  }

  win.on("show", () => { lastPoll = { x: NaN, y: NaN }; touchInteraction(); applyFps("show"); });
  win.on("focus", () => { lastPoll = { x: NaN, y: NaN }; touchInteraction(); applyFps("focus"); });
  win.on("hide", () => applyFps("hide"));
  win.on("closed", () => { win = null; ignoring = null; drag = null; });

  // 页面加载完：把帧率档、调试开关、Esc 策略重发一次（ready-to-show 早于渲染进程挂监听）
  win.webContents.on("did-finish-load", () => {
    // 不要在这里清零崩溃计数（否则崩溃-重载循环永远到不了上限）；
    // 只有稳定跑满 60s 才算「真的好了」。
    if (crashTimer) { clearTimeout(crashTimer); crashTimer = null; }
    crashTimer = setTimeout(() => { crashCount = 0; crashTimer = null; }, 60000);
    lastFps = null;
    lastPoll = { x: NaN, y: NaN };
    ignoring = null;
    setIgnore(true, "did-finish-load");
    win.webContents.send("pet:flags", { debug: debugOn(), escToQuit: cfg.escToQuit !== false });
    applyFps("did-finish-load", true);
  });

  win.webContents.on("before-input-event", (_e, input) => {
    if (input.type !== "keyDown") return;
    if (input.key === "F12") win.webContents.toggleDevTools();
    if (input.key === "F5") win.reload();
  });

  // 调试用：抓窗口自身内容，区分「没画」和「画了但合成丢失」
  if (process.env.PET_SHOT) {
    win.webContents.once("did-finish-load", () => {
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          const p = path.join(ROOT, "shot-capture.png");
          fs.writeFileSync(p, img.toPNG());
          console.log("[pet-main] capturePage saved", p, JSON.stringify(img.getSize()));
        } catch (e) { console.error("[pet-main] capture fail", e); }
      }, 6000);
    });
  }

  // 全局光标 → 渲染进程：既做头部跟随，也做穿透命中判定
  // （窗口自身在穿透状态时收不到可靠的 DOM mousemove，只能主进程问系统）
  // 只在光标位置变化时才发：静止不动 = 没有 IPC、没有 readPixels。
  const poll = () => {
    try {
      if (sceneHidden) return;   // 场景窗开着：桌面小窗隐身 → 鼠标追踪/hover/摸她 全停
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
      if (!win.isVisible()) return;
      const pt = screen.getCursorScreenPoint();
      if (pt.x === lastPoll.x && pt.y === lastPoll.y) return;
      lastPoll = { x: pt.x, y: pt.y };
      const b = win.getBounds();
      const cx = pt.x - b.x;
      const cy = pt.y - b.y;
      const inside = cx >= 0 && cy >= 0 && cx < b.width && cy < b.height;
      // 只有指针落在窗口内才算「在操作桌宠」；在别的程序里动鼠标不该把档位顶在 ACTIVE
      if (inside) touchInteraction();
      const nx = (cx - b.width / 2) / (b.width / 2);
      // 视角跟随的中心在「眼睛」高度（窗口约 22% 处），不是窗口正中（那是腹部）—— 以前她总是看着鼠标上方
      const EYE_Y = 0.22;
      const ny = (cy - b.height * EYE_Y) / (b.height / 2);
      win.webContents.send("pet:pointer", {
        inside,
        cx,
        cy,
        nx: Math.max(-1.5, Math.min(1.5, nx)),
        ny: Math.max(-1.5, Math.min(1.5, ny)),
      });
      applyFps("pointer-move");
    } catch {}
  };
  const mouseTimer = setInterval(poll, POLL_MS);
  win.on("closed", () => clearInterval(mouseTimer));

  // 每 1s 复核一次档位：负责「5 秒无操作 -> IDLE」这种随时间发生的迁移
  const fpsTimer = setInterval(() => applyFps("tick"), 1000);
  win.on("closed", () => clearInterval(fpsTimer));

  // 渲染进程崩溃：最多重载 MAX_RELOAD 次，超限写崩溃日志并安静退出，避免无限重启
  win.webContents.on("render-process-gone", (_e, d) => {
    crashCount++;
    console.error("[pet-main] renderer gone:", d.reason, "第", crashCount, "次");
    if (crashTimer) { clearTimeout(crashTimer); crashTimer = null; }
    if (crashCount > MAX_RELOAD) {
      const line = "[" + new Date().toISOString() + "] render-process-gone " + d.reason + " x" + crashCount + "\n";
      try {
        const logPath = path.join(app.getPath("userData"), "crash.log");
        fs.appendFileSync(logPath, line);
        console.error("[pet-main] 渲染进程连续崩溃超过", MAX_RELOAD, "次，写崩溃日志后退出:", logPath);
      } catch (e) { console.error("[pet-main] 写崩溃日志失败", e); }
      quitApp();
      return;
    }
    if (win && !win.isDestroyed()) win.reload();
  });

  win.webContents.on("console-message", (...args) => {
    // Electron 45 起传事件对象，老签名是 (event, level, message, ...)
    const first = args[0];
    const msg = first && typeof first === "object" && "message" in first ? first.message : args[2];
    console.log("[renderer]", msg);
  });

  installSmokeHook();

  return win;
}

// ---------- 自动化冒烟钩子（只在设了 PET_EXEC_FILE / PET_SMOKE_CMDS 时生效） ----------
// 用途：无人值守跑验收 —— 主进程按顺序下发命令（等价于右键菜单点击），
// 再在渲染进程里执行一段脚本（读 window.__pet / window.__petModels），最后自动退出。
// 正常运行（没有这两个环境变量）这段一次都不会进。
async function runSmokeCommands(raw) {
  if (!raw) return;
  let cmds = [];
  try { cmds = JSON.parse(raw); } catch (e) { console.error("[pet-smoke] PET_SMOKE_CMDS 解析失败", String(e)); return; }
  const gap = Number(process.env.PET_SMOKE_GAP || 2500);
  for (const c of cmds) {
    console.log("[pet-smoke] 主进程下发（等价于菜单点击）", JSON.stringify(c));
    sendCommand(c);
    await new Promise((r) => setTimeout(r, gap));
  }
}

// 等渲染进程把 window.__pet 挂起来（模型真正加载完）——高清贴图在慢盘上要 20~30s
async function waitRendererReady(timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false;
    try {
      const ok = await win.webContents.executeJavaScript("!!(window.__pet && window.__pet.face)", true);
      if (ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

// 内存证据：app.getAppMetrics() 给出所有子进程的 working set（KB）
function logMetrics(tag) {
  try {
    const rows = app.getAppMetrics().map((p) => ({
      pid: p.pid, type: p.type, mb: +(p.memory.workingSetSize / 1024).toFixed(1),
      cpu: p.cpu ? +p.cpu.percentCPUUsage.toFixed(2) : null,
    }));
    const total = rows.reduce((s, r) => s + r.mb, 0);
    const cpu = rows.reduce((s, r) => s + (r.cpu || 0), 0);
    console.log("[pet-smoke] metrics " + tag + " · RSS 合计 " + total.toFixed(1) + "MB · CPU 合计 "
      + cpu.toFixed(1) + "% · " + JSON.stringify(rows));
    return total;
  } catch (e) { console.error("[pet-smoke] metrics 失败", String(e)); return null; }
}

function installSmokeHook() {
  const execFile = process.env.PET_EXEC_FILE;
  const cmdsRaw = process.env.PET_SMOKE_CMDS;
  if (!execFile && !cmdsRaw) return;
  if (!win || win.isDestroyed()) return;
  win.webContents.once("did-finish-load", async () => {
    const t0 = Date.now();
    // 允许用 PET_EXEC_DELAY 额外拖一会儿（默认 0：等 __pet 就绪就开工）
    const extra = Number(process.env.PET_EXEC_DELAY || 0);
    if (extra > 0) await new Promise((r) => setTimeout(r, extra));
    const ready = await waitRendererReady(Number(process.env.PET_READY_TIMEOUT || 120000));
    console.log("[pet-smoke] 渲染进程就绪", ready, "| 从 did-finish-load 起", ((Date.now() - t0) / 1000).toFixed(1) + "s");
    logMetrics("模型加载后");
    if (process.env.PET_DUMP_MENU === "1") {
      try {
        const tpl = menuTemplate();
        const lines = tpl.map((it) => {
          if (it.type === "separator") return "---";
          const sub = it.submenu ? it.submenu.filter((x) => x.type !== "separator").map((x) => x.label).join(" / ") : "";
          return it.label + (sub ? " ▸ " + sub : "");
        });
        console.log("[pet-smoke] 右键菜单结构\n" + lines.join("\n"));
      } catch (e) { console.error("[pet-smoke] dump menu 失败", String(e)); }
    }
    try { await runSmokeCommands(cmdsRaw); } catch (e) { console.error("[pet-smoke] 命令失败", String(e)); }
    if (execFile) {
      try {
        const code = fs.readFileSync(execFile, "utf8");
        const out = await win.webContents.executeJavaScript(code, true);
        console.log("[pet-smoke] 脚本结果", JSON.stringify(out));
      } catch (e) { console.error("[pet-smoke] 脚本失败", String(e)); }
    }
    logMetrics("命令执行后");
    setTimeout(() => { console.log("[pet-smoke] 退出"); quitApp(); }, Number(process.env.PET_EXIT_MS || 2000));
  });
}

// ---------- 托盘 / 菜单 / 退出 ----------

function iconPath() {
  // Windows 优先 ICO（多尺寸，托盘按 DPI 自动挑），PNG 兜底
  const dirs = [DEV ? path.join(ROOT, "public") : path.join(ROOT, "dist"), path.join(ROOT, "public"), ROOT];
  for (const name of ["tray.ico", "tray.png"]) {
    for (const d of dirs) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

function visible() {
  return !!win && !win.isDestroyed() && win.isVisible();
}

function toggleVisible() {
  if (!win || win.isDestroyed()) { createWin(); return; }
  if (win.isVisible()) {
    win.hide();
    console.log("[pet-main] 托盘：隐藏桌宠");
  } else {
    win.showInactive();
    // 重新显示后回到「全窗穿透」，等悬停判定再切回
    ignoring = null;
    setIgnore(true, "tray-show");
    console.log("[pet-main] 托盘：显示桌宠");
  }
  refreshTrayMenu();
}

// ---------- 设置面板（原生对话框，不依赖渲染进程 UI） ----------
// 主进程发命令给渲染进程执行；菜单 / 设置面板都走这一条
function sendCommand(cmd) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
    console.log("[pet-main] 命令无人接收（窗口不在）", JSON.stringify(cmd));
    return false;
  }
  win.webContents.send("pet:command", cmd);
  console.log("[pet-main] → 渲染进程命令", JSON.stringify(cmd));
  return true;
}

function showBox(opts) {
  const o = { noLink: true, ...opts };
  try {
    return win && !win.isDestroyed() ? dialog.showMessageBox(win, o) : dialog.showMessageBox(o);
  } catch (e) {
    return Promise.resolve({ response: (o.buttons || []).length - 1 });
  }
}

function activeModelId() {
  const a = modelsLib.resolveActive(cfg, saveCfg, (...x) => console.log("[pet-main]", ...x));
  return a ? a.id : null;
}

// 切换生效模型：写 cfg.model → 弹「重启生效」
async function applyModel(id) {
  const r = modelsLib.switchTo(id, cfg, saveCfg, (...a) => console.log("[pet-main]", ...a));
  if (!r.ok) {
    console.log("[pet-main] 切换模型失败", r.error);
    await showBox({ type: "error", title: "贴图规格", message: "切换失败", detail: String(r.error), buttons: ["知道了"] });
    return r;
  }
  console.log("[pet-main] 贴图规格已写入 cfg.model", JSON.stringify(cfg.model), "→", r.model.url);
  const ask = await showBox({
    type: "info",
    title: "贴图规格",
    message: "已切换到「" + r.model.label + "」",
    detail: "配置已保存：\n" + JSON.stringify(cfg.model, null, 2) + "\n\n重启后生效。",
    buttons: ["立即重启", "稍后"],
    defaultId: 1,
    cancelId: 1,
  });
  if (ask.response === 0) {
    console.log("[pet-main] 用户选择立即重启");
    app.relaunch();
    quitApp();
  }
  return r;
}

async function importModel() {
  const opts = { title: "选择模型文件夹（里面要有 .model3.json 和 .moc3）", properties: ["openDirectory"] };
  let picked;
  try {
    picked = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  } catch (e) {
    console.log("[pet-main] 目录选择失败", String(e));
    return { ok: false, error: String(e) };
  }
  if (picked.canceled || !picked.filePaths.length) {
    console.log("[pet-main] 导入取消");
    return { ok: false, canceled: true };
  }
  const r = modelsLib.importFrom(picked.filePaths[0], { log: (...a) => console.log("[pet-main]", ...a) });
  console.log("[pet-main] 导入结果", JSON.stringify(r));
  await showBox({
    type: r.ok ? "info" : "error",
    title: "导入模型",
    message: r.ok ? "已导入「" + r.model.label + "」" : "导入失败",
    detail: r.ok
      ? "moc3 版本 " + r.model.moc3Version + " · 贴图 " + r.model.textures.map((t) => t.w + "x" + t.h).join(",") + "\n模型库：" + modelsLib.modelsRoot() + "\n\n在「设置 → 贴图规格」里选中它，重启后生效。"
      : String(r.error),
    buttons: ["知道了"],
  });
  return r;
}

function reloadModel() {
  if (!win || win.isDestroyed()) return;
  console.log("[pet-main] 工具：重新加载模型（reload 渲染进程）");
  win.webContents.reload();
}

// ---------- 控制台窗口（仿 Molili 的总览面板）----------
// 独立 BrowserWindow，加载 app://local/console.html（dist 里）
// Windows 工作区已经按显示缩放折算为逻辑像素，且扣除了任务栏。
function panelBounds(width, height, minWidth, minHeight) {
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  width = Math.min(width, area.width);
  height = Math.min(height, area.height);
  return { width, height, minWidth: Math.min(width,minWidth), minHeight: Math.min(height,minHeight),
    x: area.x + Math.floor((area.width-width)/2), y: area.y + Math.floor((area.height-height)/2) };
}
let consoleWin = null;
function openConsole() {
  try {
    if (consoleWin && !consoleWin.isDestroyed()) { consoleWin.show(); consoleWin.focus(); return; }
    consoleWin = new BrowserWindow({
      ...panelBounds(1080, 720, 940, 620),
      title: "Project Fatfish / 肥鱼计划 · 控制台",
      backgroundColor: "#191b26",
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    consoleWin.loadURL("app://local/console.html");
    consoleWin.once("ready-to-show", () => { try { consoleWin.show(); } catch {} });
    consoleWin.on("closed", () => {
      consoleWin = null;
      // 控制台关了 → 把主窗的 hover/穿透状态重置一遍，免得卡在「点不到」
      try { ctx.setIgnore(false, "console-closed"); ctx.invalidatePointer(); ctx.touchInteraction(); } catch (e) {}
    });
    try { ctx.invalidatePointer(); ctx.touchInteraction(); } catch (e) {}
    console.log("[pet-main] 打开控制台窗口");
  } catch (e) { console.log("[pet-main] 打开控制台失败", String(e)); }
}

// ---- QQ 接入面板（独立窗口 · app://local/qq.html）----
let qqWin = null;
function openQQPanel() {
  try {
    if (qqWin && !qqWin.isDestroyed()) { qqWin.show(); qqWin.focus(); return; }
    qqWin = new BrowserWindow({
      ...panelBounds(940, 800, 780, 560),
      title: "Project Fatfish / 肥鱼计划 · QQ 接入",
      backgroundColor: "#0a0a12",
      autoHideMenuBar: true,
      show: false,
      webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false },
    });
    qqWin.loadURL("app://local/qq.html");
    qqWin.once("ready-to-show", () => { try { qqWin.show(); } catch {} });
    qqWin.on("closed", () => { qqWin = null; });
    console.log("[pet-main] 打开 QQ 接入面板");
  } catch (e) { console.log("[pet-main] 打开 QQ 接入面板失败", String(e)); }
}

// ---- 聊天场景窗（大窗）：全屏 Live2D + 底部聊天栏（app://local/chat.html）----
let chatSceneWin = null;
let sceneHidden = false;   // 场景窗开着：桌面小窗「隐身」→ 它的鼠标/抚摸/悬停互动全部停掉（只留 509 参数还在算）
function hidePetForScene() {
  try {
    sceneHidden = true;
    if (!win || win.isDestroyed()) return;
    win.setIgnoreMouseEvents(true);   // 不转发：鼠标连「转发给主窗渲染层」都不做 → 桌面小窗的 hover/抚摸互动全断
    win.setOpacity(0);                 // 用透明度隐藏：窗口仍算 visible → rAF 不停 → 物理/口型/呼吸照算 → 509 参数继续发
    invalidatePointerSafe();
  } catch (e) {}
}
function invalidatePointerSafe() { try { lastPoll = { x: NaN, y: NaN }; } catch (e) {} }
function showPetAfterScene() {
  try {
    sceneHidden = false;
    if (!win || win.isDestroyed()) return;
    win.setOpacity(1);
    win.setIgnoreMouseEvents(false);
    win.show();
    try { lastPoll = { x: NaN, y: NaN }; } catch (e) {}
  } catch (e) {}
}

function openChatScene() {
  try {
    if (chatSceneWin && !chatSceneWin.isDestroyed()) { chatSceneWin.show(); chatSceneWin.focus(); hidePetForScene(); return; }
    chatSceneWin = new BrowserWindow({
      ...panelBounds(980, 780, 640, 480),
      title: "Project Fatfish / 肥鱼计划 · 聊天",
      backgroundColor: "#0b1222",
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    chatSceneWin.loadURL("app://local/chat.html");
    chatSceneWin.once("ready-to-show", () => { try { chatSceneWin.show(); } catch {} hidePetForScene(); });   // 隐藏桌面小模型：只留窗口里的大模型
    chatSceneWin.on("closed", () => { chatSceneWin = null; showPetAfterScene(); });
    // 全屏时把桌宠主窗藏起来（它是 alwaysOnTop，不然会叠在全屏画面右上角）
    // 全屏时主窗本来就藏着；退出全屏也不显示（场景窗还开着 → 一直只显示窗口里的模型）
    chatSceneWin.on("enter-full-screen", () => { hidePetForScene(); });
    console.log("[pet-main] 打开聊天场景窗");
  } catch (e) { console.log("[pet-main] 打开聊天场景窗失败", String(e)); }
}

// 控制台数据：相处天数 / 对话数 / 日记列表 / 技能 / 版本
ipcMain.on("console:qq-open", () => openQQPanel());
ipcMain.on("console:chat-scene-open", () => { try { openChatScene(); } catch (e) {} });

// ---- 聊天场景窗：背景 + 图库 + 可调参数（亮度/模糊/饱和度/压暗/适应/位置/轮播）----
const CHAT_BG_MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp" };
function chatBgDataUrl(p) {
  try {
    if (!p || !fs.existsSync(p)) return "";
    const ext = path.extname(p).slice(1).toLowerCase();
    const mime = CHAT_BG_MIME[ext] || "image/png";
    const buf = fs.readFileSync(p);
    if (buf.length > 40 * 1024 * 1024) return "";
    return "data:" + mime + ";base64," + buf.toString("base64");
  } catch (e) { return ""; }
}
function chatSceneDir() { const d = path.join(app.getPath("userData"), "chat-scene"); try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} return d; }
function chatSceneLibDir() { const d = path.join(chatSceneDir(), "lib"); try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} return d; }
function chatSceneDefaults() { return { bg: "", lib: [], rotateSec: 0, fit: "cover", brightness: 100, blur: 0, sat: 100, dim: 0, x: 50, y: 50, mx: 50, my: 100, ms: 100 }; }
function chatSceneNum(v, lo, hi, dft) { const n = Number(v); if (!Number.isFinite(n)) return dft; return Math.max(lo, Math.min(hi, n)); }
function chatSceneGet() {
  let s = (cfg.chatScene && typeof cfg.chatScene === "object") ? cfg.chatScene : null;
  if (!s) { s = chatSceneDefaults(); s.bg = cfg.chatSceneBg || ""; }
  const d = chatSceneDefaults();
  const out = {
    bg: typeof s.bg === "string" ? s.bg : "",
    lib: Array.isArray(s.lib) ? s.lib.filter((p) => typeof p === "string" && p && fs.existsSync(p)) : [],
    rotateSec: chatSceneNum(s.rotateSec, 0, 3600, 0),
    fit: (s.fit === "contain" || s.fit === "stretch") ? s.fit : "cover",
    brightness: chatSceneNum(s.brightness, 0, 150, 100),
    blur: chatSceneNum(s.blur, 0, 20, 0),
    sat: chatSceneNum(s.sat, 0, 200, 100),
    dim: chatSceneNum(s.dim, 0, 80, 0),
    x: chatSceneNum(s.x, 0, 100, 50),
    y: chatSceneNum(s.y, 0, 100, 50),
    mx: chatSceneNum(s.mx, 0, 100, 50),
    my: chatSceneNum(s.my, 0, 200, 100),
    ms: chatSceneNum(s.ms, 40, 250, 100),
  };
  if (out.bg && !fs.existsSync(out.bg)) out.bg = "";
  cfg.chatScene = out;
  return out;
}
function chatAvatarPath(role) {
  try {
    const d = chatSceneDir();
    const re = new RegExp("^avatar-" + (role === "user" ? "user" : "ai") + "\\.(png|jpg|jpeg|webp|gif)$", "i");
    for (const f of fs.readdirSync(d)) if (re.test(f)) return path.join(d, f);
  } catch (e) {}
  return "";
}
function chatScenePayload() {
  const s = chatSceneGet();
  const lib = s.lib.map((p) => {
    let thumb = "";
    try { const img = nativeImage.createFromPath(p); if (!img.isEmpty()) thumb = img.resize({ width: 96 }).toDataURL(); } catch (e) {}
    return { path: p, name: path.basename(p), thumb };
  });
  return { ok: true, state: s, dataUrl: s.bg ? chatBgDataUrl(s.bg) : "", lib,
    avatars: { ai: chatBgDataUrl(chatAvatarPath("ai")), user: chatBgDataUrl(chatAvatarPath("user")) } };
}
function chatSceneAddToLib(srcPath) {
  const p = String(srcPath || "");
  if (!p || !fs.existsSync(p)) return "";
  const ext = path.extname(p).slice(1).toLowerCase();
  if (!CHAT_BG_MIME[ext]) return "";
  const s = chatSceneGet();
  if (s.lib.indexOf(p) >= 0) return p;
  const dest = path.join(chatSceneLibDir(), Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e6).toString(36) + "." + ext);
  try { fs.copyFileSync(p, dest); } catch (e) { return ""; }
  s.lib.push(dest);
  cfg.chatScene = s;
  return dest;
}
function chatSceneSave() { try { saveCfg(); } catch (e) {} return chatScenePayload(); }
ipcMain.handle("chatscene:state-get", () => chatScenePayload());
ipcMain.handle("chatscene:state-set", (_e, patch) => {
  try {
    const s = chatSceneGet();
    const p = patch && typeof patch === "object" ? patch : {};
    if (p.rotateSec !== undefined) s.rotateSec = chatSceneNum(p.rotateSec, 0, 3600, s.rotateSec);
    if (p.fit !== undefined) s.fit = (p.fit === "contain" || p.fit === "stretch") ? p.fit : "cover";
    if (p.brightness !== undefined) s.brightness = chatSceneNum(p.brightness, 0, 150, s.brightness);
    if (p.blur !== undefined) s.blur = chatSceneNum(p.blur, 0, 20, s.blur);
    if (p.sat !== undefined) s.sat = chatSceneNum(p.sat, 0, 200, s.sat);
    if (p.dim !== undefined) s.dim = chatSceneNum(p.dim, 0, 80, s.dim);
    if (p.x !== undefined) s.x = chatSceneNum(p.x, 0, 100, s.x);
    if (p.y !== undefined) s.y = chatSceneNum(p.y, 0, 100, s.y);
    if (p.mx !== undefined) s.mx = chatSceneNum(p.mx, 0, 100, s.mx);
    if (p.my !== undefined) s.my = chatSceneNum(p.my, 0, 200, s.my);
    if (p.ms !== undefined) s.ms = chatSceneNum(p.ms, 40, 250, s.ms);
    cfg.chatScene = s;
    return chatSceneSave();
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle("chatscene:bg-pick", async () => {
  try {
    const w = (chatSceneWin && !chatSceneWin.isDestroyed()) ? chatSceneWin : ((win && !win.isDestroyed()) ? win : null);
    const r = await dialog.showOpenDialog(w, { title: "选一张背景图", properties: ["openFile"], filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }, { name: "全部", extensions: ["*"] }] });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    const dest = chatSceneAddToLib(r.filePaths[0]);
    if (!dest) return { ok: false, error: "不支持的图片格式（png/jpg/webp/gif/bmp）" };
    const s = chatSceneGet(); s.bg = dest; cfg.chatScene = s;
    return chatSceneSave();
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle("chatscene:bg-set", (_e, srcPath) => {
  try {
    const dest = chatSceneAddToLib(srcPath);
    if (!dest) return { ok: false, error: "不支持的图片（png/jpg/webp/gif/bmp）" };
    const s = chatSceneGet(); s.bg = dest; cfg.chatScene = s;
    return chatSceneSave();
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle("chatscene:lib-pick", async () => {
  try {
    const w = (chatSceneWin && !chatSceneWin.isDestroyed()) ? chatSceneWin : ((win && !win.isDestroyed()) ? win : null);
    const r = await dialog.showOpenDialog(w, { title: "添加背景图到图库（可多选）", properties: ["openFile", "multiSelections"], filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }] });
    if (r.canceled || !r.filePaths) return { ok: false, canceled: true };
    let added = 0;
    for (const fp of r.filePaths) if (chatSceneAddToLib(fp)) added++;
    const s = chatSceneGet(); if (!s.bg && s.lib.length) s.bg = s.lib[0]; cfg.chatScene = s;
    const pay = chatSceneSave(); pay.added = added; return pay;
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle("chatscene:lib-select", (_e, p) => {
  try {
    const s = chatSceneGet();
    if (s.lib.indexOf(p) < 0) return { ok: false, error: "图库里没有这张" };
    s.bg = p; cfg.chatScene = s; return chatSceneSave();
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle("chatscene:lib-remove", (_e, p) => {
  try {
    const s = chatSceneGet();
    const i = s.lib.indexOf(p);
    const inLib = i >= 0;
    if (i >= 0) s.lib.splice(i, 1);
    if (s.bg === p) s.bg = s.lib[0] || "";
    try { if (inLib) fs.unlinkSync(p); } catch (e) {}
    cfg.chatScene = s; return chatSceneSave();
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle("chatscene:bg-clear", () => {
  try { const s = chatSceneGet(); s.bg = ""; cfg.chatScene = s; return chatSceneSave(); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle("chatscene:chat-export", async (_e, text) => {
  try {
    const w = (chatSceneWin && !chatSceneWin.isDestroyed()) ? chatSceneWin : ((win && !win.isDestroyed()) ? win : null);
    const r = await dialog.showSaveDialog(w, { title: "导出聊天记录", defaultPath: "大肥鱼-聊天记录-" + new Date().toISOString().slice(0, 10) + ".md", filters: [{ name: "Markdown", extensions: ["md"] }, { name: "文本", extensions: ["txt"] }] });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, String(text == null ? "" : text), "utf8");
    return { ok: true, path: r.filePath };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
// ---- 主动开口：设置（开/关 + 冷却分钟）----
ipcMain.handle("chatscene:proactive-get", () => { const p = Object.assign({ on: true, cooldownMin: 90 }, cfg.proactive || {}); return { ok: true, on: !!p.on, cooldownMin: Number(p.cooldownMin) || 90 }; });
ipcMain.handle("chatscene:proactive-set", (_e, patch) => {
  const cur = Object.assign({ on: true, cooldownMin: 90 }, cfg.proactive || {});
  const p = Object.assign({}, cur, patch || {});
  p.on = !!p.on;
  p.cooldownMin = Math.max(1, Math.min(1440, Number(p.cooldownMin) || 90));
  cfg.proactive = p;
  try { saveCfg(); } catch (e) {}
  return { ok: true, on: p.on, cooldownMin: p.cooldownMin };
});
// ---- 场景聊天：用户档案 + 自定义人设（设置抽屉里能改，立即生效）----
function sceneFile(name) { return path.join(app.getPath("userData"), name); }
ipcMain.handle("chatscene:touch", () => { try { interactionAt = Date.now(); moodBump("touch"); return { ok: true }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
ipcMain.handle("chatscene:profile-get", () => { try { return { ok: true, text: fs.existsSync(sceneFile("user-profile.md")) ? fs.readFileSync(sceneFile("user-profile.md"), "utf8") : "" }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
ipcMain.handle("chatscene:profile-set", (_e, text) => { try { fs.writeFileSync(sceneFile("user-profile.md"), String(text == null ? "" : text), "utf8"); return { ok: true }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
// 聊天与控制台共用同一张卡。旧版只存了 ai.persona 时也可继续编辑。
function personaText() {
  const file = sceneFile("chat-persona.txt");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : String(cfg.ai?.persona || "");
}
ipcMain.handle("chatscene:persona-get", () => {
  try { return { ok: true, text: personaText() }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle("chatscene:persona-preview", async (_, card, text) => {
  const { dialogueMood } = await import("./freud.mjs");
  return dialogueMood(normalizeMood(cfg.mood), String(card), String(text), []);
});
ipcMain.handle("chatscene:persona-set", (_, text, previous) => {
  const file = sceneFile("chat-persona.txt");
  const next = String(text ?? "").trim();
  const draft = file + ".tmp", configDraft = CFG_PATH + ".persona.tmp";
  try {
    const old = personaText(), existed = fs.existsSync(file);
    if (previous !== undefined && previous !== old)
      return { ok: false, error: "另一处已改动人格，请复制草稿后重新打开。" };
    const ai = { ...cfg.ai };
    if (next) ai.persona = next;
    else delete ai.persona;
    fs.writeFileSync(configDraft, JSON.stringify({ ...cfg, ai }, null, 2));
    fs.writeFileSync(draft, next);
    fs.renameSync(draft, file);
    try { fs.renameSync(configDraft, CFG_PATH); }
    catch (e) {
      if (existed) fs.writeFileSync(file, old);
      else fs.unlinkSync(file);
      throw e;
    }
    cfg.ai = ai;
    return { ok: true, text: next };
  } catch (e) { return { ok: false, error: e.message }; }
  finally {
    for (const tmp of [draft, configDraft]) {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
});
// ---- 场景聊天：图片消息持久化 —— 读回 dataUrl（只允许 chat-scene 目录下的文件）----
ipcMain.handle("chatscene:img-read", (_e, p) => {
  try {
    const fp = String(p || "");
    const base = path.resolve(chatSceneDir());
    const rp = path.resolve(fp);
    if (!fp || rp.indexOf(base + path.sep) !== 0 || !fs.existsSync(rp)) return { ok: false, error: "not found" };
    return { ok: true, dataUrl: chatBgDataUrl(rp) };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
// ---- 场景聊天：双方头像（自定义）----
ipcMain.handle("chatscene:avatar-pick", async (_e, role) => {
  try {
    const rl = role === "user" ? "user" : "ai";
    const w = (chatSceneWin && !chatSceneWin.isDestroyed()) ? chatSceneWin : ((win && !win.isDestroyed()) ? win : null);
    const r = await dialog.showOpenDialog(w, { title: rl === "user" ? "选「我」的头像" : "选「大肥鱼」的头像", properties: ["openFile"], filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif"] }] });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    const src = r.filePaths[0];
    const ext = path.extname(src).slice(1).toLowerCase();
    if (!CHAT_BG_MIME[ext]) return { ok: false, error: "不支持的图片格式（png/jpg/webp/gif）" };
    const d = chatSceneDir();
    for (const f of fs.readdirSync(d)) if (new RegExp("^avatar-" + rl + "\\.", "i").test(f)) { try { fs.unlinkSync(path.join(d, f)); } catch (e) {} }
    fs.copyFileSync(src, path.join(d, "avatar-" + rl + "." + ext));
    return chatScenePayload();
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle("chatscene:avatar-clear", (_e, role) => {
  try {
    const rl = role === "user" ? "user" : "ai";
    const d = chatSceneDir();
    for (const f of fs.readdirSync(d)) if (new RegExp("^avatar-" + rl + "\\.", "i").test(f)) { try { fs.unlinkSync(path.join(d, f)); } catch (e) {} }
    return chatScenePayload();
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.on("pet:model-params", (_e, arr) => { try { if (chatSceneWin && !chatSceneWin.isDestroyed() && chatSceneWin.webContents && !chatSceneWin.webContents.isDestroyed()) chatSceneWin.webContents.send("scene:model-params", arr); } catch (e) {} });
// ---- 控制台 · 记忆海（只读）：把 memory.sqlite 的聊天/事实/摘要 + memory/*.md 铺成星海数据 ----
ipcMain.handle("console:memorysea", async () => {
  try {
    const ud = app.getPath("userData");
    const groups = [];
    const nodes = [];
    const seen = new Set();
    const pushGroup = (id, label, kind) => { if (seen.has(id)) return; groups.push({ id, label, kind }); seen.add(id); };
    const dayOf = (ts) => { const d = new Date(Number(ts) || Date.now()); const p = (n) => String(n).padStart(2, "0"); return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()); };
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path.join(ud, "memory.sqlite"), { readOnly: true });
      try {
        const rows = db.prepare("select id, role, content, ts from messages order by id desc limit 600").all();
        for (const r of rows.reverse()) {
          const d = dayOf(r.ts);
          const gid = "day:" + d;
          pushGroup(gid, d.slice(5), "day");
          nodes.push({ id: "m" + r.id, g: gid, k: r.role === "user" ? "user" : "ai", title: r.role === "user" ? "他说" : "她说", text: String(r.content || "").slice(0, 3000), ts: Number(r.ts) });
        }
      } catch {}
      try {
        const rows = db.prepare('select "key" as k, value as v, ts from facts order by ts').all();
        if (rows.length) pushGroup("facts", "记得的事", "facts");
        for (const r of rows) nodes.push({ id: "f:" + String(r.k || ""), g: "facts", k: "fact", title: String(r.k || ""), text: String(r.v || ""), ts: Number(r.ts) });
      } catch {}
      try {
        const rows = db.prepare('select kind, "key" as k, content, ts from summaries order by ts desc limit 60').all();
        if (rows.length) pushGroup("sum", "摘要", "summary");
        for (const r of rows) nodes.push({ id: "s:" + String(r.kind) + ":" + String(r.k || ""), g: "sum", k: "summary", title: String(r.kind) + " / " + String(r.k || ""), text: String(r.content || ""), ts: Number(r.ts) });
      } catch {}
      try { db.close(); } catch {}
    } catch {}
    try {
      const md = path.join(ud, "memory");
      const walk = (dir, rel, depth) => {
        if (depth > 4) return;
        let xs = [];
        try { xs = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const x of xs) {
          const abs = path.join(dir, x.name);
          const r2 = rel ? rel + "/" + x.name : x.name;
          if (x.isDirectory()) walk(abs, r2, depth + 1);
          else if (/\.md$/i.test(x.name)) {
            let t = "";
            try { t = fs.readFileSync(abs, "utf8"); } catch {}
            if (r2 === "000-索引.md") continue;
            const gid = "file:" + r2;
            pushGroup(gid, r2, "file");
            nodes.push({ id: "d:" + r2, g: gid, k: "file", title: r2, text: t.slice(0, 4000), ts: 0 });
          }
        }
      };
      walk(md, "", 0);
    } catch {}
    return { ok: true, groups, nodes };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

ipcMain.handle("console:stats", async () => {
  try {
    const ud = app.getPath("userData");
    // 日记
    let diary = [];
    try {
      diary = fs.readdirSync(path.join(ud, "memory"))
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
        .sort().reverse()
        .map((f) => ({ date: f.slice(0, 10), size: (() => { try { return fs.statSync(path.join(ud, "memory", f)).size; } catch { return 0; } })() }));
    } catch {}
    // 相处天数：最早一篇日记 → 今天
    let days = 0;
    if (diary.length) {
      const first = diary[diary.length - 1].date;
      const t = Date.parse(first + "T00:00:00");
      if (Number.isFinite(t)) days = Math.max(1, Math.floor((Date.now() - t) / 86400000) + 1);
    }
    // 对话数：memory.sqlite 的 messages 表
    let chats = 0;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path.join(ud, "memory.sqlite"), { readOnly: true });
      chats = Number(db.prepare("select count(*) c from messages").get().c) || 0;
      try { db.close(); } catch {}
    } catch {}
    // 技能（vendor/skills/<name>/SKILL.md 的 frontmatter: name / description / whenToUse）
    let skills = [];
    try {
      const sk = path.join(ROOT, "vendor", "skills");
      skills = fs.readdirSync(sk, { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => {
        let description = "", whenToUse = "";
        try {
          const md = fs.readFileSync(path.join(sk, x.name, "SKILL.md"), "utf8").slice(0, 4000);
          const m1 = /^description:[ \t]*(.*)$/m.exec(md);
          const m2 = /^whenToUse:[ \t]*(.*)$/m.exec(md);
          if (m1) description = m1[1].trim();
          if (m2) whenToUse = m2[1].trim();
        } catch {}
        return { name: x.name, description, whenToUse };
      });
    } catch {}
    return { ok: true, version: app.getVersion(), days, chats, diaryCount: diary.length, diary, skills, ttsError: (ctx.getTtsError && ctx.getTtsError()) || "", face: uiState, activities: Array.from(activities), mood: normalizeMood(cfg.mood) };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});

// 控制台「菜单」页：把 menuTemplate 的树给 console.html，点击用同一套 handler
ipcMain.handle("console:menu", () => {
  try {
    const { tree, handlers } = serializeTemplate(menuTemplate());
    htmlMenuHandlers.clear();
    for (const [k, v] of handlers) htmlMenuHandlers.set(k, v);
    return { ok: true, tree };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
ipcMain.handle("console:menu-click", (_e, id) => clickHtmlMenu(id));
ipcMain.handle("console:diary-read", (_e, date) => {
  try {
    const d = String(date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return { ok: false, error: "日期格式不对" };
    const p = path.join(app.getPath("userData"), "memory", d + ".md");
    const text = fs.readFileSync(p, "utf8");
    return { ok: true, date: d, text: text.slice(0, 30000), bytes: text.length };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
ipcMain.handle("console:menu-slide", (_e, id, v) => {
  const fn = htmlMenuHandlers.get(String(id) + ":slide");
  if (!fn) return { ok: false, error: "滑块不存在" };
  try { fn(Number(v)); return { ok: true }; } catch (e) { return { ok: false, error: String(e) }; }
});

async function openSettings() {
  const list = modelsLib.list();
  if (!list.length) {
    await showBox({ type: "error", title: "设置", message: "模型库是空的", detail: "内置 assets/model 与 assets/model-2048 都没读到。", buttons: ["知道了"] });
    return;
  }
  const activeId = activeModelId();
  const buttons = list.map((m) => (m.id === activeId ? "● " : "○ ") + m.label + (m.ok ? "" : "（不可用）"));
  const tailImport = buttons.push("导入模型…") - 1;
  const tailFolder = buttons.push("打开模型库文件夹") - 1;
  const tailCancel = buttons.push("取消") - 1;
  const detail = [
    "当前生效：" + (activeId || "(无)"),
    "模型库目录：" + modelsLib.modelsRoot(),
    "",
    "可选：",
    ...list.map((m) => "· " + m.label + (m.ok
      ? "  " + m.sizeMB + "MB  贴图 " + m.textures.map((t) => t.w + "x" + t.h).join(",")
      : "  " + m.error)),
    "",
    "切换后写进 cfg.model，重启生效。",
  ].join("\n");
  const r = await showBox({
    type: "question",
    title: "设置 · 贴图规格",
    message: "选择贴图规格",
    detail,
    buttons,
    defaultId: Math.max(0, list.findIndex((m) => m.id === activeId)),
    cancelId: tailCancel,
  });
  const idx = r.response;
  console.log("[pet-main] 设置面板选择", idx, "| 共", buttons.length, "项");
  if (idx === tailCancel) return;
  if (idx === tailFolder) { shell.openPath(modelsLib.modelsRoot()).catch(() => {}); return; }
  if (idx === tailImport) { await importModel(); return; }
  if (!list[idx]) return;
  await applyModel(list[idx].id);
}

function quitApp() {
  quitting = true;
  console.log("[pet-main] 退出：销毁托盘与窗口，进程结束");
  try { if (tray) { tray.destroy(); tray = null; } } catch {}
  try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
  app.exit(0);   // 强制退出，保证进程真的结束
}

// 物理域菜单的上下文（electron/ipc/physics.mjs 只认这个形状）
const physicsCtx = {
  getCfg: () => cfg,
  saveCfg,
  flushCfg,
  getWin: () => win,
  refreshMenu: () => refreshTrayMenu(),
  log: (...a) => console.log("[pet-main]", ...a),
};

// ---- HTML 自定义菜单（毛玻璃 + 动画）----
// 渲染层请求时把模板序列化发过去，点击回传 id 执行对应回调。
const htmlMenuHandlers = new Map();
const htmlMenuLabels = new Map();
// 模块级日志别名。
// 之前 log 只在 menuTemplate() 内部定义，于是 showHtmlMenu / clickHtmlMenu
// 这两个在它之前的函数里裸用 log(...) 全是 ReferenceError，
// 而它们的 catch 里又调 log —— 连错误都打不出来，表现就是「右键菜单完全没反应」。
// 这里提到模块顶层，内层的 const log 会遮蔽它（dsh 那个带 [dsh] 前缀的保持原样）。
const log = (...a) => console.log("[pet-main]", ...a);

function showHtmlMenu(x, y) {
  log("[menu] showHtmlMenu 进入", x, y);
  try {
    // 菜单打开期间必须关掉鼠标穿透：
    // 鼠标一旦移出角色身体，渲染层会报 hover=false，主进程就把窗口设成穿透，
    // 于是菜单看着在、点下去却穿透到桌面 —— 这就是"菜单点不动"的根因。
    htmlMenuOpen = true;
    ignoring = false;
    win && !win.isDestroyed() && win.setIgnoreMouseEvents(false);

    const { tree, handlers } = serializeTemplate(menuTemplate());
    // 菜单树诊断：看每项的 enabled 和子菜单数量
    try {
      log("菜单树诊断", JSON.stringify(tree.map((t) => ({
        l: (t.label || "").slice(0, 8),
        e: t.enabled,
        sub: Array.isArray(t.submenu) ? t.submenu.length : null,
      }))));
    } catch {}
    htmlMenuHandlers.clear();
    for (const [k, v] of handlers) htmlMenuHandlers.set(k, v);
    // 顺便记一份 id → label，自检时用来过滤掉「退出」「隐藏」这类破坏性项
    htmlMenuLabels.clear();
    const indexLabels = (items) => {
      for (const it of items) {
        if (!it || !it.id) continue;
        htmlMenuLabels.set(it.id, it.label || "");
        if (it.submenu) indexLabels(it.submenu);
      }
    };
    indexLabels(tree);
    return { ok: true, tree, x, y };
  } catch (e) {
    log("HTML 菜单失败", String(e));
    return { ok: false, error: String(e) };
  }
}

function clickHtmlMenu(id) {
  const fn = htmlMenuHandlers.get(id);
  if (!fn) {
    log("菜单点击失败：没有这个 handler", id, "（共", htmlMenuHandlers.size, "个）");
    return { ok: false, error: "菜单项不存在: " + id };
  }
  try {
    fn();
    return { ok: true };
  } catch (e) {
    // 这条日志一定要能看见：菜单点了没反应时，九成是这里抛了异常被吞掉
    log("菜单点击失败", id, String(e && e.stack || e));
    return { ok: false, error: String(e) };
  }
}

// HTML 菜单的 IPC（渲染层来取菜单树、点完回传 id）
ipcMain.handle("menu:show-html", (_e, pos) => showHtmlMenu(pos && pos.x, pos && pos.y));
ipcMain.handle("menu:slide-html", (_e, id, v) => {
  const fn = htmlMenuHandlers.get(id + ":slide");
  if (!fn) return { ok: false, error: "滑块不存在: " + id };
  try { fn(Number(v)); return { ok: true }; } catch (e) { log("滑块失败", String(e)); return { ok: false, error: String(e) }; }
});

// 菜单自检：逐个执行 handler，把成功/失败打出来（诊断「点了没反应」用）
ipcMain.handle("menu:selftest", (_e, opts) => {
  // 只测无副作用的项：退出 / 隐藏 / 重新加载 / 导入 / 打开xx / 清空 全部跳过
  const SKIP = /退出|隐藏|重新加载|导入|打开|加入|清空|清除|关于|恢复默认|冻结|暂停|启动语音|检查语音|设置语音|试听|选择参考|预览|点击朗读|朗读开关|语音开关|RVC|自动评论|重载|切换/;
  const results = [];
  for (const [id, fn] of htmlMenuHandlers) {
    if (id.endsWith(":slide")) continue;
    const label = htmlMenuLabels.get(id) || "";
    if (SKIP.test(label)) continue;
    if (opts && opts.only && !label.includes(opts.only)) continue;
    try {
      fn();
      results.push({ id, label, ok: true });
    } catch (e) {
      results.push({ id, label, ok: false, error: String(e && e.message || e) });
    }
  }
  const failed = results.filter((r) => !r.ok);
  return { total: results.length, failedCount: failed.length, failed };
});

ipcMain.handle("menu:click-html", (_e, id) => {
      const r = clickHtmlMenu(id);
      // 菜单关掉后交回 hover 逻辑（延时一帧，避开这次的点击事件）
      htmlMenuOpen = false;
      setTimeout(invalidatePointerSafe, 60);
      return r;
    });   // 菜单关闭，恢复穿透控制

function menuTemplate() {
  // 这里的 log 是给下面各个 click 实现用的局部别名。
  // 之前这些函数体里直接写 log(...)，但作用域里只有 ctx 对象上的 log 键、没有局部变量，
  // 于是「置顶」「省电模式」「朗读开关」「风力」「帧率」「自启」「试听」全部抛
  // ReferenceError: log is not defined —— 表现就是菜单点了完全没反应。
  const log = (...a) => console.log("[pet-main]", ...a);

  // 结构在 electron/menu.mjs：表情 / 装扮 / 体型 / 手势 / 工具 / 设置 / 退出
  const tpl = buildMenuTemplate({
    visible,
    toggleVisible,
    quitApp,
    openSettings,
    getForeground: () => ({ name: fgInfo.name, title: fgInfo.title, ts: fgInfo.ts, switches10m: fgSwitches.length }),
  getChatWin: () => (typeof chatSceneWin !== "undefined" ? chatSceneWin : null),
  getUiState: () => uiState,
    getCfg: () => cfg,
    saveCfg,
    send: sendCommand,
    applyModel,
    importModel,
    log: (...a) => console.log("[pet-main]", ...a),
    // 尺寸：必须在这里暴露，否则 menu.mjs 里的 ctx.setScale 是 undefined，
    // 点击会被 try/catch 吞掉 —— 表现就是"菜单点了没反应"。
    // 用延迟调用：ctx 本体在下方才定义完整，点击发生在之后，届时可解析。
    setScale: (v) => ctx.setScale && ctx.setScale(v),
    setMaxFps: (v) => {
      try {
        cfg.maxFps = Math.max(10, Math.min(144, Math.round(v)));
        saveCfg();
        try { applyFps("菜单改帧率", true); } catch (e2) { log("应用帧率失败", String(e2)); }
        log("帧率上限 →", cfg.maxFps);
        refreshTrayMenu();
        return cfg.maxFps;
      } catch (e) { log("帧率失败", String(e)); }
    },
    toggleAlwaysOnTop: () => {
      try {
        const on = cfg.alwaysOnTop === false;
        cfg.alwaysOnTop = on;
        if (on && cfg.stickDesktop) cfg.stickDesktop = false;
        saveCfg();
        if (win && !win.isDestroyed()) win.setAlwaysOnTop(on, "screen-saver");
        log("置顶 →", on);
        refreshTrayMenu();
        return on;
      } catch (e) { log("置顶失败", String(e)); }
    },
    toggleFixedPos: () => {
      try { cfg.fixedPos = !cfg.fixedPos; saveCfg(); log("固定位置 →", !!cfg.fixedPos); refreshTrayMenu(); return !!cfg.fixedPos; } catch (e) { log("固定位置失败", String(e)); }
    },
    toggleStickDesktop: () => {
      try {
        cfg.stickDesktop = !cfg.stickDesktop; saveCfg();
        if (win && !win.isDestroyed()) {
          if (cfg.stickDesktop) { try { win.setAlwaysOnTop(false); } catch (e) {} setTimeout(stickBottomAll, 30); }
          else { try { win.setAlwaysOnTop(cfg.alwaysOnTop !== false, "screen-saver"); } catch (e) {} }
        }
        log("贴桌面层 →", !!cfg.stickDesktop);
        refreshTrayMenu();
        return !!cfg.stickDesktop;
      } catch (e) { log("贴桌面失败", String(e)); }
    },
    toggleAutoStart: () => {
      try {
        const on = !cfg.autoStart;
        cfg.autoStart = on;
        saveCfg();
        app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: [] });
        log("开机自启 →", on);
        refreshTrayMenu();
        return on;
      } catch (e) { log("自启失败", String(e)); }
    },
    reloadModel: () => { try { reloadModel(); } catch (e) { log("重载失败", String(e)); } },
    // 物理：直接写 cfg.physics 再让渲染层应用
    getPhysics: () => normalizePhysicsCfg(cfg.physics),
    setPhysics: (patch) => {
      try {
        cfg.physics = normalizePhysicsCfg({ ...(cfg.physics || {}), ...patch });
        saveCfg();
        sendCommand({ kind: "physics", cfg: cfg.physics });
        refreshTrayMenu();
        log("菜单改物理", JSON.stringify(patch));
        return cfg.physics;
      } catch (e) { log("改物理失败", String(e)); }
    },
    // 语音：读写 tts 配置（语速/音量/口型幅度）
    sayTest: () => {
      // ctx.tts 并没有 say() 方法（旧代码以为有 → 静默 no-op）→ 走 tts:say 的通道（同 ttsTest）
      const w = ctx.getWin && ctx.getWin();
      if (!w || w.isDestroyed()) return;
      try { ctx.tts && ctx.tts.setConfig({ enabled: true }); } catch {}
      w.webContents.send("tts:say", "我是大肥鱼，你好呀");
      log("[tts] 试听（sayTest）");
    },
    getTtsCfg: () => (ctx.tts && ctx.tts.getConfig && ctx.tts.getConfig()) || cfg.tts || {},
    setTts: (patch) => {
      try {
        const next = ctx.tts && ctx.tts.setConfig && ctx.tts.setConfig(patch);
        log("菜单改语音", JSON.stringify(patch));
        return next || patch;
      } catch (e) { log("改语音失败", String(e)); }
    },
    about: () => showAbout(ctx.getWin && ctx.getWin()),
    gazePresets: GAZE_PRESETS,
    gazeCurrent: () => (cfg.gaze && cfg.gaze.preset) || "body",
    setGazePreset: (key) => {
      if (!GAZE_PRESETS[key]) return;
      cfg.gaze = { preset: key };
      try { saveCfg(); } catch {}
      const r = gazePush();
      ctx.log("[gaze] 视线档位 →", GAZE_PRESETS[key].label, JSON.stringify(r));
      return r;
    },
    ttsPickDir: async () => {
      const w = ctx.getWin && ctx.getWin();
      const dlg = dialog;
      const r = await dlg.showOpenDialog(w && !w.isDestroyed() ? w : null, {
        title: "选 GPT-SoVITS 的安装目录（里面有 runtime 和 api_v2.py 那一层）",
        properties: ["openDirectory"],
      });
      if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
      const dir = r.filePaths[0];
      ctx.tts && ctx.tts.setConfig({ sovitsDir: dir });
      const ok = fs.existsSync(path.join(dir, "api_v2.py")) && fs.existsSync(path.join(dir, "runtime", "python.exe"));
      ctx.log("[tts] 语音引擎目录 →", dir, "| 结构校验:", ok);
      if (w && !w.isDestroyed()) w.webContents.send("tts:cfg-changed", { sovitsDir: dir });
      return { ok, dir, valid: ok };
    },
    ttsPickRef: async () => {
      const w = ctx.getWin && ctx.getWin();
      const dlg = dialog;
      const r = await dlg.showOpenDialog(w && !w.isDestroyed() ? w : null, {
        title: "选一段参考音频（约 5~10 秒的干净人声）",
        properties: ["openFile"],
        filters: [{ name: "音频", extensions: ["wav", "mp3", "flac", "ogg", "m4a"] }],
      });
      if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
      const file = r.filePaths[0];
      ctx.tts && ctx.tts.setConfig({ refAudio: file, enabled: true });
      if (w && !w.isDestroyed()) w.webContents.send("tts:cfg-changed", { refAudio: file });
      ctx.log("[tts] 参考音频 →", file);
      return { ok: true, refAudio: file };
    },
    ttsSet: (patch) => {
      const c = ctx.tts && ctx.tts.setConfig(patch);
      const w = ctx.getWin && ctx.getWin();
      if (w && !w.isDestroyed()) w.webContents.send("tts:cfg-changed", patch || {});
      ctx.log("[tts] 设置", JSON.stringify(patch));
      return c;
    },

    ttsToggle: (on) => {
      const c = ctx.tts && ctx.tts.setConfig({ enabled: !!on });
      ctx.log("[tts] 朗读开关 →", on ? "开" : "关");
      const w = ctx.getWin && ctx.getWin();
      if (w && !w.isDestroyed()) w.webContents.send("tts:say", on ? "" : "");
      return c;
    },
    ttsTest: () => {
      const w = ctx.getWin && ctx.getWin();
      if (!w || w.isDestroyed()) return;
      const text = "你好呀，我是大肥鱼。语音已经接好了，你现在听到的是本地合成的音色。";
      try { ctx.tts && ctx.tts.setConfig({ enabled: true }); } catch {}
      w.webContents.send("tts:say", text);
      ctx.log("[tts] 试听", text.slice(0, 12));
    },
    // 一键拉起两个语音服务（GPT-SoVITS 9880 + RVC 7866）
    // 服务常驻：桌宠退出不杀，避免每次重开都要等 45 秒加载模型
    ttsStartServices: () => {
      // ESM 里没有 require：之前这两行一执行就 ReferenceError，「启动语音服务」点了直接抛错
      const net = nodeNet;
      const cfgT = ctx.getCfg().tts || {};
      const paths = ttsPaths();
      const check = (port) => new Promise((res) => {
        const sock = net.connect({ host: "127.0.0.1", port }, () => { sock.destroy(); res(true); });
        sock.on("error", () => res(false));
        sock.setTimeout(1200, () => { sock.destroy(); res(false); });
      });
      const lines = [];
      const startOne = async (name, cmd, args, cwd, port) => {
        if (await check(port)) { lines.push(name + "：已在运行（" + port + "）"); return; }
        if (!fs.existsSync(cmd)) { lines.push(name + "：找不到 " + cmd + "（跳过）"); return; }
        try {
          const child = spawn(cmd, args, { cwd, detached: true, stdio: "ignore", windowsHide: true });
          child.unref();
          lines.push(name + "：已启动（PID " + child.pid + "），加载模型约 20~45 秒");
        } catch (e) {
          lines.push(name + "：启动失败 " + String(e && e.message || e));
        }
      };
      (async () => {
        if (!fs.existsSync(paths.sovitsPython)) {
          ctx.log("[tts] 找不到语音引擎:", paths.sovitsDir);
          dialog.showMessageBox({
            type: "warning",
            title: "没找到 GPT-SoVITS",
            message: "语音引擎目录不对",
            detail: "当前设置：" + paths.sovitsDir +
              "\n\n这个目录里应该有 api_v2.py 和 runtime\\python.exe。\n\n" +
              "右键角色 → 语音 → 设置语音引擎目录…，选 GPT-SoVITS 的安装目录。",
            buttons: ["知道了"],
          });
          return;
        }
        await startOne("GPT-SoVITS", paths.sovitsPython, ["-I", "api_v2.py", "-a", "127.0.0.1", "-p", "9880"], paths.sovitsDir, 9880);
        await startOne("RVC 变声", paths.rvcPython, [paths.rvcScript, "7866", (cfgT.rvcVoice || "guanguanV1.pth"), (cfgT.rvcIndex || "guanguanV1.index")], paths.rvcDir, 7866);
        // 等一会儿再看就绪情况，不阻塞界面
        let ok9880 = false, ok7866 = false;
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          ok9880 = await check(9880);
          ok7866 = await check(7866);
          if (ok9880 && ok7866) break;
        }
        ctx.log("[tts] 启动服务 lines", JSON.stringify(lines));
        const detail = lines.join("\n") + "\n\n就绪状态：\nGPT-SoVITS(9880) " + (ok9880 ? "✅ 在线" : "⏳ 还在加载或启动失败") +
          "\nRVC(7866) " + (ok7866 ? "✅ 在线" : "⏳ 还在加载或启动失败") +
          "\n\n如果一直不就绪，通常是模型路径或显存不够，看服务窗口的报错。";
        ctx.log("[tts] 启动服务结果", JSON.stringify({ ok9880, ok7866 }));
        try {
          dialog.showMessageBox({ type: "info", title: "语音服务", message: "启动结果", detail, buttons: ["知道了"] });
        } catch {}
      })();
      return { started: true, lines };
    },
    ttsSetRvc: (on) => {
      const c = ctx.tts && ctx.tts.setConfig({ rvcEnabled: !!on, enabled: true });
      ctx.log("[tts] RVC 变声", on ? "开（等待 7~8 秒/句）" : "关");
      if (on && ctx.tts) {
        ctx.tts.probeRvc().then((r) => {
          if (!r.ok) {
            dialog.showMessageBox({
              type: "warning",
              title: "RVC 服务未就绪",
              message: "已开启我的音色，但变声服务连不上",
              detail: "端点 " + r.endpoint + "\n" + (r.error || "") +
                "\n\n先用这个命令启动：\ncd /d D:\\RVC\\RVC1006Nvidia\nruntime\\python.exe \"D:\\新建文件夹 (2)\\新建文件夹\\work\\rvc-server.py\" 7866 feiyu.pth feiyu.index" +
                "\n\n否则会自动回落到通用音色，不影响使用。",
            });
          }
        });
      }
      return c;
    },
    ttsProbe: async () => {
      const r = await (ctx.tts ? ctx.tts.probe() : { ok: false, error: "未初始化" });
      ctx.log("[tts] 服务探测", JSON.stringify(r));
      dialog.showMessageBox({
        type: r.ok ? "info" : "warning",
        title: "语音服务",
        message: r.ok ? "GPT-SoVITS 服务在线" : "连不上语音服务",
        detail: r.ok
          ? "端点 " + r.endpoint + " 响应正常（" + r.ms + "ms）"
          : "端点 " + r.endpoint + "\n" + (r.error || "") + "\n\n需要先启动 GPT-SoVITS 的 api_v2.py（端口 9880）",
      });
      return r;
    },
    scaleStep: (d) => ctx.scaleStep && ctx.scaleStep(d),
    get scaleSteps() { return ctx.scaleSteps; },
    // menu.mjs「打开配置目录」用 —— 之前没传 → 点了先抛 TypeError 被 catch 吞掉（菜单没反应）
    getCfgPath: () => CFG_PATH,
    openConsole,
  openChatScene,
    openQQPanel,
    checkUpdate: checkUpdateManual,
    // menu.mjs「从 zip 导入模型…」用 —— 0.4.10 新加菜单项，实参里漏了 → 点了什么都不发生
    importModelZip: () => { try { ctx.importModelZip && ctx.importModelZip(); } catch (e) { log("[menu] zip 导入失败", String(e)); } },
  });
  // 「物理 ▸」「DSH 联动 ▸」插在「设置」之前：menu.mjs 不允许改，所以在这里拼进去
  const at = tpl.findIndex((it) => it && it.label === "设置");
  const insertAt = at < 0 ? tpl.length : at;
  tpl.splice(insertAt, 0, { label: "物理", submenu: physicsMenu(physicsCtx) });
  // DSH 联动的参数（移动时长 / 露出比例 / 缓动曲线 / 预览）
  try {
    if (ctx.dshLinkMenu) tpl.splice(insertAt + 1, 0, { label: "DSH 联动", submenu: ctx.dshLinkMenu() });
  } catch (e) { console.log("[pet-main] DSH 联动菜单注入失败", String(e)); }
  return tpl;
}

// 原生 Menu 不认识 HTML 菜单才有的类型（slider），传进去会抛
// "Unknown menu item type: slider"。托盘用的是原生菜单，递归剥掉这些项。
function stripForNative(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const it of items) {
    if (!it) continue;
    if (it.type === "slider") continue;   // 原生菜单没有滑块
    const node = { ...it };
    if (Array.isArray(it.submenu)) {
      node.submenu = stripForNative(it.submenu);
      if (!node.submenu.length) continue;   // 子菜单被剥空的也去掉
    }
    out.push(node);
  }
  return out;
}

function refreshTrayMenu() {
  // 菜单已全部搬到「控制台」窗口（console.html）
  if (!tray) return;
}

function createTray() {
  const p = iconPath();
  if (!p) {
    console.error("[pet-main] 托盘图标缺失：public/tray.ico | public/tray.png 都没找到");
    return;
  }
  const img = nativeImage.createFromPath(p);
  // 必须挂到全局变量上，否则被 GC 回收后图标会消失
  tray = new Tray(img.isEmpty() ? nativeImage.createFromPath(path.join(ROOT, "public", "tray.png")) : img);
  tray.setToolTip("Project Fatfish 肥鱼计划");
  tray.setToolTip("Project Fatfish 肥鱼计划 · 双击打开控制台 · 单击显示/隐藏");
  tray.on("click", () => { try { openConsole(); } catch (e) { console.log("[pet-main] 托盘点击失败", String(e)); } });
  tray.on("double-click", () => { try { openConsole(); } catch (e) { console.log("[pet-main] 托盘双击失败", String(e)); } });
  console.log("[pet-main] 托盘就绪 icon =", p, "size", JSON.stringify(img.getSize()));
}

// 语音服务路径：默认取本机已装好的位置，cfg.tts 里可覆盖
// 把内置的 rvc-server.py 释放到 userData，python 才能读到（asar 内部它读不了）
// 把内置音色样本释放到 userData（extraResources 在 resources/voice 下）
// 把随包的 28 条台词语音释放到 userData/voice/lines/
// 之前只释放了参考音频 hn_long.wav，lines/ 从来没拷过 → 新装机器点她没声音
function ensurePresetLines() {
  try {
    const dstDir = path.join(app.getPath("userData"), "voice", "lines");
    const wrapped = path.join(process.resourcesPath || "", "voice", "lines");
    const devDir = path.join(app.getAppPath(), "build", "voice", "lines");
    const srcDir = [wrapped, devDir].find((d) => d && fs.existsSync(d));
    if (!srcDir) { console.log("[pet-main] 台词语音源目录不存在，跳过"); return 0; }
    fs.mkdirSync(dstDir, { recursive: true });
    let n = 0;
    for (const f of fs.readdirSync(srcDir)) {
      if (!f.endsWith(".wav")) continue;
      const dst = path.join(dstDir, f);
      // 大小一致就跳过，避免每次启动都重拷 6MB
      const src = path.join(srcDir, f);
      if (fs.existsSync(dst) && fs.statSync(dst).size === fs.statSync(src).size) continue;
      fs.copyFileSync(src, dst);
      n++;
    }
    console.log("[pet-main] 台词语音已释放", n, "个 →", dstDir);
    return n;
  } catch (e) {
    console.log("[pet-main] 释放台词语音失败", String(e));
    return 0;
  }
}

function ensureVoiceSample() {
  try {
    // 长参考（9.9 秒）音色更稳，优先用它；没有就退回短版
    const longs = ["hn_long.wav", "hn_02.wav"];
    for (const name of longs) {
      const dst = path.join(app.getPath("userData"), "voice", name);
      if (fs.existsSync(dst)) return dst;
      const candidates = [
        path.join(process.resourcesPath || "", "voice", name),
        path.join(app.getAppPath(), "..", "voice", name),
        path.join(app.getAppPath(), "build", "voice", name),   // dev
      ];
      for (const src of candidates) {
        if (src && fs.existsSync(src)) {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
          console.log("[pet-main] 音色样本已释放到", dst);
          return dst;
        }
      }
    }
    return "";
  } catch (e) {
    console.log("[pet-main] 释放音色样本失败", String(e));
  }
  return "";
}

function ensureRvcScript() {
  try {
    const dir = path.join(app.getPath("userData"), "scripts");
    const dst = path.join(dir, "rvc-server.py");
    if (fs.existsSync(dst)) return dst;
    fs.mkdirSync(dir, { recursive: true });
    const src = path.join(app.getAppPath(), "electron", "rvc-server.py");
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
      console.log("[pet-main] rvc-server.py 已释放到", dst);
    }
    return dst;
  } catch (e) {
    console.log("[pet-main] 释放 rvc-server.py 失败", String(e));
    return "";
  }
}

function ttsPaths() {
  const c = (cfg && cfg.tts) || {};
  const sovitsDir = c.sovitsDir || "D:\\GPT-SoVITS\\GPT-SoVITS-v2pro-20250604-nvidia50";
  const rvcDir = c.rvcDir || "D:\\RVC\\RVC1006Nvidia";
  const rvcScript = c.rvcScript || path.join(app.getPath("userData"), "scripts", "rvc-server.py");
  return {
    sovitsDir,
    sovitsPython: path.join(sovitsDir, "runtime", "python.exe"),
    rvcDir,
    rvcPython: path.join(rvcDir, "runtime", "python.exe"),
    rvcScript,
  };
}

// ---------- 0.4.10：启动时自动拉起语音服务 ----------
// 之前每次开桌宠，插件说第一句就 [tts] 合成失败 fetch failed —— 因为 GPT-SoVITS(9880) 没在跑，
// 而「启动语音服务」藏在菜单里要人手动点。这里改成 app 起来几秒后自动探活 + 拉起（静默，不弹窗）。
let voiceAutoStarted = false;
function autoStartVoice() {
  if (voiceAutoStarted) return;
  voiceAutoStarted = true;
  try {
    const c = cfg.tts || {};
    if (!c.enabled) { console.log("[tts] 自动启动跳过：朗读开关是关的"); return; }
    const paths = ttsPaths();
    const canStartTts = fs.existsSync(paths.sovitsPython);
    const up = (port) => new Promise((res) => {
      const sock = nodeNet.connect({ host: "127.0.0.1", port }, () => { sock.destroy(); res(true); });
      sock.on("error", () => res(false));
      sock.setTimeout(1200, () => { sock.destroy(); res(false); });
    });
    up(9880).then(async (ok) => {
      if (!ok && canStartTts) try {
        const ch = spawn(paths.sovitsPython, ["-I", "api_v2.py", "-a", "127.0.0.1", "-p", "9880"], { cwd: paths.sovitsDir, detached: true, stdio: "ignore", windowsHide: true });
        ch.unref();
        console.log("[tts] 自动启动 GPT-SoVITS（PID " + ch.pid + "），约 20~45 秒加载模型");
      } catch (e) { console.log("[tts] 自动启动 GPT-SoVITS 失败", String(e)); }
      if (c.rvcEnabled) {
        const okRvc = await up(7866);
        if (!okRvc && fs.existsSync(paths.rvcPython)) {
          try {
            const r2 = spawn(paths.rvcPython, [paths.rvcScript, "7866", (c.rvcVoice || "guanguanV1.pth"), (c.rvcIndex || "guanguanV1.index")], { cwd: paths.rvcDir, detached: true, stdio: "ignore", windowsHide: true });
            r2.unref();
            console.log("[tts] 自动启动 RVC（PID " + r2.pid + "）");
          } catch (e) { console.log("[tts] 自动启动 RVC 失败", String(e)); }
        }
      }
    }).catch(() => {});
  } catch (e) { console.log("[tts] autoStartVoice 异常", String(e)); }
}

// 视线跟随三档：head/body 是物理输入 AngleX / PositionX 的倍率
// 基础值 30 / 10 → 物理算出约 14.6° / 30°，所以"支点在腹部"就是 body 太大
const GAZE_PRESETS = {
  subtle: { label: "轻微（几乎不动，只眼神跟）", head: 0.35, body: 0.3 },
  natural: { label: "自然（头略大于身）", head: 1.6, body: 0.35 },
  head: { label: "头为主（身体只轻微跟）", head: 1.9, body: 0.15 },
  body: { label: "全身（原来的观感）", head: 1.0, body: 1.0 },
};
function gazePush() {
  const cur = (cfg.gaze && cfg.gaze.preset) || "body";   // 默认回到完整跟随；动作时才由 lockGazeBriefly 定住
  const p = GAZE_PRESETS[cur] || GAZE_PRESETS.natural;
  const w = typeof win !== "undefined" ? win : null;
  if (w && !w.isDestroyed()) w.webContents.send("pet:gaze", { head: p.head, body: p.body, preset: cur });
  return { preset: cur, ...p };
}

// 「关于」对话框：作者信息写死在这里，改不了
function showAbout(win) {
  const v = app.getVersion();
  const box = dialog.showMessageBox(win && !win.isDestroyed() ? win : null, {
    type: "info",
    title: "关于 Project Fatfish",
    message: "Project Fatfish 肥鱼计划 " + v + "（测试版）",
    detail:
      "作者：小虾仁\n\n" +
      "官网  " + SITE_URL + "\n" +
      "QQ群  " + QQ_GROUP + "\n\n" +
      "模型版权：\n" +
      "  原画及拆分  神宫凉子\n" +
      "  Live2D 建模  霓虹猫_NeonNeko\n\n" +
      "本软件由小虾仁制作并免费分享。\n" +
      "禁止倒卖、禁止二次打包分发后冒充作者。\n\n" +
      "如果你是从别人那里拿到的这个安装包，\n" +
      "那个人不是作者。",
    buttons: ["复制群号", "打开官网", "知道了"],
    defaultId: 2,
    cancelId: 2,
    noLink: true,
  });

  box.then(({ response }) => {
    if (response === 0) {
      clipboard.writeText(QQ_GROUP);
      console.log("[pet-main] 已复制群号", QQ_GROUP);
    } else if (response === 1) {
      shell.openExternal(SITE_URL).catch((e) => console.log("[pet-main] 打开官网失败", String(e)));
      console.log("[pet-main] 打开官网", SITE_URL);
    }
  });

  console.log("[pet-main] 打开了关于对话框 v" + v);
}

// ---------- 场景聊天特化：前台窗口采样（屏幕状态） + 主动开口触发 ----------
let fgInfo = { name: "", title: "", ts: 0 };
let fgSwitches = [];   // 最近切窗口时间戳（判断「切窗口频繁」）
function sampleForeground() {
  try {
    const ps = "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);' -Name W32 -Namespace Pet | Out-Null; $h=[Pet.W32]::GetForegroundWindow(); $sb=New-Object System.Text.StringBuilder 512; [void][Pet.W32]::GetWindowText($h,$sb,512); $pid2=[uint32]0; [void][Pet.W32]::GetWindowThreadProcessId($h,[ref]$pid2); $p=Get-Process -Id $pid2 -ErrorAction SilentlyContinue; ($p.ProcessName + '|' + $sb.ToString())";
    const r = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 8000, windowsHide: true, encoding: "utf8" });
    const line = String(r || "").split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean).pop() || "";
    const k = line.indexOf("|");
    if (k > 0) {
      const nm = line.slice(0, k).trim(), tt = line.slice(k + 1).trim().slice(0, 120);
      if (fgInfo.name !== nm || fgInfo.title !== tt) { fgSwitches.push(Date.now()); }
      fgInfo = { name: nm, title: tt, ts: Date.now() };
    }
  } catch (e) {}
  const cut = Date.now() - 10 * 60000;
  while (fgSwitches.length && fgSwitches[0] < cut) fgSwitches.shift();
}
try { setTimeout(sampleForeground, 4000); setInterval(sampleForeground, 30000); } catch (e) {}

// ---------- IPC 装配 ----------

const ctx = {
  log: (...a) => console.log("[pet-main]", ...a),
  getWin: () => win,
  openConsole,
  getDrag: () => drag,
  setDrag: (d) => { drag = d; },
  getCfg: () => cfg,
  getCfgPath: () => CFG_PATH,
  saveCfg,
  setIgnore,
  resetIgnore: () => { ignoring = null; },
  invalidatePointer: () => { lastPoll = { x: NaN, y: NaN }; },
  setHoverHit: (v) => { hoverHit = v; },
  getHoverHit: () => hoverHit,
  setActivity: (name, on) => { if (on) activities.add(name); else activities.delete(name); },
  getActivities: () => activities,
  touchInteraction,
  moodBump,
  getMood: () => normalizeMood(cfg.mood),
  applyFps,
  quitApp,
  menuTemplate,
  openSettings,
  // 外观状态（右键菜单勾选用）
  getUiState: () => uiState,
  setUiState: (s) => { uiState = normalizeFace(s); },
  // 场景聊天特化：前台窗口 + 场景窗
  getForeground: () => ({ name: fgInfo.name, title: fgInfo.title, ts: fgInfo.ts, switches10m: fgSwitches.length }),
  getChatWin: () => chatSceneWin,
};

registerWindowIpc(ctx);
registerAppIpc(ctx);
registerPetIpc(ctx);
registerAiIpc(ctx);
registerModelsIpc(ctx);
registerPhysicsIpc(ctx);
registerSizeIpc(ctx);   // 自定义大小（右键菜单 / 滚轮 / 记忆）
registerTtsIpc(ctx);
registerDshLinkIpc(ctx);   // DSH 联动：移动时长 / 露出比例 / 缓动曲线（右键菜单可改）

// 视觉 API：给外部 MCP 客户端（DSH）用。
// 为什么需要：DSH 是独立进程，拿不到 Electron 的 desktopCapturer；
// 由这里起一个只监听 127.0.0.1 的小服务，把截屏/点击/打字暴露出去。
// 端点（含 token）写到 userData/vision-endpoint.json，MCP server 读它来连。
//
// 注意：这一段是模块顶层，跑在 app ready 之前 —— app.getPath("userData") 会抛。
// 所以必须等 whenReady 之后再起。
try { crashReporter.start({ submitURL: "", uploadToServer: false }); } catch (e) {}
// ---- 自动更新：官网 latest.json → 下载 → /S 静默安装 → 重启 ----
let updateBusy = false;

async function autoUpdateCheckSilent() {
  try {
    const { checkUpdate } = await import("./updater.mjs");
    const info = await checkUpdate(app.getVersion());
    if (!info.hasUpdate) return;
    try {
      const n = new Notification({ title: "Project Fatfish 有新版本 " + info.latest, body: "右键菜单 → 设置 ▸ 维护 ▸ 检查更新… 一键升级" });
      n.on("click", () => { try { checkUpdateManual(); } catch (e) {} });
      n.show();
    } catch (e) {}
  } catch (e) {}
}

async function checkUpdateManual() {
  if (updateBusy) return;
  updateBusy = true;
  try {
    const { checkUpdate } = await import("./updater.mjs");
    let info;
    try { info = await checkUpdate(app.getVersion()); }
    catch (e) {
      await dialog.showMessageBox({ type: "warning", title: "检查更新失败", message: String((e && e.message) || e), detail: "更新源：http://8.213.129.132/dl/latest.json\n（网络不通，或官网还没放 latest.json）" });
      return;
    }
    if (!info.hasUpdate) {
      await dialog.showMessageBox({ type: "info", title: "检查更新", message: "已是最新版本 " + app.getVersion(), buttons: ["知道了"], noLink: true });
      return;
    }
    const r = await dialog.showMessageBox({
      type: "question", title: "发现新版本 " + info.latest,
      message: "有新版本 " + info.latest + "（当前 " + app.getVersion() + "）",
      detail: (info.notes ? info.notes + "\n\n" : "") + "更新包约 " + Math.round((info.size || 0) / 1048576) + " MB；下载完静默安装并自动重启。\n用户数据（%APPDATA%）不动。",
      buttons: ["立即更新", "稍后"], defaultId: 0, cancelId: 1, noLink: true,
    });
    if (r.response !== 0) return;
    try {
      const { downloadUpdate, runInstaller } = await import("./updater.mjs");
      let lastN = 0;
      const exe = await downloadUpdate(info, path.join(app.getPath("userData"), "updates"), (done, total) => {
        const p = total ? done / total : 0;
        try { if (win && !win.isDestroyed()) win.setProgressBar(p); } catch (e) {}
        if (p - lastN >= 0.1) { lastN = p; try { console.log("[update] 下载 " + Math.round(p * 100) + "%"); } catch (e) {} }
      });
      try { if (win && !win.isDestroyed()) win.setProgressBar(-1); } catch (e) {}
      const r2 = await dialog.showMessageBox({ type: "info", title: "更新已下载", message: "现在安装并重启？", buttons: ["安装并重启", "稍后"], defaultId: 0, cancelId: 1, noLink: true });
      if (r2.response !== 0) return;
      await runInstaller(exe);
      try { app.relaunch(); } catch (e) {}
      app.exit(0);
    } finally { try { if (win && !win.isDestroyed()) win.setProgressBar(-1); } catch {} }
  } catch (e) {
    try { await dialog.showMessageBox({ type: "warning", title: "更新失败", message: String((e && e.message) || e) }); } catch (x) {}
  } finally { updateBusy = false; }
}

// ---- 贴桌面层（HWND_BOTTOM）+ 固定位置 ----
let _swp = null;
(async () => {
  try {
    const mod = await import("koffi"); const koffi = mod && mod.default ? mod.default : mod;
    const user32 = koffi.load("user32.dll");
    _swp = user32.func("bool SetWindowPos(intptr_t hWnd, intptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint32_t uFlags)");
    log("[stick] SetWindowPos 就绪");
  } catch (e) { log("[stick] koffi 不可用", String(e)); }
})();
function stickBottomAll() {
  try {
    if (!cfg.stickDesktop) return;
    if (!_swp || !win || win.isDestroyed()) return;
    const buf = win.getNativeWindowHandle();
    const hwnd = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
    _swp(hwnd, 1n, 0, 0, 0, 0, 0x0013);
  } catch (e) {}
}
setInterval(() => { try { if (cfg.stickDesktop) stickBottomAll(); } catch (e) {} }, 800);

app.whenReady().then(() => {
  setTimeout(() => { try { autoStartVoice(); } catch {} }, 4000);
  setTimeout(() => { try { autoUpdateCheckSilent(); } catch (e) {} }, 20000);
  startVisionApi({
    port: 9478,
    endpointPath: path.join(app.getPath("userData"), "vision-endpoint.json"),
    log: (...a) => console.log("[pet-main]", ...a),
    userDataDir: app.getPath("userData"),
    // 给 vision-api 一条「在渲染层执行 JS」的通道 —— pose / face 要用
    evalInRenderer: async (code) => {
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return null;
      try { return await win.webContents.executeJavaScript(code, true); }
      catch (e) { console.log("[pet-main] evalInRenderer 失败", String((e && e.message) || e).slice(0, 120)); return null; }
    },
  }).catch((e) => console.log("[pet-main] [vision-api] 启动失败", String((e && e.message) || e)));
});
// 注入内置音色样本路径（用户自己选过就以用户的为准）
{
  const sample = ensureVoiceSample();
  const cur = cfg && cfg.tts && cfg.tts.refAudio;
  if (sample && (!cur || !fs.existsSync(cur))) {
    cfg.tts = { ...(cfg.tts || {}), refAudio: sample };
    try { saveCfg(); } catch {}
    console.log("[pet-main] 注入内置音色:", sample);
  }
}
ensureRvcScript();   // 把 rvc-server.py 释放到 userData（asar 里 python 读不了）
// 28 条台词语音（预生成，不依赖后端；新装机器缺了点击就没声音）
{
  const n = ensurePresetLines();
  console.log("[pet-main] 台词语音就绪", n, "个");
}    // 语音合成（本地 GPT-SoVITS）

// ---------- 生命周期 ----------

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  // 第二次启动：直接把新进程送走，已有实例在 second-instance 里自己处理
  console.log("[pet-main] 单实例锁命中：已有实例在跑，本进程退出");
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!win || win.isDestroyed()) { console.log("[pet-main] second-instance：重建窗口"); createWin(); return; }
    const wasHidden = !win.isVisible();
    if (win.isMinimized()) win.restore();
    // 只有原本收进托盘时才算「用户主动要它出来」；已经在屏幕上就只调到最前，不抢前台焦点
    if (wasHidden) {
      win.showInactive();
      console.log("[pet-main] second-instance：窗口原本隐藏，已重新显示");
    } else {
      win.moveTop();
      console.log("[pet-main] second-instance：已有窗口在屏幕上，置顶不抢焦点");
    }
    ignoring = null;
    setIgnore(true, "second-instance");
    refreshTrayMenu();
    applyFps("second-instance");
  });

  app.whenReady().then(() => {
    initConfig();

    // 模型文件协议：petmodel://local/<逐段编码的绝对路径>
    // 只允许读模型库与内置 assets，其余一律 403（别变成任意文件读取通道）
    protocol.handle("petmodel", (req) => {
      try {
        const fp = modelsLib.urlToFile(req.url);
        if (!fp || !modelsLib.isAllowedModelPath(fp) || !fs.existsSync(fp)) {
          console.log("[pet-main] petmodel 拒绝", req.url, "->", fp);
          return new Response("forbidden", { status: 403 });
        }
        return net.fetch(pathToFileURL(fp).toString());
      } catch (e) {
        console.log("[pet-main] petmodel 异常", req.url, String(e));
        return new Response("not found", { status: 404 });
      }
    });

    protocol.handle("app", (req) => {
      try {
        const u = new URL(req.url);
        let rel = decodeURIComponent(u.pathname);
        if (!rel || rel === "/") rel = "/index.html";
        const fp = path.join(ROOT, "dist", rel);
        return net.fetch(pathToFileURL(fp).toString());
      } catch {
        return new Response("not found", { status: 404 });
      }
    });

    // ---- 先开全屏加载页（0.4.6）----
    // 桌宠窗口创建后显示在加载页下面（看不见），模型加载完（渲染层发 pet:ready）
    // 时加载页淡出，桌宠才露出来。
    // 慢速模式：PET_SLOW_BOOT 让加载页多停几秒（验证 / 录演示用）。
    // 记忆文件夹：建目录 + 补模板（幂等，用户改过的不动）
    try {
      const r = ensureMemoryFolder(app.getPath("userData"), (...a) => console.log("[pet-main]", ...a));
      if (r.created) console.log("[pet-main] 记忆文件夹初始化", r.created, "个文件");
    } catch (e) {
      console.log("[pet-main] 记忆文件夹初始化失败", String((e && e.message) || e));
    }

    try {
      createBootWindow({ log: (...a) => console.log("[pet-main]", ...a) });
      const slow = Number(process.env.PET_SLOW_BOOT || 0);
      if (slow > 0) console.log("[pet-main] 慢速启动，加载页至少停", slow, "秒");
    } catch (e) {
      console.log("[pet-main] 加载页创建失败", String((e && e.message) || e));
    }

    createWin();

    // 主窗口也是 screen-saver 层级，创建后会把加载页压住 —— 这里再提一次
    raiseBootWindow({ log: (...a) => console.log("[pet-main]", ...a) });
    createTray();
    try { globalShortcut.register("Alt+Space", () => { try { openConsole(); } catch (e) {} }); console.log("[pet-main] 快捷键 Alt+Space → 打开控制台"); } catch (e) { console.log("[pet-main] 注册快捷键失败", String(e)); }

    // 渲染层报告「模型加载完了」→ 关掉全屏加载页，显示桌宠
    try {
      ipcMain.on("pet:ready", () => {
        const slow = Number(process.env.PET_SLOW_BOOT || 0);
        closeBootWindow({ delayMs: slow > 0 ? slow * 1000 : 780, log: (...a) => console.log("[pet-main]", ...a) });
      });
    } catch (e) {
      console.log("[pet-main] pet:ready 监听失败", String((e && e.message) || e));
    }

    // 兜底：90 秒还没收到 pet:ready（模型坏了 / 磁盘慢），强关加载页
    setTimeout(() => {
      try { if (isBootOpen()) { forceCloseBootWindow(); console.log("[pet-main] 加载页超时兜底关闭"); } } catch {}
    }, Math.max(90000, Number(process.env.PET_SLOW_BOOT || 0) * 1000 + 60000));

    // ===== DSH 工作模式：把窗口挪到右下角，模型放大 + 下沉（露出上半身）=====
    // 只在 work 事件期间生效；prompt / done 都恢复原样。
    // 幂等：已经在工作模式里再调一次不会重复保存位置。
    // ===== 窗口平滑移动 =====
    // 直接 setBounds 是瞬移，视觉上很生硬。这里用 easeOutCubic 做 380ms 的补间：
    // 起步快、收尾慢，像被人轻轻推过去停住。
    const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

    const stopMoveAnim = () => {
      if (moveAnim) { clearTimeout(moveAnim.timer); moveAnim = null; }
    };

    const animateToBounds = (target, duration, easingName) => {
      stopMoveAnim();
      if (!win || win.isDestroyed()) return;
      const dl = normalizeDshLinkCfg(cfg.dshLink);
      const dur = Number(duration) > 0 ? Number(duration) : dl.moveMs;
      const easeFn = DSH_EASINGS[easingName || dl.easing] || DSH_EASINGS.easeInOutQuint;
      const from = win.getBounds();
      const t0 = Date.now();
      // 位置没变就不用动画
      if (from.x === target.x && from.y === target.y
        && from.width === target.width && from.height === target.height) return;
      void dur; void easeFn;

      const step = () => {
        if (!win || win.isDestroyed()) { moveAnim = null; return; }
        const elapsed = Date.now() - t0;
        const t = Math.min(1, elapsed / dur);
        const e = easeFn(t);
        try {
          win.setBounds({
            x: Math.round(from.x + (target.x - from.x) * e),
            y: Math.round(from.y + (target.y - from.y) * e),
            width: Math.round(from.width + (target.width - from.width) * e),
            height: Math.round(from.height + (target.height - from.height) * e),
          });
        } catch {}
        if (t < 1) {
          moveAnim = { timer: setTimeout(step, 16) };   // ≈60fps
        } else {
          moveAnim = null;
          // 收尾再精确设一次，避免取整误差累积
          try { win.setBounds(target); } catch {}
        }
      };

      moveAnim = { timer: setTimeout(step, 0) };
      console.log("[pet-main] 窗口平滑移动 →", JSON.stringify(target), "耗时", dur + "ms", "曲线", easingName || dl.easing);
    };

    // 预览：走一遍右下角再回来，用来试参数手感
    const previewDshMove = () => {
      try {
        if (!win || win.isDestroyed()) return;
        const dl = normalizeDshLinkCfg(cfg.dshLink);
        const b = win.getBounds();
        const wa = screen.getDisplayNearestPoint({ x: b.x, y: b.y }).workArea;
        const M = 16;
        const visibleH = Math.round(b.height * (dl.reveal / 100));
        const target = {
          x: wa.x + wa.width - b.width - M,
          y: wa.y + wa.height - visibleH - M,
          width: b.width,
          height: b.height,
        };
        const home = { x: b.x, y: b.y, width: b.width, height: b.height };
        console.log("[pet-main] 预览移动 · 时长", dl.moveMs + "ms", "曲线", dl.easing);
        animateToBounds(target, dl.moveMs, dl.easing);
        setTimeout(() => {
          try { if (win && !win.isDestroyed()) animateToBounds(home, dl.moveMs, dl.easing); } catch {}
        }, dl.moveMs + 450);
      } catch (e) { console.log("[pet-main] 预览失败", String(e)); }
    };
    ctx.previewDshMove = previewDshMove;

    const setWorkMode = (on) => {
      try {
        if (!win || win.isDestroyed()) return;

        // 幂等检查不能只看 workMode 标志 ——
        // 如果用户在工作模式期间把窗口拖走了，标志还是 true，
        // 下次再调 setWorkMode(true) 会直接 return，窗口就永远停在拖走的位置。
        // 所以 on=true 时要额外验证窗口是不是真的在右下角那片区域。
        if (on && workMode) {
          const cur = win.getBounds();
          const wa0 = screen.getDisplayNearestPoint({ x: cur.x, y: cur.y }).workArea;
          const dl0 = normalizeDshLinkCfg(cfg.dshLink);
          const vh0 = Math.round(cur.height * (dl0.reveal / 100));
          const expX = wa0.x + wa0.width - cur.width - 16;
          const expY = wa0.y + wa0.height - vh0 - 16;
          const near = Math.abs(cur.x - expX) <= 6 && Math.abs(cur.y - expY) <= 6;
          if (near) return;   // 真的已经在工作位置，跳过
          console.log("[pet-main] 工作模式 · 窗口被移走过，重新移回右下角", JSON.stringify(cur), "→", expX + "," + expY);
        } else if (!on && !workMode) {
          return;   // 本来就不在工作模式，退出也是空操作
        }

        if (on) {
          const b = win.getBounds();
          workSavedBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
          console.log("[pet-main] 工作模式 · 保存原位置", JSON.stringify(workSavedBounds));
          const wa = screen.getDisplayNearestPoint({ x: b.x, y: b.y }).workArea;
          const M = 16;   // 离屏幕边缘 16px

          // 窗口尺寸和模型尺寸都不变，纯靠移动 ——
          // 把窗口往下推，让下半部分跑到屏幕外，用「屏幕底边」当遮罩。
          // 露出比例 / 时长 / 缓动曲线都从 cfg.dshLink 读（右键菜单「DSH 联动」可改）。
          const dl = normalizeDshLinkCfg(cfg.dshLink);
          const visibleH = Math.round(b.height * (dl.reveal / 100));
          const target = {
            x: wa.x + wa.width - b.width - M,
            y: wa.y + wa.height - visibleH - M,   // 窗口底边超出屏幕，只露上部
            width: b.width,                        // ← 尺寸一点不动
            height: b.height,                      // ← 尺寸一点不动
          };
          console.log("[pet-main] 工作模式 · 纯移动（尺寸不变 " + b.width + "x" + b.height + "）",
                      "窗口顶 y=" + target.y, "屏幕内可见 " + visibleH + "px（" + dl.reveal + "%）",
                      JSON.stringify(target));
          // 平滑移过去，时长和曲线都从配置读
          animateToBounds(target, dl.moveMs, dl.easing);
          workMode = true;
          console.log("[pet-main] 工作模式 开 · 窗口移到右下角（底部出屏）");
        } else {
          workMode = false;
          console.log("[pet-main] 工作模式 · 准备还原到", JSON.stringify(workSavedBounds));
          if (workSavedBounds) {
            animateToBounds(workSavedBounds);
            setTimeout(() => {
              try { console.log("[pet-main] 工作模式 关 · 还原后实际", JSON.stringify(win.getBounds())); } catch {}
            }, 480);
          } else {
            console.log("[pet-main] 工作模式 关 · 没有保存的位置，不动窗口");
          }
        }

        // 通知渲染层改模型缩放与下沉
        try { sendCommand({ kind: "work-mode", on }); } catch {}
      } catch (e) {
        console.log("[pet-main] 工作模式切换失败", String(e));
      }
    };

    // DSH 联动：监听 9477，把 Agent 事件翻译成表情和动作
    try {
      _bridge = startBridge({
        sendCommand,
        log: (...a) => console.log("[pet-main]", ...a),
        isVisible: () => !!(win && !win.isDestroyed() && win.isVisible()),
        setWorkMode,
      });
      _bridge.start();
    } catch (e) {
      console.log("[pet-main] 联动桥启动失败", String(e));
    }

    // 电源状态 -> LOW 档
    try {
      onBattery = powerMonitor.isOnBatteryPower();
      powerMonitor.on("on-battery", () => { onBattery = true; applyFps("on-battery"); });
      powerMonitor.on("on-ac", () => { onBattery = false; applyFps("on-ac"); });
  try { powerMonitor.on("unlock-screen", () => { try { ctx.proactiveSay && ctx.proactiveSay("unlock"); } catch (e) {} }); powerMonitor.on("resume", () => { try { ctx.proactiveSay && ctx.proactiveSay("resume"); } catch (e) {} }); } catch (e) {}
  try { setInterval(function () { try { ctx.proactiveSay && ctx.proactiveSay("screen"); } catch (e) {} }, 5 * 60000); } catch (e) {}
      console.log("[pet-main] 电源：", onBattery ? "电池供电（LOW 档）" : "外接电源");
    } catch (e) { console.log("[pet-main] powerMonitor 不可用", String(e)); }
    fullscreenApp = detectFullscreen();

    // 调试：PET_SHOT=1 时启动 9 秒后截一张渲染缓冲存成 PNG。
    // 桌面截图（GDI CopyFromScreen）对 transparent:true 的 layered window 不可靠，
    // capturePage 直接读渲染结果，不受窗口合成影响。
    if (process.env.PET_SHOT === "1") {
      // 连拍模式：从第 8 秒开始每 1.2 秒一张，共 12 张，方便抓嘲讽动作的中间帧
      let shotN = 0;
      const shotDir = path.join(app.getPath("temp"), "pet-voice", "shots");
      try { fs.mkdirSync(shotDir, { recursive: true }); } catch {}
      setTimeout(() => {
        const t = setInterval(async () => {
          try {
            if (!win || win.isDestroyed()) { clearInterval(t); return; }
            shotN++;
            const img = await win.webContents.capturePage();
            const out = path.join(shotDir, "shot-" + String(shotN).padStart(2, "0") + ".png");
            fs.writeFileSync(out, img.toPNG());
            console.log("[pet-main] [shot] " + shotN, out, img.getSize().width + "x" + img.getSize().height);
            if (shotN >= 12) clearInterval(t);
          } catch (e) { console.log("[pet-main] [shot] 失败", String(e)); clearInterval(t); }
        }, 1200);
      }, 8000);
    }

    // ===== 菜单自检（诊断用）：只在 PET_DEBUG_MENU=1 时跑 =====
    // 之前无条件跑，结果自检会真的执行菜单 handler（包括「预览移动」），
    // 导致每次启动窗口自己跑到右下角再回来。
    if (process.env.PET_DEBUG_MENU === "1")
    // 用户反馈「菜单里好多功能点了没反应」，这里直接看 enabled 和 handler 有没有挂上。
    setTimeout(() => {
      try {
        const r = showHtmlMenu(100, 100);
        if (!r || !r.ok) {
          console.log("[pet-main] [诊断] 菜单树构建失败:", r && r.error);
          return;
        }
        const dump = (items, depth) => {
          for (const it of items) {
            if (!it) continue;
            if (it.type === "separator") continue;
            const pad = "  ".repeat(depth);
            const flag = it.enabled ? "✓" : "✗";
            const val = it.type === "slider" ? " = " + it.value + (it.unit || "") : "";
            console.log("[pet-main] [诊断] " + pad + flag + " " + it.label + val + (it.submenu ? " (" + it.submenu.length + " 子项)" : ""));
            if (it.submenu) dump(it.submenu, depth + 1);
          }
        };
        console.log("[pet-main] [诊断] ===== 菜单树 =====");
        dump(r.tree, 0);
        console.log("[pet-main] [诊断] handler 数量:", htmlMenuHandlers.size);
        console.log("[pet-main] [诊断] ===== 结束 =====");

        // 逐个执行无副作用的 handler，看谁会抛
        const SKIP = /退出|隐藏|重新加载|导入|打开|加入|清空|清除|关于|恢复默认|冻结|暂停|启动语音|检查语音|设置语音|试听|选择参考|预览/;
        const failed = [];
        let ran = 0;
        for (const [id, fn] of htmlMenuHandlers) {
          if (id.endsWith(":slide")) continue;
          const label = htmlMenuLabels.get(id) || "";
          if (SKIP.test(label)) continue;
          try { fn(); ran++; } catch (e) {
            failed.push({ label, error: String(e && e.message || e) });
          }
        }
        console.log("[pet-main] [诊断] ===== handler 执行测试 =====");
        console.log("[pet-main] [诊断] 执行", ran, "个，失败", failed.length, "个");
        for (const f of failed) console.log("[pet-main] [诊断] ✗", f.label, "→", f.error);
        console.log("[pet-main] [诊断] ===== 测试结束 =====");
      } catch (e) {
        console.log("[pet-main] [诊断] 异常:", String(e));
      }
    }, 6000);

    // 跨屏 / 改缩放 / 拔显示器：窗口位置要重新夹回工作区
    screen.on("display-metrics-changed", (_e, d, changed) => {
      correctPosition("metrics-changed(" + (changed || []).join(",") + ")");
      applyFps("display-metrics-changed");
    });
    screen.on("display-added", (_e, d) => correctPosition("display-added"));
    screen.on("display-removed", (_e, d) => correctPosition("display-removed"));

    console.log("[pet-main] ready · electron", process.versions.electron, "· dev", DEV,
                "· debug", debugOn(), "· 档位", ACTIVE_FPS + "/" + IDLE_FPS + "/" + LOW_FPS,
                "· IDLE_AFTER", IDLE_AFTER_MS + "ms");
  });

  // 有托盘常驻，窗口全关也不退出
  app.on("window-all-closed", () => {
    console.log("[pet-main] window-all-closed：托盘常驻，不退出（走托盘菜单退出）");
  });

  app.on("before-quit", () => {
    quitting = true;
    try { flushCfg(); } catch {}
    try { _bridge?.stop(); } catch {}
    if (win && !win.isDestroyed()) {
      // 工作模式退出时窗口在右下角，别把它当成用户选的位置存下来
      const b = workMode && workSavedBounds ? workSavedBounds : win.getBounds();
      // 位置合法性保护：窗口必须基本落在工作区内 ——
      // 出界的坐标是窗口移动过程中的中间值，写进去下次启动就会被夹到莫名其妙的地方。
      const wa = screen.getDisplayNearestPoint({ x: b.x, y: b.y }).workArea;
      const TOL = 40;   // 允许贴边溢出一点点（阴影/边框）
      const legal = b.x >= wa.x - TOL && b.y >= wa.y - TOL
        && b.x + b.width <= wa.x + wa.width + TOL
        && b.y + b.height <= wa.y + wa.height + TOL;
      if (legal) {
        cfg.x = b.x; cfg.y = b.y;   // 尺寸存逻辑值，不回写实际 bounds
        saveCfg();
        console.log("[pet-main] 退出存位置", JSON.stringify({ x: b.x, y: b.y }));
      } else {
        console.log("[pet-main] 退出位置越界，不写配置", JSON.stringify({ x: b.x, y: b.y }), "workArea", JSON.stringify(wa));
      }
      if (workMode) console.log("[pet-main] 退出时处于工作模式");
    }
  });
}

// =====================================================================================
// 首次运行引导接线（追加段；上面既有逻辑一行未动）
// 安装包按模型作者授权不含任何模型，首启模型库是空的 —— 不能白屏、不能静默退出。
// 三个入口收敛到 electron/firstrun.mjs 的同一套函数：
//   · 启动 → firstRun.startupGuard()
//   · 托盘「工具 ▸ 导入模型…」            → menu.mjs 调 ctx.importModel
//   · 右键「设置 ▸ 贴图规格 ▸ 导入模型…」 → menu.mjs 调同一个 ctx.importModel
// 所以这里把 module scope 的 importModel binding 指到 firstRun.importEntry：
// menu.mjs 一字未改，三条路径共用一个实现（日志里能看到是同一函数的入口行）。
// =====================================================================================
if (gotLock) {
  const firstrun = await import("./firstrun.mjs");
  const firstRun = firstrun.createFirstRun({
    getWin: () => win,
    getCfg: () => cfg,
    saveCfg,
    quitApp,
    log: (...a) => console.log("[pet-main]", ...a),
  });

  importModel = firstRun.importEntry;
  console.log("[pet-main] 首次运行引导已接线：importModel → firstrun.importEntry（启动/托盘/右键共用一套）");

  app.whenReady().then(() => {
    // 既有 whenReady 回调（建窗 + 托盘）先执行：.then 按注册顺序排队，这里一定在其后
    setTimeout(() => {
      firstRun.startupGuard().catch((e) => console.error("[firstrun] 启动引导异常", String(e)));
    }, 500);

    // 自动化探针：遍历真实菜单模板，等价点击每一处「导入模型…」，证明三条入口是同一套
    if (process.env.PET_MENU_PROBE === "1") {
      setTimeout(async () => {
        try {
          const hits = [];
          const walk = (items, trail) => {
            for (const it of items || []) {
              const t = trail ? trail + " ▸ " + it.label : it.label;
              if (it.label === "导入模型…" && typeof it.click === "function") hits.push({ trail: t, click: it.click });
              if (Array.isArray(it.submenu)) walk(it.submenu, t);
            }
          };
          walk(menuTemplate(), "");
          console.log("[pet-smoke] 菜单里的导入入口 " + hits.length + " 个 ▸ " + hits.map((h) => h.trail).join(" | "));
          for (const h of hits) {
            console.log("[pet-smoke] 等价点击（与真人点击同一个 click handler）▸ " + h.trail);
            try { h.click(); } catch (e) { console.error("[pet-smoke] 点击失败", String(e)); }
            await new Promise((r) => setTimeout(r, 1800));
          }
          await new Promise((r) => setTimeout(r, 800));
          console.log("[pet-smoke] 探针结束");
          if (process.env.PET_PROBE_EXIT !== "0") quitApp();
        } catch (e) {
          console.error("[pet-smoke] 菜单探针失败", String(e));
        }
      }, 2500);
    }
  });
}

// =====================================================================================
// 插件系统接线（追加段；上面既有逻辑一行未动）
// 插件在独立 utilityProcess 里跑（见 electron/plugin-host.mjs），主进程只当门房：
//   · 生命周期 load/start/stop/unload、权限白名单、10 秒停止超时都在宿主里
//   · 菜单只往后追加：包一层 menuTemplate，在末尾拼「插件 ▸」；托盘与右键读的是同一份
//   · 任何一个插件崩/死循环/停不下来，最多弄死它自己那个进程
// must 在 app ready 之后装：app.getPath("userData") 只有 ready 后才指向 %APPDATA%\大肥鱼桌宠
// =====================================================================================
if (gotLock) {
  app.whenReady().then(async () => {
    try {
      const { installPlugins } = await import("./ipc/plugins.mjs");
      const pluginSection = await installPlugins({
        ctx,
        log: (...a) => console.log("[pet-main]", ...a),
        getWin: () => win,
        getCfg: () => cfg,
        saveCfg,
        refreshTrayMenu: () => refreshTrayMenu(),
      });

      // 菜单末尾追加「插件 ▸」：只拼在最后，不动既有任何一项
      const baseMenuTemplate = menuTemplate;
      menuTemplate = () => {
        const tpl = baseMenuTemplate();
        try {
          const items = pluginSection.menuItems();
          if (items && items.length) {
            // 插在「退出」之前（之前 push 到末尾 → 菜单位置跑到退出后面）
            const q = tpl.findIndex((it) => it && it.label === "退出");
            const ins = q < 0 ? tpl.length : q;
            tpl.splice(ins, 0, { type: "separator" }, { label: "插件", submenu: items });
          }
        } catch (e) { console.error("[pet-main] 生成插件菜单失败", String(e)); }
        return tpl;
      };
      ctx.menuTemplate = menuTemplate;   // 右键菜单（ipc/window.mjs）读的是 ctx 上这个引用

      setTimeout(() => {
        pluginSection.boot()
          .then((r) => {
            console.log("[pet-main] 插件系统就绪 · 扫描", JSON.stringify(r && r.scan));
            if(process.argv.includes("--qq-panel")) openQQPanel();
          })
          .catch((e) => console.error("[pet-main] 插件系统启动失败", String(e)));
        refreshTrayMenu();
      }, 400);

      console.log("[pet-main] 插件系统已接线（托盘/右键「插件 ▸」可用）");
    } catch (e) {
      console.error("[pet-main] 插件系统装配失败（主程序继续跑）", String(e));
    }
  });
}

// =====================================================================================
// 全屏应用检测 → 自动隐藏（追加段；以上既有逻辑一行未动）
// 背景：窗口是 setAlwaysOnTop(true,'screen-saver')，会压在全屏游戏/全屏视频之上。
// 判定在 electron/fullscreen.mjs（koffi 调 shell32!SHQueryUserNotificationState + 前台窗口几何），
// 这里只负责「隐藏 / 恢复」这两件事，并且把开关接进托盘/右键菜单。
//   · 进入全屏：win.hide()（hide 事件里 applyFps()->null → 渲染进程停 ticker）+ 托盘菜单加状态行
//   · 退出全屏：位置回原位 + showInactive()（绝不抢焦点）+ 帧率档强制重发
//   · cfg.hideOnFullscreen = true 默认开；菜单「设置 ▸ 全屏时自动隐藏」可关
//   · koffi 装不上 / 加载失败：fullscreen.mjs 里禁功能并写日志，桌宠照常显示，不崩
// 自动化钩子（只影响本进程）：
//   PET_HIDE_ON_FULLSCREEN=0|1   覆盖 cfg 开关
//   PET_FS_MS=1200               轮询间隔
//   PET_FS_CONFIRM=2             几何判定要连续几次成立才动作
//   PET_FS_FAKE_STATE=<file>     用文件里的 {fullscreen:true|false} 顶替真实探测（验收隐藏/恢复链路）
// =====================================================================================
if (gotLock) {
  try {
    const fsLib = await import("./fullscreen.mjs");
    const fsLog = (...a) => console.log("[pet-fs]", ...a);

    // cfg 字段：hideOnFullscreen（默认开）。老 cfg 没有这一项 → 补上并落盘一次（放在 ready 后做，才能拿到 CFG_PATH）
    const ensureFsCfg = () => {
      if (typeof cfg.hideOnFullscreen !== "boolean") {
        cfg.hideOnFullscreen = true;
        saveCfg();
        fsLog("cfg.hideOnFullscreen 初始化为", cfg.hideOnFullscreen, "→", CFG_PATH);
      }
    };
    // 生效开关：cfg 为主，env 只做临时覆盖（自动化用，不写 cfg）
    const wantHide = () => {
      const env = process.env.PET_HIDE_ON_FULLSCREEN;
      if (env === "0") return false;
      if (env === "1") return true;
      return cfg.hideOnFullscreen !== false;
    };

    let fsHidden = false;        // 当前是否「因为全屏」而隐藏（托盘手动收起不算）
    let fsSavedBounds = null;    // 隐藏前的窗口 bounds
    let fsWatcher = null;
    let fsPendingHide = false;   // 全屏判定先到、窗口还没显示（ready-to-show 之前）→ 显示后立刻收
    let fsGuardWin = null;       // show 守卫挂在哪个窗口上（窗口被重建时换挂）

    // 桌宠自己的 HWND：前台窗口是它自己时不能算全屏
    const selfHwnd = () => {
      try {
        if (!win || win.isDestroyed()) return 0n;
        const b = win.getNativeWindowHandle();
        return b.length >= 8 ? b.readBigUInt64LE(0) : BigInt(b.readUInt32LE(0));
      } catch { return 0n; }
    };

    const doHide = (snap, why) => {
      fsSavedBounds = win.getBounds();
      fsHidden = true;
      fsPendingHide = false;
      fullscreenApp = true;          // 与既有帧率档联动（pickFps: fullscreen -> LOW）
      drag = null;                   // 别把拖动会话带进隐藏态
      win.hide();                    // hide 事件 → applyFps() 算出 null → 渲染进程 app.ticker.stop()
      fsLog("进入全屏 → 隐藏桌宠（" + why + "）· 判定", snap && snap.reason,
            "· 存档 bounds", JSON.stringify(fsSavedBounds), "· 托盘", tray ? "在" : "丢失（异常）");
      refreshTrayMenu();             // 托盘菜单补一条「已因全屏自动隐藏」
    };

    // 启动竞态：全屏判定可能早于 ready-to-show。那会儿 hide() 会被它的 showInactive() 又翻出来，
    // 所以先记 pending，等窗口第一次 show 时再收一次。用户自己从托盘点出来的 show 不受影响（pending 早已清掉）。
    const attachShowGuard = () => {
      if (!win || win.isDestroyed() || fsGuardWin === win) return;
      fsGuardWin = win;
      win.on("show", () => {
        if (!fsPendingHide) return;
        if (!fsWatcher || !fsWatcher.hidden()) { fsPendingHide = false; return; }
        fsLog("窗口刚被 showInactive 显示（ready-to-show）→ 仍处于全屏，重新收起");
        doHide(fsWatcher.last(), "late-show");
      });
    };

    const onFullscreenEnter = (snap) => {
      if (!win || win.isDestroyed()) return;
      if (!win.isVisible()) {
        fsPendingHide = true;
        attachShowGuard();
        fsLog("全屏判定成立，但窗口尚未显示（ready-to-show 之前）→ 标记待隐藏", "· 判定", snap && snap.reason);
        return;
      }
      doHide(snap, "enter");
    };

    const onFullscreenExit = (snap) => {
      const was = fsHidden;
      fsHidden = false;
      fullscreenApp = false;
      if (!was) return;
      if (!win || win.isDestroyed()) { refreshTrayMenu(); return; }
      // 只还原「位置」，不重设尺寸：Windows 无边框窗口 setBounds 会再吃一次 +1/+1 边框增量，
      // 反复隐藏/恢复会让窗口逐次变大（既有代码里 420->422->424 的同一个坑）。
      // 位置没变就别调 setPosition：隐藏窗口上任何一次 bounds 设置都会走一次 DIP 取整
      // （150% 缩放下 424px -> 283DIP -> 425px），反复隐藏/恢复会把窗口一点点撑大。
      try {
        if (fsSavedBounds) {
          const cur = win.getBounds();
          if (cur.x !== fsSavedBounds.x || cur.y !== fsSavedBounds.y) {
            win.setPosition(fsSavedBounds.x, fsSavedBounds.y);
            fsLog("位置回原位", fsSavedBounds.x + "," + fsSavedBounds.y, "（隐藏前", cur.x + "," + cur.y + "）");
          }
        }
      } catch (e) { fsLog("还原位置失败", String(e)); }
      correctPosition("fullscreen-exit");       // 游戏可能改过分辨率/DPI，夹回工作区
      win.showInactive();                      // 绝不抢焦点
      // 穿透状态与渲染侧对齐：镜像它最后上报的 hover（隐藏期间没变过），
      // lastPoll 失效 → 下一轮光标轮询立刻重新采样，真错了也会自己纠回来。
      ignoring = null;
      setIgnore(!hoverHit, "fullscreen-exit");
      lastPoll = { x: NaN, y: NaN };
      lastFps = null;                          // 强制重发档位，恢复原来的帧率
      applyFps("fullscreen-exit", true);
      touchInteraction();
      fsLog("退出全屏 → 恢复显示（showInactive，不抢焦点）· 判定", snap && snap.reason,
            "· bounds", JSON.stringify(win.getBounds()), "· 托盘", tray ? "在" : "丢失（异常）");
      refreshTrayMenu();
    };

    // 菜单：只在末尾追加，不改 menu.mjs 的结构。
    // 用包装 menuTemplate 的方式注入（托盘菜单 + 右键菜单共用同一份模板）
    const baseMenuTemplate = menuTemplate;
    const fsMenuTemplate = function () {
      const tpl = baseMenuTemplate();
      try {
        const settings = Array.isArray(tpl) ? tpl.find((it) => it && it.label === "设置") : null;
        if (settings && Array.isArray(settings.submenu)) {
          settings.submenu.push({ type: "separator" });
          settings.submenu.push({
            label: "全屏时自动隐藏",
            type: "checkbox",
            checked: wantHide(),
            click: () => {
              cfg.hideOnFullscreen = !(cfg.hideOnFullscreen !== false);
              saveCfg();
              fsLog("菜单：cfg.hideOnFullscreen ->", cfg.hideOnFullscreen);
              if (fsWatcher) fsWatcher.setEnabled(cfg.hideOnFullscreen !== false);
              if (!cfg.hideOnFullscreen) onFullscreenExit({ reason: "cfg-off" });
              else if (fsWatcher) fsWatcher.refresh();
              refreshTrayMenu();
            },
          });
        }
        // 全屏隐藏期间给一条状态提示（托盘和右键菜单都看得到）
        if (fsHidden) {
          tpl.push({ type: "separator" });
          tpl.push({ label: "已因全屏应用自动隐藏（退出全屏自动恢复）", enabled: false });
          fsLog("菜单：已加上「已因全屏应用自动隐藏」状态行（托盘菜单已刷新）");
        }
      } catch (e) {
        fsLog("菜单注入失败（菜单本身不受影响）", String(e));
      }
      return tpl;
    };
    menuTemplate = fsMenuTemplate;      // refreshTrayMenu / createTray 走这条绑定
    ctx.menuTemplate = fsMenuTemplate;  // ipc/window.mjs 的右键 menu.popup 走 ctx 这个属性

    // 全屏隐藏期间不接受「切回可交互」：渲染侧可能还在按旧的 hover 状态发 pet:hover，
    // 这时候放开穿透会让隐藏期间的状态错乱。恢复时由 onFullscreenExit 统一下发一次。
    const rawSetIgnore = ctx.setIgnore;
    ctx.setIgnore = (ignore, reason) => {
      if (fsHidden && !ignore) {
        fsLog("全屏隐藏中：忽略 setIgnore(false) ·", reason);
        return;
      }
      rawSetIgnore(ignore, reason);
    };

    app.whenReady().then(async () => {
      ensureFsCfg();
      try {
        fsWatcher = await fsLib.createFullscreenWatcher({
          log: fsLog,
          intervalMs: Number(process.env.PET_FS_MS || 1200),
          confirmTicks: Number(process.env.PET_FS_CONFIRM || 2),
          getSelfHwnd: selfHwnd,
          isEnabled: wantHide,
          onEnter: onFullscreenEnter,
          onExit: onFullscreenExit,
          probeFile: process.env.PET_FS_FAKE_STATE || null,
        });
        const loaded = await fsWatcher.load();
        if (loaded) fsWatcher.start();
        fsLog("全屏检测装配完成 · 开关", wantHide() ? "开" : "关", "·", JSON.stringify(fsWatcher.info()));
        refreshTrayMenu();

        // 菜单探针（自动化验收用，PET_FS_MENU_PROBE=1 才进）：走真实菜单模板，找到勾选项并点击一次
        if (process.env.PET_FS_MENU_PROBE === "1") {
          setTimeout(() => {
            try {
              const findItem = () => {
                const s = menuTemplate().find((it) => it && it.label === "设置");
                return s && Array.isArray(s.submenu) ? s.submenu.find((x) => x.label === "全屏时自动隐藏") : null;
              };
              const tpl0 = menuTemplate();
              const sub0 = (tpl0.find((x) => x && x.label === "设置") || {}).submenu || [];
              const it = sub0.find((x) => x.label === "全屏时自动隐藏") || null;
              fsLog("[菜单探针] 勾选项存在 =", !!it, "· type =", it && it.type, "· checked =", it && it.checked,
                    "· 位置 = 设置 ▸ 第", sub0.indexOf(it) + 1, "项 / 共", sub0.length, "项");
              if (it) it.click();
              fsLog("[菜单探针] 点一次后 · cfg.hideOnFullscreen =", cfg.hideOnFullscreen,
                    "· 菜单 checked =", (findItem() || {}).checked, "· 生效开关 =", wantHide());
              const it2 = findItem();
              if (it2) it2.click();
              fsLog("[菜单探针] 再点回来 · cfg.hideOnFullscreen =", cfg.hideOnFullscreen,
                    "· 菜单 checked =", (findItem() || {}).checked, "· 生效开关 =", wantHide());
            } catch (e) { fsLog("[菜单探针] 失败", String(e)); }
          }, 1500);
        }
      } catch (e) {
        console.error("[pet-fs] 启动失败（功能禁用，桌宠照常显示）", e);
      }
    });

    app.on("before-quit", () => { try { fsWatcher && fsWatcher.stop(); } catch {} });
  } catch (e) {
    console.error("[pet-fs] 装配失败（功能禁用，桌宠照常显示）", e);
  }
}

// =====================================================================================
// 摄像头面捕接线（追加段；以上既有逻辑一行未动）
// 功能全部在渲染进程：MediaPipe FaceLandmarker（本地 wasm + 本地 .task）+ getUserMedia。
// 主进程只做三件事：
//   1) 持有开关与灵敏度：cfg.faceTracking（默认 false）+ cfg.faceTrack
//   2) 「面捕 ▸」菜单：状态行 / 开关 / 检测帧率 / 三档灵敏度 / 重标定 / 诊断
//   3) 把渲染进程报回来的真实状态（运行中·无摄像头·无权限·被占用）显示到菜单，
//      首次进入错误态弹一次原生提示
// 隐私：画面帧一次都不进主进程；这里只转发「状态」这一行字。
// 打包：.task 与 wasm 走 vite 的 public/ → dist/models、dist/wasm，
//      electron-builder 的 files 已经包含 dist/**（只排除了 dist/assets/model*），无需改 yml。
// =====================================================================================
if (gotLock) {
  app.whenReady().then(async () => {
    try {
      const { registerFace } = await import("./ipc/face.mjs");
      const face = registerFace({
        log: (...a) => console.log("[pet-main]", ...a),
        getWin: () => win,
        getCfg: () => cfg,
        saveCfg,
        getCfgPath: () => CFG_PATH,
        refreshMenu: () => refreshTrayMenu(),
      });

      // 菜单注入：「面捕 ▸」插在「设置」之前（托盘与右键读同一份模板）
      const baseFaceTemplate = menuTemplate;
      menuTemplate = () => {
        const tpl = baseFaceTemplate();
        try {
          const at = Array.isArray(tpl) ? tpl.findIndex((it) => it && it.label === "设置") : -1;
          tpl.splice(at < 0 ? tpl.length : at, 0, { label: "面捕", submenu: face.menu() });
        } catch (e) { console.error("[pet-main] 面捕菜单注入失败", String(e)); }
        return tpl;
      };
      ctx.menuTemplate = menuTemplate;
      refreshTrayMenu();
      console.log("[pet-main] 面捕已接线 · cfg.faceTracking =", !!cfg.faceTracking, "（默认 false）· cfg.faceTrack =", JSON.stringify(cfg.faceTrack));
    } catch (e) {
      console.error("[pet-main] 面捕装配失败（桌宠照常跑）", String(e));
    }
  });
}


// =====================================================================================
// DSH 联动自检：把 dafeiyu-bridge 插件装进 ~/.dsh
// =====================================================================================
// 为什么需要自动装：
//   DSH 的事件（用户发消息 / 干活中 / 结束）只有插件能感知。桌宠侧的文件轮询
//   只能读 .dshw-turn.json 的 mtime，那个文件里只有 {seq, updatedAt}，
//   拿不到动作类型 —— 所以只能发出「开头」和「结尾」两句，中间那句永远缺失。
//
// 为什么不能直接写 dependencies:
//   "@local/dafeiyu-bridge": "file:../../plugins/dafeiyu-bridge" 需要先 npm install
//   解析，没装就直接写会让人 DSH 加载插件失败、整个 PTC runtime 崩掉（踩过）。
//   所以改成：先把插件复制到 profiles/web/node_modules/@local/，只往 bundles 加一行。
//
// 安全措施：
//   1) 写 package.json 前先备份成 .bak-dshbridge
//   2) 写完立刻 JSON.parse 自己的输出，不合法就不落盘
//   3) 全程 try/catch，失败只记日志，绝不阻塞桌宠启动
async function ensureDshBridge() {
  const log = (...a) => console.log("[pet-main] [dsh]", ...a);
  try {
    const home = os.homedir();
    const dshHome = path.join(home, ".dsh");
    if (!fs.existsSync(dshHome)) { log("没装 DSH，跳过"); return; }

    const plugSrc = path.join(process.resourcesPath || "", "dsh-plugin");
    if (!fs.existsSync(plugSrc)) { log("安装包里没有 dsh-plugin，跳过"); return; }

    const webDir = path.join(dshHome, "profiles", "web");
    if (!fs.existsSync(webDir)) { log("没有 profiles/web，跳过"); return; }

    // ① 复制插件到 node_modules（跳过 npm install）
    const plugDest = path.join(webDir, "node_modules", "@local", "dafeiyu-bridge");
    const files = ["index.js", "package.json", "cordis.patch.yml"];
    let installed = false;
    for (const f of files) {
      const s = path.join(plugSrc, f);
      if (!fs.existsSync(s)) continue;
      const d = path.join(plugDest, f);
      const needCopy = !fs.existsSync(d)
        || fs.readFileSync(s).length !== fs.readFileSync(d).length;
      if (needCopy) {
        fs.mkdirSync(plugDest, { recursive: true });
        fs.copyFileSync(s, d);
        installed = true;
        log("装入插件文件", f);
      }
    }

    // ② 只在 bundles 加一行，不碰 dependencies
    const prof = path.join(webDir, "package.json");
    if (!fs.existsSync(prof)) { log("没有 profiles/web/package.json，跳过"); return; }

    const raw = fs.readFileSync(prof, "utf8");
    let j;
    try { j = JSON.parse(raw); } catch (e) {
      log("profile JSON 解析失败，不动它:", String(e)); return;
    }

    if (!j.dsh) j.dsh = {};
    if (!j.dsh.profile) j.dsh.profile = {};
    if (!Array.isArray(j.dsh.profile.bundles)) j.dsh.profile.bundles = [];

    let needRestart = installed;
    if (!j.dsh.profile.bundles.includes("@local/dafeiyu-bridge")) {
      j.dsh.profile.bundles.push("@local/dafeiyu-bridge");
      needRestart = true;
      log("bundles 加了 @local/dafeiyu-bridge");
    }

    if (needRestart) {
      const out = JSON.stringify(j, null, 2) + "\n";
      // ③ 写完自己校验一遍，不合法就不落盘
      try { JSON.parse(out); } catch (e) {
        log("生成的 JSON 不合法，放弃写入:", String(e)); return;
      }
      fs.writeFileSync(prof + ".bak-dshbridge", raw);
      fs.writeFileSync(prof, out);
      log("已写入 profile（备份 .bak-dshbridge）");

      // ④ 提示用户重启一次 DSH
      try {
        if (Notification && Notification.isSupported()) {
          new Notification({
            title: "大肥鱼桌宠",
            body: "已配置 DSH 联动，重启一次 DSH 后桌面动作才会同步",
            silent: true,
          }).show();
        }
      } catch {}
    } else {
      log("DSH 联动已就绪，无需改动");
    }
  } catch (e) {
    log("自检失败（不影响桌宠）:", String(e));
  }
}

// 桌宠 ready 之后跑一次，不阻塞启动
app.whenReady().then(() => {
  setTimeout(() => { void ensureDshBridge(); }, 3000);
});
