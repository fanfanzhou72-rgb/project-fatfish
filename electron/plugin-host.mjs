// Project Fatfish 肥鱼计划 · 插件宿主（plugin host）
//
// 形态（照 AIRI 的 plugin-sdk 那套已经验证过的路子）：
//   · 一个插件 = 一个文件夹，里面必须有 manifest.json + main 入口
//   · 插件跑在独立的 Electron utilityProcess 里，不 require 进主进程：
//     插件写死循环 / 崩 / 卡住，最多弄死自己那个进程，主进程与其它插件毫发无损
//   · 两边只通过 postMessage 传 JSON：
//        宿主 -> 子：{t:"init"|"start"|"stop"|"reply"}
//        子 -> 宿主：{t:"ready"|"started"|"stopped"|"log"|"call"|"crash"}
//   · 能力走权限白名单：插件在 manifest.permissions 里声明，宿主侧再校验一遍（双保险，以宿主为准）
//
// 这个文件有两个身份，靠 process.parentPort 区分：
//   1) 主进程 import 它  -> 拿到 createPluginHost()，宿主逻辑；
//   2) utilityProcess.fork() 指向它自己 -> 顶部走 worker 分支。
// 合在一个文件里是为了不往 electron/ 加第二个入口文件；worker 就是本文件的另一半。

import path from "node:path";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------- 常量

/** 权限白名单：唯一真源。manifest.permissions 只认这里列的东西，多写一个字母都算校验不通过。 */
export const PERMISSIONS = Object.freeze({
  notify: "弹系统通知（Notification）",
  readState: "只读读取桌宠当前状态：模型名 / 表情 / 物理参数（不可写）",
  sendEmotion: "让桌宠切换表情",
  say: "往聊天窗口推一句话",
  log: "写插件日志（api.log / warn / error —— 本就不需要鉴权，列进白名单是为了让 manifest 写 log 的插件能过校验）",
  // ===== 下面是给「模组」用的，比前 5 个更"深" =====
  // ===== 万物皆插件：系统级能力 =====
  window: "控制窗口：移动 / 缩放 / 显示隐藏 / 置顶 / 透明度",
  model: "读模型信息：参数名列表 / 动作列表 / 表情列表 / 当前模型",
  menu: "往右键菜单里注册自己的菜单项（点击回调到插件）",
  chat: "往对话里发一条消息并触发 AI 回复（不只是 say 的纯文本提示）",
  config: "读写本插件自己那一段配置（plugin-config.json 里的 [id] 段）",
  setParam: "直接改模型参数（如 ParamAngleX / ParamEyeLOpen / ParamMouthOpenY）。每帧后会被物理/动作覆盖，适合做一次性脉冲；要持续生效请在每帧事件里重写",
  playMotion: "播放模型自带动作：raise（举手）/ finger（竖手指）/ weed（狗尾草）/ takeOff（脱捕）",
  onEvent: "订阅桌宠事件：click（点击部位）/ chat（对话完成）/ motion（动作开始/结束）",
  // ===== 系统级感知与操作 =====
  screen: "截取屏幕画面（整屏 / 指定显示器 / 指定区域），返回 base64 图片",
  camera: "拍一张现实世界的照片（摄像头），返回 base64 图片。只在被调用时开摄像头，拍完立刻关",
  mouse: "控制鼠标：读位置 / 移动 / 点击 / 滚轮 / 拖拽",
  voice: "读台词表 / 取台词语音目录 / 让渲染层重新加载语音索引（语音制作器这类插件用）",
});
export const PERMISSION_NAMES = Object.freeze(Object.keys(PERMISSIONS));

/** 生命周期状态 */
export const STATUS = Object.freeze({
  DISCOVERED: "discovered",
  LOADING: "loading",
  LOADED: "loaded",
  STARTING: "starting",
  STARTED: "started",
  STOPPING: "stopping",
  STOPPED: "stopped",
  FAILED: "failed",
});

export const STATUS_TEXT = Object.freeze({
  discovered: "未加载",
  loading: "加载中",
  loaded: "已加载未启动",
  starting: "启动中",
  started: "运行中",
  stopping: "停止中",
  stopped: "已停止",
  failed: "失败",
});

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MANIFEST_FILE = "manifest.json";
const STOP_TIMEOUT_MS = 10000;    // 硬要求：stop 超 10 秒就地正法
const START_TIMEOUT_MS = 8000;
const LOAD_TIMEOUT_MS = 8000;
const RPC_TIMEOUT_MS = 30000;
const MAX_CONFIG_BYTES = 64 * 1024;

// ---------------------------------------------------------------- 小工具

const nowIso = () => new Date().toISOString();
const fail = (code, message) => Object.assign(new Error(message), { code });
const clamp01 = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
};
const fmtOne = (v) => {
  if (typeof v === "string") return v;
  try { return JSON.stringify(v); } catch { return String(v); }
};
const fmtArgs = (args) => (Array.isArray(args) ? args.map(fmtOne).join(" ") : fmtOne(args));
const errText = (e) => (e && e.stack ? String(e.stack) : String(e && e.message ? e.message : e));

function deepCopy(v) {
  try { return JSON.parse(JSON.stringify(v)); } catch { return v; }
}

function isWorkerProcess() {
  return typeof process !== "undefined" && !!process.parentPort;
}

// ---------------------------------------------------------------- manifest 校验

/**
 * 加载前校验。缺一不可：
 *   id 合法且唯一（唯一性在 scan 里跨插件判）/ main 指向插件目录内的真实文件 /
 *   permissions 每一项都在白名单里（未知权限直接判不合格，不静默忽略）
 * @returns {{ ok:boolean, manifest?:object, errors:string[] }}
 */
