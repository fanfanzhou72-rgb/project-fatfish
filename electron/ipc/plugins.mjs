// IPC · 插件域：把 electron/plugin-host.mjs 那套宿主接到主进程上
//
// 职责（就三件）：
//   1. 把 5 个权限落到真实动作上：notify / readState / sendEmotion / say / config
//   2. 给托盘 + 右键菜单提供「插件 ▸」子菜单（只往末尾追加，不动既有菜单项）
//   3. 开一组 plugins:* IPC，给渲染进程 / 自动化验收用
//
// 插件本体不在这里：它们在各自的 utilityProcess 里跑，这里只是宿主侧的门房。

import { ipcMain, app, Notification, shell, dialog, net } from "electron";
import path from "node:path";
import fs from "node:fs";
import { makeRuntime } from "../qq-runtime.mjs";
import { loginImage } from "../qq-qr.mjs";
import os from "node:os";
import { fileURLToPath } from "node:url";

import { createPluginHost, PERMISSION_NAMES, PERMISSIONS } from "../plugin-host.mjs";
import * as modelsLib from "../models.mjs";
import { normalizeFace } from "../menu.mjs";
import { normalizePhysics } from "./physics.mjs";
import { makeHooks as makeScreenHooks } from "./screen.mjs";
import { makeCameraHooks } from "./camera.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const REGISTERED = { value: false };
const MAX_CONFIG_BYTES = 64 * 1024;

const err = (code, message) => Object.assign(new Error(message), { code });

// 插件注册的菜单项：pluginId -> [{id,label}]
const MENU_ITEMS = new Map();

// ---------------------------------------------------------------- 事件源

/** 渲染进程发来的事件 → 分发给订阅了的插件 */
function installEventBridge({ getHost, log }) {
  ipcMain.on("pet:event", (_e, kind, payload) => {
    const host = getHost && getHost();
    if (!host || !host.fireEvent) return;
    const n = host.fireEvent(String(kind || ""), payload || {});
    log("[plugins]", "事件 " + kind + " → " + n + " 个插件");   // n=0 也打，便于排查订阅没生效
  });
}

// ---------------------------------------------------------------- 权限落地

/** setParam：直接往渲染进程写一个模型参数（走 pet:command 的 param 分支） */
function makeSetParam({ getWin, log }) {
  return async ({ id, value }) => {
    const w = getWin && getWin();
    if (!w || w.isDestroyed()) throw err("ENOWIN", "窗口不在，写不了参数");
    w.webContents.send("pet:command", { kind: "param", id, value });
    log("[plugins]", "setParam", id, value);
    return { ok: true, id, value };
  };
}

/** window：直接操作 BrowserWindow */
function makeWindowControl({ getWin, log, setScaleImpl }) {
  return async ({ action, arg }) => {
    const w = getWin && getWin();
    if (!w || w.isDestroyed()) throw err("ENOWIN", "窗口不在");
    switch (action) {
      case "moveTo": {
        const x = Math.round(Number(arg && arg.x) || 0);
        const y = Math.round(Number(arg && arg.y) || 0);
        const b = w.getBounds();
        w.setBounds({ x, y, width: b.width, height: b.height });
        return { ok: true, x, y };
      }
      case "resize": {
        const scale = Math.min(3, Math.max(0.4, Number(arg && arg.scale) || 1));
        if (typeof setScaleImpl === "function") { setScaleImpl(scale); return { ok: true, scale }; }
        return { ok: false, error: "缩放接口未接（主进程没传 setScale）" };
      }
      case "hide": w.hide(); return { ok: true, visible: false };
      case "show": w.show(); w.setAlwaysOnTop(true, "screen-saver"); return { ok: true, visible: true };
      case "setAlwaysOnTop": {
        const on = !!(arg && arg.on);
        w.setAlwaysOnTop(on, on ? "screen-saver" : "normal");
        return { ok: true, alwaysOnTop: on };
      }
      case "setOpacity": {
        const v = Math.min(1, Math.max(0.2, Number(arg && arg.value) || 1));
        w.setOpacity(v);
        return { ok: true, opacity: v };
      }
      case "getBounds": return { ok: true, ...w.getBounds() };
      default: throw err("EARGS", "未知窗口动作：" + action);
    }
  };
}