export function validateManifest(raw, opts = {}) {
  const { dir = "", idHint = "" } = opts;
  const errors = [];

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: [MANIFEST_FILE + " 不是一个 JSON 对象"] };
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) errors.push("缺字段 id");
  else if (!ID_RE.test(id)) {
    errors.push('id "' + id + '" 不合法：只允许小写字母/数字/点/下划线/连字符，1~64 字符，且首字符不是符号' + (idHint ? '（目录名 ' + idHint + '）' : ""));
  }

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) errors.push("缺字段 name（显示给人看的名字）");
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!version) errors.push("缺字段 version（例如 \"1.0.0\"）");

  const mainRel = typeof raw.main === "string" ? raw.main.trim() : "";
  let mainAbs = "";
  if (!mainRel) errors.push("缺字段 main（相对插件目录的入口文件，例如 \"index.js\"）");
  else if (dir) {
    mainAbs = path.resolve(dir, mainRel);
    const rel = path.relative(dir, mainAbs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      errors.push('main "' + mainRel + '" 指到插件目录外面了（插件只能加载自己目录内的文件）');
      mainAbs = "";
    } else if (!fs.existsSync(mainAbs) || !fs.statSync(mainAbs).isFile()) {
      errors.push('main 指向的文件不存在：' + mainRel);
      mainAbs = "";
    } else {
      try {
        const inside = path.relative(fs.realpathSync(dir), fs.realpathSync(mainAbs));
        if (!inside || inside === ".." || inside.startsWith(".." + path.sep) || path.isAbsolute(inside)) { errors.push("main 真实路径越出插件目录"); mainAbs=""; }
      } catch { errors.push("main 真实路径无法解析"); mainAbs=""; }
    }
  }

  const permissions = [];
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions)) errors.push("permissions 必须是字符串数组（没有权限就写 []）");
    else {
      const seen = new Set();
      for (const p of raw.permissions) {
        if (typeof p !== "string") { errors.push("permissions 里有一项不是字符串"); continue; }
        if (!PERMISSION_NAMES.includes(p)) {
          errors.push('未知权限 "' + p + '"：白名单只有 ' + PERMISSION_NAMES.join(" / "));
          continue;
        }
        if (seen.has(p)) { errors.push('权限 "' + p + '" 重复声明'); continue; }
        seen.add(p);
        permissions.push(p);
      }
    }
  }

  let kits = { uses: [] };
  if (raw.kits !== undefined) {
    if (!raw.kits || typeof raw.kits !== "object" || Array.isArray(raw.kits)) errors.push("kits 必须是对象，例如 { \"uses\": [] }");
    else if (raw.kits.uses !== undefined && !Array.isArray(raw.kits.uses)) errors.push("kits.uses 必须是数组");
    else kits = { uses: Array.isArray(raw.kits.uses) ? raw.kits.uses.slice() : [] };
  }

  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    errors: [],
    manifest: {
      id,
      name,
      version,
      main: mainRel,
      mainAbs,
      permissions,
      kits,
      description: typeof raw.description === "string" ? raw.description : "",
      author: typeof raw.author === "string" ? raw.author : "",
      homepage: typeof raw.homepage === "string" ? raw.homepage : "",
      autoStart: raw.autoStart === undefined ? true : !!raw.autoStart,
    },
  };
}

// ---------------------------------------------------------------- 宿主

let electronMod = null;
async function getElectron() {
  if (!electronMod) electronMod = await import("electron");
  return electronMod;
}

/** asar 打包后 utilityProcess 无法从 asar 内 fork，优先用解包出来的那份 */
function resolveWorkerFile() {
  const self = fileURLToPath(import.meta.url);
  const unpacked = self.replace(/([\\/])app\.asar([\\/])/, "$1app.asar.unpacked$2");
  if (unpacked !== self && fs.existsSync(unpacked)) return unpacked;
  return self;
}

/**
 * 建一个插件宿主。
 * @param {object} options
 * @param {string} options.userDataDir       %APPDATA%\大肥鱼桌宠
 * @param {string[]} options.pluginDirs      要扫描的根目录，靠前的优先（同名 id 后面那个跳过）
 * @param {Function} options.log             主进程日志
 * @param {object} options.hooks             notify / readState / sendEmotion / say / configGet / configSet / onChange / refreshMenu / openPath
 */