/** model：读模型信息（渲染进程答） */
function makeModelInfo({ getWin, log }) {
  const ask = (kind) => new Promise((resolve) => {
    const w = getWin && getWin();
    if (!w || w.isDestroyed()) return resolve({ ok: false, error: "窗口不在" });
    const timer = setTimeout(() => { try { ipcMain.removeListener("plugins:model-answer", onAns); } catch {} resolve({ ok: false, error: "渲染进程没回应" }); }, 2500);
    const onAns = (_e, payload) => {
      if (!payload || payload.kind !== kind) return;
      clearTimeout(timer);
      ipcMain.removeListener("plugins:model-answer", onAns);
      resolve({ ok: true, kind, data: payload.data });
    };
    ipcMain.on("plugins:model-answer", onAns);
    w.webContents.send("plugins:model-query", { kind });
  });
  return {
    listParams: () => ask("params"),
    listMotions: () => ask("motions"),
    listExpressions: () => ask("expressions"),
  };
}

/** menu：插件注册菜单项（落到「插件 ▸ <name>」子菜单） */
function makeRegisterMenu({ log, getHost }) {
  return async (pluginId, items) => {
    MENU_ITEMS.set(pluginId, items);
    log("[plugins]", "菜单项已登记", pluginId, JSON.stringify(items.map((i) => i.label)));
    return { ok: true };
  };
}

/** chat：往对话里注入一条用户消息并触发 AI */
function makeChat({ getWin, log }) {
  let seq = 0;
  return async ({ text, image, images }) => {
    const w = getWin && getWin();
    if (!w || w.isDestroyed()) throw err("ENOWIN", "窗口不在");
    // 每次注入带一个唯一 id → 插件可以按 id 精确等到「自己这条」的 chat 事件（防串台）
    const id = "pp-" + Date.now().toString(36) + "-" + (++seq).toString(36) + "-" + Math.random().toString(36).slice(2, 6);
    w.webContents.send("plugins:chat", { text, id, image: image || "", images: Array.isArray(images) ? images : [] });
    log("[plugins]", "chat 注入", text.slice(0, 40), "id=" + id);
    return { ok: true, id };
  };
}

/** playMotion：播自带动作（走 pet:command 的 gesture 分支） */
function makePlayMotion({ getWin, log }) {
  const ALLOWED = new Set(["raise", "finger", "weed", "takeOff"]);
  return async ({ name }) => {
    const key = String(name || "");
    if (!ALLOWED.has(key)) throw err("EARGS", "未知动作：" + key + "（可用：raise/finger/weed/takeOff）");
    const w = getWin && getWin();
    if (!w || w.isDestroyed()) throw err("ENOWIN", "窗口不在，播不了动作");
    w.webContents.send("pet:command", { kind: "motion", name: key });
    log("[plugins]", "playMotion", key);
    return { ok: true, name: key };
  };
}

/** notify：走 Electron Notification。Windows 上没 AppUserModelId 通知不弹，所以开发态补一个。 */
function makeNotify(log) {
  return async ({ title, body, silent }) => {
    if (!Notification.isSupported()) throw err("ENOTIFY", "当前系统/会话不支持系统通知");
    const n = new Notification({ title: title || "Project Fatfish", body: body || "", silent: !!silent });
    // show = 系统真的把它显示出来了（跟「调了 show()」区分开，验收看这一行）
    n.on("show", () => log("[plugins]", "通知已在系统层显示：" + (title || "") + " · " + (body || "")));
    n.on("failed", (_e, e) => log("[plugins]", "通知投递失败", String(e)));
    n.show();
    return { ok: true, title, body };
  };
}