export function createPluginHost(options = {}) {
  const {
    userDataDir,
    pluginDirs = [],
    log = () => {},
    hooks = {},
    includeUnderscore = false,
    onlyIds = [],
    stopTimeoutMs = STOP_TIMEOUT_MS,
    startTimeoutMs = START_TIMEOUT_MS,
    loadTimeoutMs = LOAD_TIMEOUT_MS,
  } = options;

  if (!userDataDir) throw new Error("createPluginHost 需要 userDataDir");

  const logFile = path.join(userDataDir, "plugin-host.log");
  const stateFile = path.join(userDataDir, "plugins-state.json");

  /** @type {Map<string, any>} */
  const plugins = new Map();
  let disposed = false;

  // ---- 日志：主进程 console + 落盘（出事了要能离线定位） ----
  function hostLog(level, msg, id) {
    const line = "[" + nowIso() + "] [" + level + "]" + (id ? " [" + id + "]" : "") + " " + msg;
    log("[plugins]", level, (id ? "[" + id + "] " : "") + msg);
    try {
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.appendFileSync(logFile, line + "\n");
    } catch { /* 日志写不进去也不能影响主程序 */ }
  }

  // ---- 状态持久化（停用/启用要跨重启） ----
  function readStateFile() {
    try {
      const j = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return j && typeof j === "object" ? j : {};
    } catch { return {}; }
  }
  function writeStateFile(o) {
    try {
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(o, null, 2));
    } catch (e) { hostLog("warn", "写 plugins-state.json 失败：" + errText(e)); }
  }
  function persistState() {
    const out = {};
    for (const rec of plugins.values()) out[rec.id] = { enabled: rec.enabled, builtin: rec.builtin };
    writeStateFile(out);
  }

  // ---- 扫描 ----
  function readManifestFile(file) {
    let text;
    try { text = fs.readFileSync(file, "utf8"); }
    catch (e) { return { ok: false, errors: ["读不到 " + MANIFEST_FILE + "：" + errText(e)] }; }
    let json;
    try { json = JSON.parse(text.replace(/^\uFEFF/, "")); }
    catch (e) { return { ok: false, errors: [MANIFEST_FILE + " 不是合法 JSON：" + errText(e)] }; }
    return { ok: true, json };
  }

  /**
   * 扫所有插件根目录。同 id 只留第一个（靠前的目录优先）。
   * @returns {{ found:number, loaded:number, invalid:Array }}
   */
  async function scan() {
    const state = readStateFile();
    const seen = new Set();
    const found = [];
    const invalid = [];

    for (let di = 0; di < pluginDirs.length; di++) {
      const root = pluginDirs[di];
      let ents = [];
      try {
        if (!fs.existsSync(root)) continue;
        ents = fs.readdirSync(root, { withFileTypes: true });
      } catch (e) { hostLog("warn", "读插件目录失败 " + root + "：" + errText(e)); continue; }

      for (const ent of ents) {
        if (!ent.isDirectory()) continue;
        const dir = path.join(root, ent.name);
        if (!includeUnderscore && ent.name.startsWith("_")) {
          hostLog("info", "跳过 " + ent.name + "（下划线开头 = 测试/停用目录，设 PET_PLUGINS_ALL=1 可强制扫描）");
          continue;
        }
        const mf = path.join(dir, MANIFEST_FILE);
        if (!fs.existsSync(mf)) {
          hostLog("warn", "目录 " + ent.name + " 里没有 " + MANIFEST_FILE + "，跳过");
          continue;
        }
        const raw = readManifestFile(mf);
        if (!raw.ok) {
          invalid.push({ dir, id: null, errors: raw.errors });
          hostLog("error", "插件目录 " + ent.name + " 的 manifest 读不了：" + raw.errors.join("；"));
          continue;
        }
        const v = validateManifest(raw.json, { dir, idHint: ent.name });
        if (!v.ok) {
          invalid.push({ dir, id: (raw.json && raw.json.id) || null, errors: v.errors });
          hostLog("error", "插件 " + ent.name + " 校验不通过：" + v.errors.join("；"));
          continue;
        }
        const id = v.manifest.id;
        if (seen.has(id)) {
          const first = found.find(entry => entry.manifest.id === id);
          if (di > 0 && first && !first.builtin) {
            // 只迁移已知的旧版未修改副本。保留磁盘文件和用户改过的插件。
            if (id === "qq-bridge" && ["1.0.0","1.0.1","1.0.2"].includes(first.manifest.version) && v.manifest.version === "1.0.3") {
              try {
                const hash = createHash("sha256").update(fs.readFileSync(first.manifest.mainAbs)).digest("hex");
                if (hash === "fd6293d86a784abc971b8828ba13b538c30ab63107a5d80bdb4c6d78c95e0690" || hash === "fa76158e71050cd7bd89c10c643c5b1657c29c5b0fbbce0e1c8424f6712e6baa" || hash === "1f1417f98ee59693f0ea1dd8d7a96dcd435420081fabc8f1a7b31b2b956fb97a") {
                  Object.assign(first, {dir,manifest:v.manifest,builtin:true});
                  hostLog("info", "旧版 QQ 接入已由新版内置插件接管，用户文件保留");
                  continue;
                }
              } catch {}
            }
            // 用户安装的副本优先，同源同版本的内置副本不再作为加载失败。
            first.builtinVersion = v.manifest.version;
            hostLog("info", id + " 使用用户版 " + first.manifest.version + "，内置版 " + v.manifest.version + " 未加载");
            continue;
          }
          invalid.push({ dir, id, errors: ['id "' + id + '" 跟前面的插件撞了（id 必须全局唯一）'] });
          hostLog("error", "插件 " + ent.name + " 的 id=" + id + " 跟前面的撞了，整个跳过");
          continue;
        }
        if (onlyIds.length && !onlyIds.includes(id)) {
          hostLog("info", "跳过 " + id + "（PET_PLUGINS_ONLY 只让加载 " + onlyIds.join(",") + "）");
          continue;
        }
        seen.add(id);
        found.push({ dir, manifest: v.manifest, builtin: di > 0 });
      }
    }

    // 删掉已经不存在的插件
    for (const [id, rec] of plugins) {
      if (!found.some((f) => f.manifest.id === id)) {
        await unload(id, "目录已不存在");
        plugins.delete(id);
        hostLog("info", "插件 " + id + " 已从磁盘消失，从列表移除");
      }
    }

    // 新增 / 更新
    for (const f of found) {
      const id = f.manifest.id;
      const prev = plugins.get(id);
      const st = state[id] && typeof state[id] === "object" ? state[id] : {};
      if (prev) {
        prev.builtinVersion = f.builtinVersion || "";
        // 目录 / 版本变了：先卸掉旧的
        if (prev.dir !== f.dir || prev.manifest.version !== f.manifest.version || prev.manifest.main !== f.manifest.main) {
          hostLog("info", "插件 " + id + " 的 manifest 变了（" + prev.manifest.version + " -> " + f.manifest.version + "），重新加载");
          await unload(id, "manifest 变更");
          plugins.delete(id);
        } else continue;
      }
      plugins.set(id, {
        id,
        dir: f.dir,
        builtin: f.builtin,
        builtinVersion: f.builtinVersion || "",
        manifest: f.manifest,
        status: STATUS.DISCOVERED,
        enabled: st.enabled === undefined ? true : !!st.enabled,
        child: null,
        pid: null,
        error: null,
        waiters: [],
        startedAt: 0,
        stats: { calls: 0, denied: 0, kills: 0, restarts: 0 },
      });
    }

    hostLog("info", "扫描完成：插件根目录 " + pluginDirs.length + " 个 · 有效 " + plugins.size + " 个 · 校验不过 " + invalid.length + " 个");
    persistState();
    return { found: found.length, total: plugins.size, invalid };
  }

  // ---- 进程与消息 ----
  function once(rec, type, timeoutMs, hint) {
    return new Promise((resolve, reject) => {
      const w = { type, resolve, reject, timer: null };
      w.timer = setTimeout(() => {
        rec.waiters = rec.waiters.filter((x) => x !== w);
        reject(fail("ETIMEOUT", (hint || type) + " 超过 " + timeoutMs + "ms 没有回应"));
      }, timeoutMs);
      rec.waiters.push(w);
    });
  }
  function fireWaiters(rec, type, msg) {
    const hit = rec.waiters.filter((w) => w.type === type);
    if (!hit.length) return;
    rec.waiters = rec.waiters.filter((w) => w.type !== type);
    for (const w of hit) { clearTimeout(w.timer); w.resolve(msg); }
  }

  function kill(rec, why) {
    const child = rec.child;
    if (!child) return false;
    rec.child = null;
    rec.pid = null;
    rec.stats.kills++;
    try { child.kill(); } catch (e) { hostLog("warn", "kill 抛错：" + errText(e), rec.id); }
    hostLog("warn", "强制终止插件进程（" + why + "）", rec.id);
    return true;
  }

  function onExit(rec, child, code) {
    if (rec.child !== child) return;   // 我们自己 kill 的，状态由调用方决定
    rec.child = null;
    rec.pid = null;
    const prev = rec.status;
    rec.status = STATUS.FAILED;
    rec.error = "插件进程自己退出了（code " + code + "，退出前状态 " + (STATUS_TEXT[prev] || prev) + "）";
    hostLog("error", rec.error + " · 其余插件与主程序不受影响", rec.id);
    // 正在等 started / stopped 的调用别干等到超时：立刻告诉它进程没了
    const ws = rec.waiters;
    rec.waiters = [];
    for (const w of ws) {
      clearTimeout(w.timer);
      if (w.type === "exit") w.resolve({ code });
      else w.reject(fail("EEXIT", "插件进程在等 " + w.type + " 的时候退出了（code " + code + "）"));
    }
    if (hooks.onChange) { try { hooks.onChange(); } catch {} }
  }

  function onMessage(rec, msg) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.t) {
      case "log": {
        const level = msg.level === "warn" || msg.level === "error" ? msg.level : "info";
        hostLog(level, String(msg.msg || ""), rec.id);
        break;
      }
      case "call": void handleCall(rec, msg); break;
      case "ready":
      case "started":
      case "stopped":
      case "crash":
        if (msg.t === "crash") hostLog("error", "插件未捕获异常：" + String(msg.error || ""), rec.id);
        fireWaiters(rec, msg.t, msg);
        break;
      default:
        hostLog("warn", "收到未知消息类型 " + String(msg.t), rec.id);
    }
  }

  // ---- 权限落地：方法名 -> 需要的权限 ----
  const METHOD_PERMISSION = Object.freeze({
    notify: "notify",
    readState: "readState",
    sendEmotion: "sendEmotion",
    say: "say",
    prepareQQ: "config",
    configGet: "config",
    configSet: "config",
    setParam: "setParam",
    playMotion: "playMotion",
    subscribe: "onEvent",
    windowControl: "window",
    listParams: "model",
    listMotions: "model",
    listExpressions: "model",
    registerMenu: "menu",
    chat: "chat",
    captureScreen: "screen",
    screenInfo: "screen",
    captureCamera: "camera",
    listCameras: "camera",
    mouseControl: "mouse",
    voiceLines: "voice",
    voiceDir: "voice",
    voiceReload: "voice",
  });

  async function handleCall(rec, msg) {
    const rid = msg.rid;
    const method = String(msg.method || "");
    const args = Array.isArray(msg.args) ? msg.args : [];
    rec.stats.calls++;
    const reply = (payload) => {
      if (rec.child) { try { rec.child.postMessage({ t: "reply", rid, ...payload }); } catch {} }
    };
    try {
      const need = METHOD_PERMISSION[method];
      if (!need) throw fail("ENOMETHOD", "宿主没有这个方法：" + method);
      if (!rec.manifest.permissions.includes(need)) {
        rec.stats.denied++;
        throw fail("EPERM",
          "插件 " + rec.id + " 越权调用 " + method + "：manifest.permissions 里没有声明 \"" + need + "\"（白名单：" + PERMISSION_NAMES.join("/") + "）");
      }
      const value = await runMethod(rec, method, args);
      reply({ ok: true, value });
    } catch (e) {
      const code = (e && e.code) || "EERROR";
      hostLog(code === "EPERM" ? "warn" : "error", "调用 " + method + " 失败：" + errText(e).split("\n")[0], rec.id);
      reply({ ok: false, error: { code, message: String(e && e.message ? e.message : e) } });
    }
  }

  async function runMethod(rec, method, args) {
    switch (method) {
      case "notify": {
        const o = args[0] || {};
        const title = String(o.title || rec.manifest.name).slice(0, 120);
        const body = String(o.body || "").slice(0, 500);
        if (!body && !title) throw fail("EARGS", "notify 需要 title 或 body");
        if (!hooks.notify) throw fail("ENOHOOK", "宿主没有接上 notify 实现");
        const r = await hooks.notify({ title, body, silent: !!o.silent });
        hostLog("info", '通知已发：' + title + " · " + body, rec.id);
        return r || { ok: true };
      }
      case "readState": {
        if (!hooks.readState) throw fail("ENOHOOK", "宿主没有接上 readState 实现");
        return hooks.readState();
      }
      case "sendEmotion": {
        const tag = String(args[0] == null ? "" : args[0]).trim().slice(0, 32);
        const intensity = clamp01(args[1]);
        if (!tag) throw fail("EARGS", "sendEmotion 需要非空的表情名");
        if (!hooks.sendEmotion) throw fail("ENOHOOK", "宿主没有接上 sendEmotion 实现");
        return hooks.sendEmotion({ tag, intensity }) || { ok: true };
      }
      case "say": {
        const text = String(args[0] == null ? "" : args[0]).trim().slice(0, 500);
        if (!text) throw fail("EARGS", "say 需要非空文本");
        if (!hooks.say) throw fail("ENOHOOK", "宿主没有接上 say 实现");
        return await hooks.say({ text });
      }
      case "prepareQQ": {
        if (rec.id!=="qq-bridge" || !hooks.prepareQQ) throw fail("EPERM","仅限内置 QQ 接入插件");
        return hooks.prepareQQ(rec.dir);
      }
      case "configGet": {
        if (!hooks.configGet) throw fail("ENOHOOK", "宿主没有接上 config 实现");
        return deepCopy(hooks.configGet(rec.id) || {});
      }
      case "configSet": {
        const patch = args[0];
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw fail("EARGS", "config.set 需要一个对象");
        const json = JSON.stringify(patch);
        if (json && json.length > MAX_CONFIG_BYTES) throw fail("ETOOBIG", "配置超过 " + MAX_CONFIG_BYTES + " 字节");
        if (!hooks.configSet) throw fail("ENOHOOK", "宿主没有接上 config 实现");
        const next = hooks.configSet(rec.id, patch);
        hostLog("info", "配置已写：" + json.slice(0, 200), rec.id);
        return deepCopy(next || {});
      }
      case "setParam": {
        const pid = String(args[0] == null ? "" : args[0]).trim().slice(0, 64);
        const val = Number(args[1]);
        if (!pid) throw fail("EARGS", "setParam 需要参数 id");
        if (!Number.isFinite(val)) throw fail("EARGS", "setParam 的 value 必须是数字");
        if (!hooks.setParam) throw fail("ENOHOOK", "宿主没有接上 setParam 实现");
        return (await hooks.setParam({ id: pid, value: val })) || { ok: true };
      }
      case "playMotion": {
        const mn = String(args[0] == null ? "" : args[0]).trim().slice(0, 32);
        if (!mn) throw fail("EARGS", "playMotion 需要动作名");
        if (!hooks.playMotion) throw fail("ENOHOOK", "宿主没有接上 playMotion 实现");
        return (await hooks.playMotion({ name: mn })) || { ok: true };
      }
      case "windowControl": {
        const action = String(args[0] == null ? "" : args[0]).trim();
        const arg = args[1];
        const OK = ["moveTo", "resize", "hide", "show", "setAlwaysOnTop", "setOpacity", "getBounds"];
        if (!OK.includes(action)) throw fail("EARGS", "不支持的窗口动作：" + action + "（可用：" + OK.join("/") + "）");
        if (!hooks.windowControl) throw fail("ENOHOOK", "宿主没有接上 window 实现");
        const r = await hooks.windowControl({ action, arg });
        hostLog("info", "window." + action + " → " + JSON.stringify(arg), rec.id);
        return r || { ok: true };
      }
      case "listParams": {
        if (!hooks.listParams) throw fail("ENOHOOK", "宿主没有接上 model 实现");
        return await hooks.listParams();
      }
      case "listMotions": {
        if (!hooks.listMotions) throw fail("ENOHOOK", "宿主没有接上 model 实现");
        return await hooks.listMotions();
      }
      case "listExpressions": {
        if (!hooks.listExpressions) throw fail("ENOHOOK", "宿主没有接上 model 实现");
        return await hooks.listExpressions();
      }
      case "captureScreen": {
        if (!hooks.captureScreen) throw fail("ENOHOOK", "宿主没有接上 screen 实现");
        const r = await hooks.captureScreen(args[0] || {});
        hostLog("info", "screen.capture " + (r && r.ok ? r.width + "x" + r.height : "失败"), rec.id);
        return r;
      }
      case "screenInfo": {
        if (!hooks.screenInfo) throw fail("ENOHOOK", "宿主没有接上 screen 实现");
        return await hooks.screenInfo();
      }
      case "captureCamera": {
        if (!hooks.captureCamera) throw fail("ENOHOOK", "宿主没有接上 camera 实现");
        const r = await hooks.captureCamera(args[0] || {});
        hostLog("info", "camera.capture " + (r && r.ok ? r.width + "x" + r.height : "失败：" + String((r && r.error) || "")), rec.id);
        return r;
      }
      case "listCameras": {
        if (!hooks.listCameras) throw fail("ENOHOOK", "宿主没有接上 camera 实现");
        return await hooks.listCameras();
      }
      case "mouseControl": {
        if (!hooks.mouseControl) throw fail("ENOHOOK", "宿主没有接上 mouse 实现");
        const act = String((args[0] && args[0].action) || "pos");
        const r = await hooks.mouseControl(args[0] || {});
        hostLog("info", "mouse." + act + " → " + (r && r.ok ? "OK" : "失败"), rec.id);
        return r;
      }
      case "voiceLines": {
      if (!hooks.voiceLines) throw fail("ENOHOOK", "宿主没有接上 voiceLines 实现");
      return await hooks.voiceLines();
    }
    case "voiceDir": {
      if (!hooks.voiceDir) throw fail("ENOHOOK", "宿主没有接上 voiceDir 实现");
      return await hooks.voiceDir();
    }
    case "voiceReload": {
      if (!hooks.voiceReload) throw fail("ENOHOOK", "宿主没有接上 voiceReload 实现");
      return await hooks.voiceReload();
    }
    case "registerMenu": {
        const items = Array.isArray(args[0]) ? args[0] : [];
        if (items.length > 20) throw fail("EARGS", "一个插件最多注册 20 个菜单项");
        if (!hooks.registerMenu) throw fail("ENOHOOK", "宿主没有接上 menu 实现");
        rec.menuItems = items.map((it) => ({
          id: String(it && it.id || "").slice(0, 40),
          label: String(it && it.label || "未命名").slice(0, 60),
        })).filter((it) => it.id);
        await hooks.registerMenu(rec.id, rec.menuItems);
        hostLog("info", "注册菜单项 " + rec.menuItems.length + " 个", rec.id);
        return { ok: true, items: rec.menuItems };
      }
      case "chat": {
        const text = String(args[0] == null ? "" : args[0]).trim().slice(0, 1000);
        const opt = args[1] && typeof args[1] === "object" ? args[1] : {};
        const image = typeof opt.image === "string" ? opt.image.trim() : "";
        const images = Array.isArray(opt.images) ? opt.images.filter(function (x) { return typeof x === "string" && x.trim(); }).map(function (x) { return x.trim(); }).slice(0, 4) : [];
        if (!text && !image && !images.length) throw fail("EARGS", "chat 需要非空文本或 image");
        if (!hooks.chat) throw fail("ENOHOOK", "宿主没有接上 chat 实现");
        return await hooks.chat({ text, image, images });
      }
      case "subscribe": {
        // 订阅事件：登记到插件记录上，主进程推事件时会按订阅分发
        const kinds = Array.isArray(args[0]) ? args[0].map((x) => String(x)).slice(0, 8) : ["click", "chat", "motion"];
        rec.events = kinds;
        hostLog("info", "订阅事件：" + kinds.join("/"), rec.id);
        return { ok: true, kinds };
      }
      default:
        throw fail("ENOMETHOD", "宿主没有这个方法：" + method);
    }
  }

  // ---- 事件分发 ----
  /** 主进程调这个把事件推给订阅了的插件 */
  function fireEvent(kind, payload) {
    const k = String(kind || "");
    let n = 0;
    for (const rec of plugins.values()) {
      if (!rec.child || rec.status !== STATUS.STARTED) continue;
      if (!Array.isArray(rec.events) || !rec.events.includes(k)) continue;
      if (!rec.manifest.permissions.includes("onEvent")) continue;
      try { rec.child.postMessage({ t: "event", kind: k, payload: payload || {} }); n++; } catch {}
    }
    return n;
  }

  // ---- 生命周期 ----
  async function load(id) {
    const rec = plugins.get(id);
    if (!rec) return { ok: false, error: "没有这个插件：" + id };
    if (rec.child) return { ok: true, note: "已经加载" };
    if (disposed) return { ok: false, error: "宿主已经关闭" };

    rec.status = STATUS.LOADING;
    rec.error = null;
    const { utilityProcess } = await getElectron();
    let child;
    try {
      child = utilityProcess.fork(resolveWorkerFile(), [], {
        serviceName: "pet-plugin:" + rec.id,
        stdio: "pipe",
        env: { ...process.env, PET_PLUGIN_ID: rec.id, PET_PLUGIN_DATA_DIR:userDataDir,
          PET_QQ_MANAGED_DIR: rec.id==="qq-bridge" ? (options.qqRoot||"") : "" },
      });
    } catch (e) {
      rec.status = STATUS.FAILED;
      rec.error = "fork 失败：" + errText(e);
      hostLog("error", rec.error, rec.id);
      return { ok: false, error: rec.error };
    }

    rec.child = child;
    rec.pid = child.pid || null;
    child.on("spawn", () => { rec.pid = child.pid || null; });
    child.on("message", (m) => onMessage(rec, m));
    child.on("exit", (code) => onExit(rec, child, code));
    if (child.stdout) child.stdout.on("data", (d) => hostLog("stdout", String(d).trimEnd(), rec.id));
    if (child.stderr) child.stderr.on("data", (d) => hostLog("stderr", String(d).trimEnd(), rec.id));

    const readyP = once(rec, "ready", loadTimeoutMs, "load（等插件 ready）");
    try {
      child.postMessage({
        t: "init",
        id: rec.id,
        dir: rec.dir,
        main: rec.manifest.mainAbs,
        permissions: rec.manifest.permissions,
        config: hooks.configGet ? hooks.configGet(rec.id) || {} : {},
      });
    } catch (e) {
      kill(rec, "init 发不出去");
      rec.status = STATUS.FAILED;
      rec.error = "init 发不出去：" + errText(e);
      return { ok: false, error: rec.error };
    }

    let r;
    try {
      r = await readyP;
    } catch (e) {
      // 插件主文件里就死循环了 -> 这里必中：超时后直接就地正法，主进程照常活着
      kill(rec, "load 超时");
      rec.status = STATUS.FAILED;
      rec.error = "加载超时（" + loadTimeoutMs + "ms 内没有 ready）—— main 里可能有死循环或同步阻塞";
      hostLog("error", rec.error, rec.id);
      if (hooks.onChange) { try { hooks.onChange(); } catch {} }
      return { ok: false, error: rec.error, code: "ELOADTIMEOUT" };
    }

    if (r && r.ok === false) {
      kill(rec, "init 失败");
      rec.status = STATUS.FAILED;
      rec.error = "加载失败：" + String(r.error || "未知原因");
      hostLog("error", rec.error, rec.id);
      if (hooks.onChange) { try { hooks.onChange(); } catch {} }
      return { ok: false, error: rec.error, code: "EINIT" };
    }

    rec.status = STATUS.LOADED;
    hostLog("info", "已加载（pid " + rec.pid + "，权限 " + (rec.manifest.permissions.join(",") || "无") + "）", rec.id);
    if (hooks.onChange) { try { hooks.onChange(); } catch {} }
    return { ok: true, pid: rec.pid };
  }

  async function start(id) {
    const rec = plugins.get(id);
    if (!rec) return { ok: false, error: "没有这个插件：" + id };
    if (rec.status === STATUS.STARTED) return { ok: true, note: "已经在跑" };

    if (!rec.child) {
      const lr = await load(id);
      if (!lr.ok) return lr;
    }

    rec.status = STATUS.STARTING;
    const p = once(rec, "started", startTimeoutMs, "start（等插件 start 返回）");
    try { rec.child.postMessage({ t: "start" }); }
    catch (e) {
      rec.status = STATUS.FAILED;
      rec.error = "start 消息发不出去：" + errText(e);
      return { ok: false, error: rec.error };
    }

    let r;
    try { r = await p; }
    catch (e) {
      // start 里死循环 / await 卡住 -> 超时，杀进程回滚
      kill(rec, "start 超时");
      rec.status = STATUS.FAILED;
      rec.error = "启动超时（" + startTimeoutMs + "ms 内 start() 没返回）—— start 里可能有死循环";
      hostLog("error", rec.error, rec.id);
      if (hooks.onChange) { try { hooks.onChange(); } catch {} }
      return { ok: false, error: rec.error, code: "ESTARTTIMEOUT" };
    }

    if (!r || r.ok !== true) {
      // 回滚：不留半初始化状态 —— 进程直接收掉，下次启用重新 fork
      kill(rec, "start 抛异常，回滚");
      rec.status = STATUS.FAILED;
      rec.error = "启动失败：" + String((r && r.error) || "start() 抛了异常");
      hostLog("error", rec.error, rec.id);
      if (hooks.onChange) { try { hooks.onChange(); } catch {} }
      return { ok: false, error: rec.error, code: "ESTART" };
    }

    rec.status = STATUS.STARTED;
    rec.error = null;
    rec.startedAt = Date.now();
    hostLog("info", "已启动", rec.id);
    if (hooks.onChange) { try { hooks.onChange(); } catch {} }
    return { ok: true };
  }

  async function stop(id, why) {
    const rec = plugins.get(id);
    if (!rec) return { ok: false, error: "没有这个插件：" + id };
    if (!rec.child) {
      rec.status = rec.status === STATUS.FAILED ? STATUS.FAILED : STATUS.STOPPED;
      return { ok: true, note: "没有在跑的进程" };
    }

    rec.status = STATUS.STOPPING;
    const p = once(rec, "stopped", stopTimeoutMs, "stop（等插件 stop 返回）");
    try { rec.child.postMessage({ t: "stop" }); }
    catch (e) { kill(rec, "stop 消息发不出去"); rec.status = STATUS.FAILED; rec.error = errText(e); return { ok: false, error: rec.error }; }

    let r;
    try { r = await p; }
    catch (e) {
      // 插件的 stop 卡住 -> 10 秒到点 terminate，状态标记失败（这就是"热停"的兜底）
      kill(rec, "stop 超时（" + stopTimeoutMs + "ms）");
      rec.status = STATUS.FAILED;
      rec.error = "停止超时（" + stopTimeoutMs + "ms 内 stop() 没返回）—— 已强制终止";
      hostLog("error", rec.error + (why ? " · " + why : ""), rec.id);
      if (hooks.onChange) { try { hooks.onChange(); } catch {} }
      return { ok: false, error: rec.error, code: "ESTOPTIMEOUT" };
    }

    rec.status = STATUS.STOPPED;
    hostLog("info", "已停止" + (why ? "（" + why + "）" : ""), rec.id);
    if (!r || r.ok !== true) {
      rec.error = "stop() 抛异常：" + String((r && r.error) || "未知");
      hostLog("warn", rec.error, rec.id);
    }
    if (hooks.onChange) { try { hooks.onChange(); } catch {} }
    return { ok: true, error: rec.error || undefined };
  }

  /** 卸载：先好好停，停不下来就杀，最后清掉进程引用 */
  async function unload(id, why) {
    const rec = plugins.get(id);
    if (!rec) return { ok: true, note: "没有这个插件" };
    if (rec.child) {
      const r = await stop(id, why || "unload");
      if (rec.child) kill(rec, "unload 收尾：把闲置的 worker 进程收掉");
      if (rec.status !== STATUS.FAILED) rec.status = STATUS.STOPPED;
      return r;
    }
    return { ok: true, note: "没有在跑的进程" };
  }

  async function enable(id) {
    const rec = plugins.get(id);
    if (!rec) return { ok: false, error: "没有这个插件：" + id };
    rec.enabled = true;
    persistState();
    hostLog("info", "用户启用", id);
    return start(id);
  }

  async function disable(id) {
    const rec = plugins.get(id);
    if (!rec) return { ok: false, error: "没有这个插件：" + id };
    rec.enabled = false;
    persistState();
    hostLog("info", "用户停用（进程收掉，再调用不会有任何响应）", id);
    const r = await unload(id, "用户停用");
    if (rec.child) kill(rec, "停用收尾");
    // stop 超时 = 失败，别把它洗成「已停止」；用户看到「失败」才是真话
    if (r && r.code === "ESTOPTIMEOUT") {
      rec.status = STATUS.FAILED;
      rec.error = r.error || "停止超时，已强制终止";
    } else {
      rec.status = STATUS.STOPPED;
      rec.error = null;
    }
    if (hooks.onChange) { try { hooks.onChange(); } catch {} }
    return { ok: !(r && r.code === "ESTOPTIMEOUT"), stop: r, error: rec.error || undefined };
  }

  async function restart(id) {
    await unload(id, "restart");
    return enable(id);
  }

  /**
   * 启动所有 enabled && autoStart 的插件。
   * 并行启动：某个插件 start 里死循环要等 8 秒超时，不能让排在它后面的插件一起等；
   * 每个 start 自己 try/catch，一个挂了不往外冒。
   */
  async function startAuto() {
    const todo = [];
    for (const rec of plugins.values()) {
      if (!rec.enabled) { hostLog("info", "跳过（用户停用过）", rec.id); continue; }
      if (!rec.manifest.autoStart) { hostLog("info", "跳过（manifest.autoStart=false）", rec.id); continue; }
      todo.push((async () => {
        try { return { id: rec.id, ...(await start(rec.id)) }; }
        catch (e) {
          rec.status = STATUS.FAILED;
          rec.error = errText(e);
          hostLog("error", "启动时抛异常（已隔离，其它插件继续）：" + errText(e), rec.id);
          return { id: rec.id, ok: false, error: rec.error };
        }
      })());
    }
    return Promise.all(todo);
  }

  function list() {
    return [...plugins.values()].map((rec) => ({
      id: rec.id,
      name: rec.manifest.name,
      version: rec.manifest.version,
      description: rec.manifest.description,
      author: rec.manifest.author,
      dir: rec.dir,
      builtin: !!rec.builtin,
      builtinVersion: rec.builtinVersion,
      builtinLabel: rec.builtin ? "随程序分发的示例（只读）" : "",
      main: rec.manifest.main,
      permissions: rec.manifest.permissions.slice(),
      kits: deepCopy(rec.manifest.kits),
      status: rec.status,
      statusText: STATUS_TEXT[rec.status] || rec.status,
      enabled: rec.enabled,
      pid: rec.pid,
      error: rec.error,
      uptimeMs: rec.startedAt ? Date.now() - rec.startedAt : 0,
      stats: { ...rec.stats },
    }));
  }

  function get(id) {
    return list().find((p) => p.id === id) || null;
  }

  function menuItems() {
    const items = [];
    const rows = [...plugins.values()];
    if (!rows.length) {
      items.push({ label: "（没扫到任何插件）", enabled: false });
    } else {
      for (const rec of rows) {
        const started = rec.status === STATUS.STARTED;
        const failed = rec.status === STATUS.FAILED;
        // 插件本体用 checkbox：勾着=运行中，点一下取消勾选=停用。
        // 之前用 type:"normal" 点一下直接停掉，用户以为「点了没用」。
        const label = failed
          ? rec.manifest.name + "（失败：" + String(rec.error || "未知").slice(0, 30) + "）"
          : rec.manifest.name;
        items.push({
          label: label,
          type: "checkbox",
          checked: started,
          enabled: !failed,
          click: () => {
            const act = started ? disable(rec.id) : enable(rec.id);
            Promise.resolve(act).then((r) => {
              hostLog("info", (started ? "停用" : "启用") + " → " + ((r && r.ok) ? "OK" : "失败：" + (r && r.error)), rec.id);
              if (hooks.refreshMenu) hooks.refreshMenu();
            }).catch((e) => hostLog("error", errText(e), rec.id));
          },
        });

        // 插件功能项：挂在这个插件下面的子菜单里（勾选状态旁边能点开）
        if (started && Array.isArray(rec.menuItems) && rec.menuItems.length) {
          items.push({
            label: "    " + rec.manifest.name + " ▸",
            submenu: rec.menuItems.map((it) => ({
              label: it.label,
              click: () => {
                try {
                  if (!rec.child) { hostLog("warn", "插件进程不在，菜单无效", rec.id); return; }
                  rec.child.postMessage({ t: "event", kind: "menu", payload: { id: it.id } });
                  hostLog("info", "菜单 " + it.id + " → 已推给插件", rec.id);
                } catch (e) {
                  hostLog("error", "推菜单事件失败：" + errText(e), rec.id);
                }
              },
            })),
          });
        }
      }
    }
    items.push({ type: "separator" });
    items.push({
      label: "重新扫描插件",
      click: () => {
        Promise.resolve(rescan()).then(() => hooks.refreshMenu && hooks.refreshMenu()).catch(() => {});
      },
    });
    // 用户插件目录通常是空的，打开它等于打开一个空文件夹 —— 用户会以为「点了没用」。
    // 优先打开有内容的那个。
    items.push({
      label: "打开插件目录",
      click: () => {
        if (!hooks.openPath) return;
        const withContent = pluginDirs.find((d) => {
          try { return fs.existsSync(d) && fs.readdirSync(d).length > 0; } catch { return false; }
        });
        hooks.openPath(withContent || pluginDirs[0]);
      },
    });
    items.push({
      label: "查看插件日志",
      click: () => { if (hooks.openPath) hooks.openPath(logFile); },
    });
    return items;
  }

  /** 重扫 + 把新出现的启用插件拉起来 */
  async function rescan() {
    await scan();
    const started = await startAuto();
    return { ok: true, plugins: list(), started };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const rec of plugins.values()) kill(rec, "宿主关闭");
    hostLog("info", "宿主已关闭，所有插件进程已收掉");
  }

  return {
    fireEvent,   // 事件分发（插件 onEvent 用）
    pluginDirs,
    logFile,
    stateFile,
    permissions: PERMISSION_NAMES,
    permissionInfo: PERMISSIONS,
    scan,
    rescan,
    load,
    start,
    stop,
    unload,
    enable,
    disable,
    restart,
    startAuto,
    list,
    get,
    menuItems,
    dispose,
    hostLog,
    _plugins: plugins,   // 只给自检/调试用，别在业务里碰
  };
}