/** readState：只读，不改任何状态；读的是主进程里的唯一真源（cfg + models 解析结果） */
function makeReadState({ getCfg, saveCfg, getWin, log }) {
  return () => {
    const cfg = getCfg() || {};
    let active = null;
    try {
      active = modelsLib.resolveActive(cfg, saveCfg, (...a) => log("[plugins]", ...a));
    } catch (e) {
      log("[plugins]", "readState 解析模型失败", String(e));
    }
    const win = getWin && getWin();
    let winInfo = null;
    try {
      if (win && !win.isDestroyed()) {
        const b = win.getBounds();
        winInfo = { visible: win.isVisible(), x: b.x, y: b.y, width: b.width, height: b.height };
      }
    } catch { winInfo = null; }
    return {
      ts: Date.now(),
      model: active
        ? {
            id: active.id,
            label: active.label,
            dir: active.dir,
            entry: active.entry,
            textures: (active.textures || []).map((t) => t.w + "x" + t.h),
            fallback: !!active.fallback,
          }
        : null,
      face: normalizeFace(cfg.face),
      physics: normalizePhysics(cfg.physics),
      window: winInfo,
    };
  };
}

/** sendEmotion：走既有的 pet:command 通道（src/pet/commands.ts 的 case "emotion"），不新增渲染侧代码 */
function makeSendEmotion({ getWin, log }) {
  return ({ tag, intensity }) => {
    const win = getWin && getWin();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) throw err("ENOWIN", "桌宠窗口不在（渲染进程没起来）");
    win.webContents.send("pet:command", { kind: "emotion", name: tag });
    log("[plugins]", "sendEmotion", tag, intensity);
    return { ok: true, tag, intensity };
  };
}

/**
 * say：聊天窗口是渲染进程里的一层浮层（src/ai/chat.ts，挂在 window.__petChat）。
 * 没有「外部往里推一条」的 IPC，所以这里用 executeJavaScript 走它自己的 DOM + open()：
 *   · 优先 window.__petChat.open()（这条会把窗口切回可交互，跟用户手动打开一样）
 *   · 面板/消息流不在就返回结构化错误，不抛到渲染进程里
 */
/** 直接在渲染进程里调气泡，带停留毫秒。比走 pet:command 链路可靠。 */
function bubbleScript(text, ms) {
  const lit = JSON.stringify(String(text));
  const m = Math.max(0, Math.round(Number(ms) || 0));
  return "(() => {" +
    "  try {" +
    "    const b = window.__petBubble;" +
    "    if (!b || typeof b.show !== 'function') return { ok: false, error: '气泡模块不在' };" +
    "    b.show(" + lit + ", " + m + ");" +
    "    return { ok: true, ms: " + m + " };" +
    "  } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }" +
    "})()";
}

/**
 * 往聊天界面推一句话。
 *
 * 优先用 #pet-dialog（双击她时弹的那个小的、人物下方的透明对话框）——
 * 之前这里走的是 #pet-chat（占满窗口的旧面板），结果：她说话弹旧面板，你双击弹新对话框，
 * 两个窗口并排。现在统一到新的，旧面板只在拿不到 __petDialog 时兜底。
 */
function sayScript(text) {
  const lit = JSON.stringify(String(text));
  return "(() => {" +
    "  const t = " + lit + ";" +
    // ---- 首选：新对话框 ----
    "  try {" +
    "    const dlg = window.__petDialog;" +
    "    if (dlg && typeof dlg.system === 'function') {" +
    "      if (typeof dlg.open === 'function') dlg.open();" +
    "      dlg.system(t);" +
    "      return { ok: true, length: t.length, via: 'dialog' };" +
    "    }" +
    "  } catch (e) {}" +
    // ---- 兜底：旧面板 ----
    "  const root = document.getElementById('pet-chat');" +
    "  if (!root) return { ok: false, error: '聊天面板不在' };" +
    "  const list = root.querySelector('.pc-list');" +
    "  if (!list) return { ok: false, error: '聊天消息流（.pc-list）没找到' };" +
    "  const mk = (cls, txt) => { const d = document.createElement('div'); d.className = cls; if (txt != null) d.textContent = txt; return d; };" +
    "  const row = mk('pc-row');" +
    "  const dot = mk('pc-dot', '插');" +
    "  const body = mk('pc-body');" +
    "  const bub = mk('pc-bub', t);" +
    "  const meta = mk('pc-meta', new Date().toTimeString().slice(0, 5));" +
    "  body.append(bub, meta);" +
    "  row.append(dot, body);" +
    "  list.appendChild(row);" +
    "  try {" +
    "    const api = window.__petChat;" +
    "    if (api && typeof api.open === 'function') api.open();" +
    "    else root.classList.add('pc-open');" +
    "  } catch (e) { root.classList.add('pc-open'); }" +
    "  list.scrollTop = list.scrollHeight;" +
    "  return { ok: true, length: t.length, via: 'chat' };" +
    "})()";
}

function makeSay({ getWin, log }) {
  return async ({ text }) => {
    const win = getWin && getWin();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) throw err("ENOWIN", "桌宠窗口不在（渲染进程没起来）");

    // 先弹气泡：这是「突然凑过来说一句话」的观感，比开聊天面板轻
    // 气泡停留 40 秒：插件的话比普通台词长，且用户可能不在键盘前
    // 双路：IPC 命令（带 TTS）+ 直接 executeJavaScript 调 __petBubble（确保一定显示）
    try { win.webContents.send("pet:command", { kind: "say", text, ms: 40000 }); } catch (e) { log("[plugins]", "say 命令失败", String(e)); }
    try {
      const br = await win.webContents.executeJavaScript(bubbleScript(text, 40000), true);
      log("[plugins]", "气泡 " + (br && br.ok ? "OK(40s)" : "失败:" + ((br && br.error) || "?")));
    } catch (e) { log("[plugins]", "气泡调用异常", String(e)); }

    let r;
    try {
      r = await win.webContents.executeJavaScript(sayScript(text), true);
    } catch (e) {
      throw err("ESAY", "往聊天窗口推话失败：" + String(e && e.message ? e.message : e));
    }
    if (!r || r.ok !== true) throw err("ESAY", (r && r.error) || "聊天窗口没接住这条");
    log("[plugins]", "say ->", text.slice(0, 60));
    return { ok: true, length: text.length };
  };
}

/** config：每个插件一段自己的配置，落在 %APPDATA%\大肥鱼桌宠\plugin-config.json 的 [id] 上 */
function makeConfig(log) {
  const file = () => path.join(app.getPath("userData"), "plugin-config.json");
  const readAll = (strict = false) => {
    try {
      const j = JSON.parse(fs.readFileSync(file(), "utf8").replace(/^\uFEFF/, ""));
      if (!j || typeof j !== "object" || Array.isArray(j)) throw Error("配置格式错误");
      return j;
    } catch (e) {
      if (strict && e.code !== "ENOENT") throw Error("插件配置读取失败，已保留原文件");
      return {};
    }
  };
  const writeAll = (o) => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    const tmp = file() + ".tmp-" + process.pid;
    try {
      fs.writeFileSync(tmp, JSON.stringify(o, null, 2), {encoding:"utf8", flush:true});
      fs.renameSync(tmp, file());
    } finally { try { fs.unlinkSync(tmp); } catch {} }
  };
  return {
    file,
    get: (id) => {
      const all = readAll();
      return all[id] && typeof all[id] === "object" ? all[id] : {};
    },
    set: (id, patch) => {
      const all = readAll(true);
      if (id === "qq-bridge" && patch.port != null && (!Number.isInteger(Number(patch.port)) || Number(patch.port)<1 || Number(patch.port)>65535)) throw Error("端口无效");
      const cur = all[id] && typeof all[id] === "object" ? all[id] : {};
      const next = { ...cur, ...patch };
      delete next.__proto__;
      const J = JSON.stringify(next);
      if (J && J.length > MAX_CONFIG_BYTES) throw err("ETOOBIG", "配置超过 " + MAX_CONFIG_BYTES + " 字节");
      all[id] = next;
      writeAll(all);
      log("[plugins]", "配置落盘", id);
      return next;
    },
  };
}

// ---------------------------------------------------------------- 装配

/**
 * @param {object} opts
 * @param {object} opts.ctx        main.js 里那个 IPC 用的 ctx（这里只用 getWin/getCfg/saveCfg）
 * @param {Function} opts.log
 * @param {Function} opts.refreshTrayMenu  重建托盘菜单
 */