// =====================================================================================
// worker 半边：utilityProcess.fork 指向本文件时走这里
// 这一段跑在插件自己的进程里，手上只有 process.parentPort 和一个受限的 api 对象。
// =====================================================================================

function workerMain() {
  const port = process.parentPort;
  const state = { id: "", dir: "", permissions: [], main: "", ready: false };
  const pending = new Map();
  let rid = 0;
  let started = false;
  let impl = { start: null, stop: null };

  const send = (m) => { try { port.postMessage(m); } catch { /* 父进程可能已经走了 */ } };
  const wlog = (level, msg) => send({ t: "log", level, msg: String(msg).slice(0, 4000) });

  function callHost(method, args, timeoutMs = 30000) {
    const id = ++rid;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(fail("ETIMEOUT", "主进程 " + method + " 超过 " + timeoutMs + "ms 没回"));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      send({ t: "call", rid: id, method, args });
    });
  }

  // 插件注册的事件回调（worker 内唯一一份）
  const handlers = { event: null };

  function makeApi(id, permissions) {
    const need = (perm, method) => {
      if (permissions.includes(perm)) return;
      wlog("warn", "越权调用 " + method + "：manifest.permissions 里没有 \"" + perm + "\"");
      throw fail("EPERM", "没有权限调用 " + method + "：manifest.permissions 里没声明 \"" + perm + "\"");
    };
    return {
      plugin: { id, name: id, version: "" },
      log: (...a) => wlog("info", fmtArgs(a)),
      warn: (...a) => wlog("warn", fmtArgs(a)),
      error: (...a) => wlog("error", fmtArgs(a)),
      notify: async (o) => { need("notify", "notify"); return callHost("notify", [o || {}]); },
      readState: async () => { need("readState", "readState"); return callHost("readState", []); },
      sendEmotion: async (tag, intensity) => {
        need("sendEmotion", "sendEmotion");
        return callHost("sendEmotion", [String(tag == null ? "" : tag), intensity == null ? 1 : Number(intensity)]);
      },
      say: async (text) => { need("say", "say"); return callHost("say", [String(text == null ? "" : text)]); },
      voice: {
        /** 台词表（window.__petLines）→ string[] */
        lines: async () => { need("voice", "voice.lines"); return callHost("voiceLines", []); },
        /** 台词 wav 所在目录 → string */
        dir: async () => { need("voice", "voice.dir"); return callHost("voiceDir", []); },
        /** 让渲染层清掉预生成台词索引缓存（新 wav 才能被识别） */
        reload: async () => { need("voice", "voice.reload"); return callHost("voiceReload", []); },
      },
      prepareQQ: () => callHost("prepareQQ", [], 420000),
      config: {
        get: async () => { need("config", "config.get"); return callHost("configGet", []); },
        set: async (patch) => { need("config", "config.set"); return callHost("configSet", [patch || {}]); },
      },
      // ===== 模组能力 =====
      /** 直接写模型参数；返回 { ok } */
      setParam: async (id, value) => { need("setParam", "setParam"); return callHost("setParam", [String(id == null ? "" : id), Number(value)]); },
      /** 播一个自带动作 */
      playMotion: async (name) => { need("playMotion", "playMotion"); return callHost("playMotion", [String(name == null ? "" : name)]); },
      /** 订阅事件；kinds 省略=全部。回调在 onEvent 里注册 */
      subscribe: async (kinds) => { need("onEvent", "subscribe"); const r = await callHost("subscribe", [kinds || ["click", "chat", "motion"]]); if (impl && typeof impl.onEvent === "function") { /* 由宿主推送 */ } return r; },
      // 兼容两种写法：onEvent(cb) 和 onEvent("menu", cb)。
      // 之前只认一个参数，插件传 ("menu", cb) 时 cb 被丢掉，handlers.event 被设成 null，
      // 结果所有插件的事件监听全是死的。
      onEvent: (a, b) => {
        const cb = typeof b === "function" ? b : (typeof a === "function" ? a : null);
        handlers.event = cb;
        if (!cb) {
          wlog("warn", "onEvent 调用没带回调：第一个参数 " + typeof a + " / 第二个参数 " + typeof b);
          return;
        }
        // 带了 kind 就顺便订阅（否则宿主不会推）。支持 onEvent("click", cb) 和 onEvent(["click","rub"], cb)
        const kinds = Array.isArray(a) ? a.filter((x) => typeof x === "string" && x)
          : (typeof a === "string" && a ? [a] : null);
        if (kinds && kinds.length) { void callHost("subscribe", [kinds]).catch(() => {}); }
      },
      // ===== 系统级能力 =====
      window: {
        moveTo: async (x, y) => { need("window", "window.moveTo"); return callHost("windowControl", ["moveTo", { x: Number(x), y: Number(y) }]); },
        resize: async (scale) => { need("window", "window.resize"); return callHost("windowControl", ["resize", { scale: Number(scale) }]); },
        hide: async () => { need("window", "window.hide"); return callHost("windowControl", ["hide"]); },
        show: async () => { need("window", "window.show"); return callHost("windowControl", ["show"]); },
        setAlwaysOnTop: async (on) => { need("window", "window.setAlwaysOnTop"); return callHost("windowControl", ["setAlwaysOnTop", { on: !!on }]); },
        setOpacity: async (v) => { need("window", "window.setOpacity"); return callHost("windowControl", ["setOpacity", { value: Number(v) }]); },
        getBounds: async () => { need("window", "window.getBounds"); return callHost("windowControl", ["getBounds"]); },
      },
      model: {
        params: async () => { need("model", "model.params"); return callHost("listParams", []); },
        motions: async () => { need("model", "model.motions"); return callHost("listMotions", []); },
        expressions: async () => { need("model", "model.expressions"); return callHost("listExpressions", []); },
      },
      menu: {
        register: async (items) => { need("menu", "menu.register"); return callHost("registerMenu", [items || []]); },
      },
      // ===== 感知与操作 =====
      screen: {
        /** 截屏。opts: { display, rect:{x,y,width,height}, maxWidth, format:'png'|'jpeg', quality } */
        capture: async (opts) => { need("screen", "screen.capture"); return callHost("captureScreen", [opts || {}]); },
        /** 显示器列表 + 鼠标可用性 + 当前光标 */
        info: async () => { need("screen", "screen.info"); return callHost("screenInfo", []); },
      },
      camera: {
        /**
         * 拍一张现实世界的照片。
         * opts: { deviceId, maxWidth=960, format:'jpeg'|'png', quality=82, mirror=false, warmupMs=900 }
         * 返回: { ok, data(base64 无前缀), mime, width, height, bytes, deviceLabel, devices }
         *
         * 隐私：只在这次调用期间开摄像头，返回前已经把 track 停掉（指示灯灭）。图不落盘。
         */
        capture: async (opts) => { need("camera", "camera.capture"); return callHost("captureCamera", [opts || {}]); },
        /** 摄像头列表 -> { ok, devices: [{ index, deviceId, label }] } */
        list: async () => { need("camera", "camera.list"); return callHost("listCameras", []); },
      },
      mouse: {
        /** 读位置 -> { x, y } */
        pos: async () => { need("mouse", "mouse.pos"); return callHost("mouseControl", [{ action: "pos" }]); },
        /** 移动。opts: { smooth, steps, durationMs } */
        move: async (x, y, opts) => {
          need("mouse", "mouse.move");
          const o = Object.assign({ action: "move", x: Number(x), y: Number(y) }, opts || {});
          return callHost("mouseControl", [o]);
        },
        /** 点击。opts: { x, y, button:'left'|'right'|'middle', clicks, holdMs, moveFirst } */
        click: async (opts) => { need("mouse", "mouse.click"); return callHost("mouseControl", [Object.assign({ action: "click" }, opts || {})]); },
        /** 滚轮。opts: { delta, x, y } */
        scroll: async (opts) => { need("mouse", "mouse.scroll"); return callHost("mouseControl", [Object.assign({ action: "scroll" }, opts || {})]); },
        /** 拖拽。opts: { fromX, fromY, toX, toY, button, steps, durationMs } */
        drag: async (opts) => { need("mouse", "mouse.drag"); return callHost("mouseControl", [Object.assign({ action: "drag" }, opts || {})]); },
      },
      chat: async (text, opts) => { need("chat", "chat"); return callHost("chat", [String(text == null ? "" : text), opts && typeof opts === "object" ? opts : {}]); },
    };
  }

  port.on("message", async (e) => {
    const m = e && e.data;
    if (!m || typeof m !== "object") return;

    if (m.t === "reply") {
      const p = pending.get(m.rid);
      if (!p) return;
      pending.delete(m.rid);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.value);
      else {
        const err = fail((m.error && m.error.code) || "EERROR", (m.error && m.error.message) || "宿主返回了错误");
        p.reject(err);
      }
      return;
    }

    if (m.t === "event") {
      try { if (handlers.event) handlers.event(m.kind, m.payload); } catch (e) { wlog("error", "事件回调抛错：" + errText(e)); }
      return;
    }

    if (m.t === "init") {
      state.id = String(m.id || "");
      state.dir = String(m.dir || "");
      state.permissions = Array.isArray(m.permissions) ? m.permissions.slice() : [];
      state.main = String(m.main || "");
      try {
        const ns = await import(pathToFileURL(state.main).href);
        const pick = (k) => {
          if (ns && typeof ns[k] === "function") return ns[k];
          if (ns && ns.default && typeof ns.default[k] === "function") return ns.default[k];
          return null;
        };
        impl = { start: pick("start"), stop: pick("stop"), default: ns && ns.default };
        if (!impl.start && !impl.stop) {
          send({ t: "ready", ok: false, error: "插件没导出 start/stop（module.exports = { start(api){}, stop(api){} }）" });
          return;
        }
        state.ready = true;
        send({ t: "ready", ok: true });
        wlog("info", "worker 就绪 · pid " + process.pid + " · 权限 " + (state.permissions.join(",") || "无"));
      } catch (e) {
        send({ t: "ready", ok: false, error: errText(e) });
      }
      return;
    }

    if (m.t === "start") {
      const api = makeApi(state.id, state.permissions);
      try {
        if (impl.start) await impl.start(api);
        started = true;
        send({ t: "started", ok: true });
      } catch (e) {
        send({ t: "started", ok: false, error: errText(e) });
      }
      return;
    }

    if (m.t === "stop") {
      const api = makeApi(state.id, state.permissions);
      try {
        if (impl.stop) await impl.stop(api);
        started = false;
        send({ t: "stopped", ok: true });
      } catch (e) {
        started = false;
        send({ t: "stopped", ok: false, error: errText(e) });
      }
      return;
    }
  });

  process.on("uncaughtException", (e) => {
    send({ t: "crash", error: errText(e) });
    wlog("error", "未捕获异常：" + errText(e).split("\n")[0]);
    setTimeout(() => process.exit(7), 40);
  });
  process.on("unhandledRejection", (e) => {
    send({ t: "crash", error: errText(e) });
    wlog("error", "未处理的 Promise 拒绝：" + errText(e).split("\n")[0]);
    setTimeout(() => process.exit(8), 40);
  });
}

if (isWorkerProcess()) {
  workerMain();
}