export async function installPlugins(opts = {}) {
  const { ctx, log = () => {}, refreshTrayMenu = () => {} } = opts;
  const getWin = opts.getWin || (ctx && ctx.getWin) || (() => null);
  const getCfg = opts.getCfg || (ctx && ctx.getCfg) || (() => ({}));
  const saveCfg = opts.saveCfg || (ctx && ctx.saveCfg) || (() => {});

  const userData = app.getPath("userData");
  const userPluginsDir = path.join(userData, "plugins");
  const exampleDir = path.join(ROOT, "plugins");

  // 开发态补 AppUserModelId，否则 Windows 上通知不弹（打包后 electron-builder 会按 appId 设好）
  if (!app.isPackaged) {
    try { app.setAppUserModelId("com.xiaoxiaren.dafeiyupet"); } catch (e) { log("[plugins]", "setAppUserModelId 失败", String(e)); }
  }

  const conf = makeConfig(log);
  const localBundle = path.join(app.isPackaged ? process.resourcesPath : path.join(ROOT,"vendor"), "NapCat.Windows.Node-4.18.42.zip");
  const runtime=makeRuntime(userData,(url,options)=>url.includes("/XingYunStar/")
    ? fetch(url,options) : net.fetch(url,{...options,credentials:"omit"}),localBundle);
  app.once("before-quit",runtime.stop);
  app.once("will-quit",runtime.stop);
  app.once("quit",runtime.stop);
  process.once("exit",runtime.stop);
  // 渲染进程的事件源（click / chat / motion）→ 分发给订阅的插件
  installEventBridge({ getHost: () => host, log });

  const onChange = () => {
    try {
      const win = getWin();
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send("plugins:change", { plugins: host.list(), ts: Date.now() });
      }
    } catch {}
    try { refreshTrayMenu(); } catch {}
  };

  const host = createPluginHost({
    userDataDir: userData,
    qqRoot: runtime.root,
    pluginDirs: [userPluginsDir, exampleDir],
    includeUnderscore: process.env.PET_PLUGINS_ALL === "1",
    onlyIds: String(process.env.PET_PLUGINS_ONLY || "").split(",").map((s) => s.trim()).filter(Boolean),
    log: (tag, ...a) => log(tag, ...a),
    hooks: {
      notify: makeNotify(log),
      readState: makeReadState({ getCfg, saveCfg, getWin, log }),
      sendEmotion: makeSendEmotion({ getWin, log }),
      say: makeSay({ getWin, log }),
    windowControl: makeWindowControl({ getWin, log, setScaleImpl: ctx.setScale }),
    ...makeModelInfo({ getWin, log }),
    registerMenu: makeRegisterMenu({ log }),
    chat: makeChat({ getWin, log }),
    setParam: makeSetParam({ getWin, log }),
    playMotion: makePlayMotion({ getWin, log }),
      // 屏幕截取 + 鼠标控制（electron/ipc/screen.mjs）
      ...makeScreenHooks({ log }),
      // 摄像头拍照（electron/ipc/camera.mjs）—— 隐藏窗口 + getUserMedia
      ...makeCameraHooks({ log }),
      prepareQQ: async dir => {
        if(path.resolve(dir)!==path.join(exampleDir,"qq-bridge"))throw Error("请使用随桌宠安装的 QQ 插件");
        return runtime.prepare();
      },
      configGet: (id) => conf.get(id),
      configSet: (id, patch) => conf.set(id, patch),
      onChange,
      refreshMenu: onChange,
      // ---- 语音制作器对接口（voice 权限）----
      voiceLines: async () => { const w = getWin(); if (!w || w.isDestroyed()) return []; try { return await w.webContents.executeJavaScript("(window.__petLines || [])"); } catch (e) { return []; } },
      voiceDir: () => { const cands = [path.join(process.resourcesPath || "", "voice", "lines"), path.join(app.getAppPath(), "..", "voice", "lines"), path.join(app.getAppPath(), "build", "voice", "lines")]; for (const d of cands) if (d && fs.existsSync(d)) return d; return ""; },
      voiceReload: async () => { const w = getWin(); if (!w || w.isDestroyed()) return false; try { return !!(await w.webContents.executeJavaScript("(window.__petVoiceReload && window.__petVoiceReload(), true)")); } catch (e) { return false; } },
      openPath: (p) => { if (p) shell.openPath(p).catch(() => {}); },
    },
  });

  // ---- IPC ----
  if (!REGISTERED.value) {
    REGISTERED.value = true;
    const wrap = (fn) => async (...args) => {
      try { return await fn(...args); }
      catch (e) { log("[plugins]", "IPC 失败", String(e)); return { ok: false, error: String(e && e.message ? e.message : e) }; }
    };

    ipcMain.handle("plugins:list", wrap(async () => ({
      ok: true,
      pluginsDir: userPluginsDir,
      exampleDir,
      logFile: host.logFile,
      configFile: conf.file(),
      permissions: PERMISSION_NAMES.map((k) => ({ name: k, desc: PERMISSIONS[k] })),
      plugins: host.list(),
    })));

    ipcMain.handle("plugins:enable", wrap(async (_e, id) => {
      const r = await host.enable(String(id));
      log("[plugins]", "启用", id, r.ok ? "OK" : "失败:" + r.error);
      return { ...r, plugins: host.list() };
    }));

    ipcMain.handle("plugins:disable", wrap(async (_e, id) => {
      const r = await host.disable(String(id));
      log("[plugins]", "停用", id, r.ok ? "OK" : "失败:" + r.error);
      return { ...r, plugins: host.list() };
    }));

    ipcMain.handle("plugins:rescan", wrap(async () => {
      const r = await host.rescan();
      return { ok: true, started: r.started, plugins: host.list() };
    }));

    // ---- 拖拽安装插件：zip 或文件夹 → 解到 userPluginsDir/<id> → rescan → enable ----
    ipcMain.handle("plugins:install", wrap(async (_e, filePath) => {
      const fp = String(filePath || "").trim();
      if (!fp || !fs.existsSync(fp)) return { ok: false, error: "找不到文件：" + fp };
      let srcDir = "";
      let tmpDir = "";
      try {
        const stt = fs.statSync(fp);
        if (stt.isDirectory()) {
          srcDir = fp;
        } else {
          tmpDir = path.join(os.tmpdir(), "pf-plugin-" + Date.now() + "-" + Math.floor(Math.random() * 1e6));
          fs.mkdirSync(tmpDir, { recursive: true });
          const unzipper = await import("unzipper");
          const zipDir = await unzipper.Open.file(fp);
          // 先只看目录：没有 manifest.json 就不是插件包 → 直接返回，不解压（模型 zip 很大）
          if (!zipDir.files.some((e) => /(^|[\\/])manifest\.json$/i.test(String(e.path || "")))) {
            return { ok: false, notPlugin: true, error: "不是插件包（没有 manifest.json）" };
          }
          for (const entry of zipDir.files) {
            let name = entry.path;
            const pb = entry.pathBuffer || (entry.props && entry.props.pathBuffer);
            const isUni = entry.isUnicode !== undefined ? entry.isUnicode : (entry.props && entry.props.isUnicode);
            if (pb && !isUni) { try { const gbk = new TextDecoder("gbk").decode(pb); if (gbk.indexOf("\uFFFD") < 0 && gbk !== name) name = gbk; } catch (e) {} }
            const out = path.join(tmpDir, name);
            if (out !== tmpDir && !out.startsWith(tmpDir + path.sep)) continue;
            if (entry.type === "Directory") { try { fs.mkdirSync(out, { recursive: true }); } catch (e) {} continue; }
            try { fs.mkdirSync(path.dirname(out), { recursive: true }); } catch (e) {}
            await new Promise((res) => { let d = false; const fin = () => { if (d) return; d = true; res(); }; try { entry.stream().pipe(fs.createWriteStream(out)).on("finish", fin).on("error", fin); } catch (e) { fin(); } });
          }
          if (fs.existsSync(path.join(tmpDir, "manifest.json"))) srcDir = tmpDir;
          else {
            for (const sx of fs.readdirSync(tmpDir, { withFileTypes: true })) {
              if (sx.isDirectory() && fs.existsSync(path.join(tmpDir, sx.name, "manifest.json"))) { srcDir = path.join(tmpDir, sx.name); break; }
            }
          }
        }
        if (!srcDir || !fs.existsSync(path.join(srcDir, "manifest.json"))) return { ok: false, error: "没找到 manifest.json（这不是插件包？）" };
        let mf = null;
        try { mf = JSON.parse(fs.readFileSync(path.join(srcDir, "manifest.json"), "utf8")); } catch (e) { return { ok: false, error: "manifest.json 不是合法 JSON" }; }
        const id = String((mf && mf.id) || "").trim();
        if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) return { ok: false, error: "manifest.id 不合法：" + id };
        const dest = path.join(userPluginsDir, id);
        try { fs.rmSync(dest, { recursive: true, force: true }); } catch (e) {}
        fs.mkdirSync(userPluginsDir, { recursive: true });
        fs.cpSync(srcDir, dest, { recursive: true });
        await host.rescan();
        let en = { ok: false };
        try { en = await host.enable(id); } catch (e) {}
        log("[plugins]", "拖拽安装", id, "→", dest, en && en.ok ? "已启用" : "（未启用）");
        return { ok: true, id, name: String(mf.name || id), dir: dest, enabled: !!(en && en.ok) };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      } finally {
        if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {} }
      }
    }));

    // 菜单预览：调试/验收用，看的跟托盘里那一份是同一个 host.menuItems()
    ipcMain.handle("plugins:menu-preview", wrap(async () => ({
      ok: true,
      items: host.menuItems().map((it) => (it.type === "separator" ? "---" : it.label)),
    })));

    ipcMain.handle("plugins:config-get", wrap(async (_e, id) => ({ ok: true, config: conf.get(String(id)) })));

    ipcMain.handle("plugins:config-set", wrap(async (_e, id, patch) => ({
      ok: true, config: conf.set(String(id), patch || {}),
    })));

    // 读插件日志尾部（QQ 面板等 UI 用）
    ipcMain.handle("plugins:log-tail", wrap(async (_e, n) => {
      const want = Math.max(1, Math.min(3000, Number(n) || 300));
      let txt = "";
      try { txt = fs.readFileSync(host.logFile, "utf8"); } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }
      const lines = txt.slice(-400000).split(/\r?\n/);
      return { ok: true, file: host.logFile, lines: lines.slice(-want) };
    }));

    // QQ 接入的实时状态（插件写的 qq-bridge-status.json）
    ipcMain.handle("qq:launcher", wrap(async () => {
      const pick = await dialog.showOpenDialog({
        title:"选择可信的 NapCat 独立版启动器 NapCatWinBootMain.exe",
        properties:["openFile"],filters:[{name:"NapCatWinBootMain.exe",extensions:["exe"]}]
      });
      if(pick.canceled || !pick.filePaths.length)return {ok:false,canceled:true};
      const file=pick.filePaths[0];
      if(!/^NapCatWinBootMain\.exe$/i.test(path.basename(file)))return {ok:false,error:"请选择 NapCatWinBootMain.exe，不能选择 QQ.exe"};
      const previous=conf.get("qq-bridge");
      conf.set("qq-bridge",{napcatBoot:file,managed:false,...(previous.managed?
        {port:8081,onebotUrl:"http://127.0.0.1:3000",napcatWebui:"http://127.0.0.1:6099/webui"}:{})});
      return {ok:true};
    }));
    ipcMain.handle("qq:status", wrap(async (event) => {
      const p = path.join(app.getPath("userData"), "qq-bridge-status.json");
      try {
        const j = JSON.parse(fs.readFileSync(p, "utf8"));
        const current=conf.get("qq-bridge");
        const qr = event.senderFrame?.url==="app://local/qq.html" && j.connectStep==="login"
          ? loginImage(current.napcatBoot, j, Date.now(),current.managed?path.join(runtime.root,"napcat"):null) : null;
        return { ok:true, status:j, file:p, qr, progress:runtime.progress() };
      }
      catch (e) { return { ok: false, error: String(e && e.message ? e.message : e), file: p }; }
    }));

    ipcMain.on("plugins:open-dir", () => { shell.openPath(userPluginsDir).catch(() => {}); });
    ipcMain.on("plugins:open-log", () => { shell.openPath(host.logFile).catch(() => {}); });

    log("[plugins]", "IPC 就绪 plugins:list/enable/disable/rescan/config-get/config-set · plugins:open-dir/open-log");
  }

  // ---- 启动：先建用户目录，再扫描，再拉起 autoStart ----
  async function boot() {
    try { fs.mkdirSync(userPluginsDir, { recursive: true }); } catch (e) { log("[plugins]", "建插件目录失败", String(e)); }
    if (!fs.existsSync(exampleDir)) {
      log("[plugins]", "没有随程序的示例目录（打包后正常），只扫用户目录", userPluginsDir);
    }
    const s = await host.scan();
    log("[plugins]", "扫描结果：有效 " + s.total + " 个 · 校验不过 " + s.invalid.length + " 个");
    if (s.invalid.length) log("[plugins]", "校验不过的明细", JSON.stringify(s.invalid));
    const started = await host.startAuto();
    log("[plugins]", "自动启动结果", JSON.stringify(started));
    try { refreshTrayMenu(); } catch {}
    if (process.env.PET_PLUGINS_SELFTEST) {
      setTimeout(() => { runSelftest().catch((e) => log("[plugins][selftest] 失败", String(e))); }, 2500);
    }
    // 验收用：跑到点自己干净退出（比外部 kill 可靠，任务管理器里不留幽灵进程）
    const exitAfter = Number(process.env.PET_PLUGINS_EXIT_MS || 0);
    if (exitAfter > 0) {
      log("[plugins]", "PET_PLUGINS_EXIT_MS=" + exitAfter + "，到点自动退出");
      setTimeout(() => {
        try { host.dispose(); } catch {}
        if (ctx && typeof ctx.quitApp === "function") ctx.quitApp();
      }, exitAfter);
    }
    return { scan: s, started };
  }

  // ---- 自检钩子：无人值守跑验收（等价于点菜单里的停用/启用） ----
  async function runSelftest() {
    const out = (tag, v) => { log("[plugins][selftest]", tag, JSON.stringify(v)); };
    out("① 扫描到的插件", host.list().map((p) => ({
      id: p.id, name: p.name, status: p.status, enabled: p.enabled, pid: p.pid,
      permissions: p.permissions, dir: p.dir, builtin: p.builtin, error: p.error,
    })));

    // ② 逐个热停 -> 热启
    for (const p of host.list()) {
      const d = await host.disable(p.id);
      out("② 停用 " + p.id, { ok: d.ok, error: d.error, status: (host.get(p.id) || {}).status, pid: (host.get(p.id) || {}).pid });
      await new Promise((r) => setTimeout(r, 800));
      const e2 = await host.enable(p.id);
      out("② 启用 " + p.id, { ok: e2.ok, error: e2.error, status: (host.get(p.id) || {}).status, pid: (host.get(p.id) || {}).pid });
      await new Promise((r) => setTimeout(r, 800));
    }

    out("③ 最终状态", host.list().map((p) => ({
      id: p.id, status: p.status, error: p.error, calls: p.stats.calls, denied: p.stats.denied, kills: p.stats.kills,
    })));
    log("[plugins][selftest] 日志文件", host.logFile);
    if (process.env.PET_PLUGINS_SELFTEST_EXIT !== "0" && ctx && typeof ctx.quitApp === "function") {
      setTimeout(() => ctx.quitApp(), 1500);
    }
  }

  // 退出时收掉所有插件进程（app.exit 不触发 before-quit，所以两处都挂）
  app.on("before-quit", () => host.dispose());
  process.on("exit", () => { try { host.dispose(); } catch {} });

  return { host, boot, menuItems: () => host.menuItems(), dispose: () => host.dispose(), conf, dirs: { userPluginsDir, exampleDir } };
}
