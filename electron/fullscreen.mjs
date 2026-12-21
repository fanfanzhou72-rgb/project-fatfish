// =====================================================================================
// 全屏应用检测（Windows）：给「桌宠压在全屏游戏/视频之上」这个毛病用
//
// 判定依据（实测见 docs 段落与验收日志）：
//   1) shell32!SHQueryUserNotificationState
//        QUNS_RUNNING_D3D_FULL_SCREEN = 3  独占全屏 D3D      -> 立刻判定为全屏
//        QUNS_PRESENTATION_MODE       = 4  演示模式          -> 立刻判定为全屏
//        QUNS_BUSY                    = 2  有全屏窗口在跑    -> **不能单独信**
//   2) 为什么 2 不能单独信：
//        实测（本机 2560x1600@150% / War Thunder DX12 全屏）前台窗口矩形 = 显示器矩形
//        且 IsZoomed=0，QUNS=2 —— 这是真正该隐藏的场景；
//        而普通「最大化」窗口的矩形是 (-7,-7)-(1722,1082)，比显示器**更大**，且 IsZoomed=1。
//        所以 2 只在「几何 + 样式」这一层保守判定同时成立时才认：
//          · 前台窗口不是自己（桌宠）
//          · !IsZoomed（最大化一律排除）
//          · 样式里没有 WS_CAPTION（有标题栏的窗口一律排除）
//          · 窗口矩形完整覆盖它所在显示器的矩形
//          · 类名不在桌面/外壳/UWP 宿主黑名单里
//
// 依赖：koffi（可选）。装不上 / 加载失败 -> 整个功能禁用并写日志，**绝不崩**。
// =====================================================================================
import fs from "node:fs";

// QUERY_USER_NOTIFICATION_STATE
export const QUNS = {
  NOT_PRESENT: 1,
  BUSY: 2,
  RUNNING_D3D_FULL_SCREEN: 3,
  PRESENTATION_MODE: 4,
  ACCEPTS_NOTIFICATIONS: 5,
  QUIET_TIME: 6,
  APP: 7,
};
export const QUNS_NAME = {
  1: "NOT_PRESENT", 2: "BUSY", 3: "RUNNING_D3D_FULL_SCREEN", 4: "PRESENTATION_MODE",
  5: "ACCEPTS_NOTIFICATIONS", 6: "QUIET_TIME", 7: "APP",
};

// 这两个值可以直接采信
export const STRONG_STATES = [QUNS.RUNNING_D3D_FULL_SCREEN, QUNS.PRESENTATION_MODE];

// WS_CAPTION = WS_BORDER | WS_DLGFRAME
const WS_CAPTION = 0x00c00000;

// 这些类名的窗口铺满屏幕也**不能**当全屏应用：
//   Progman / WorkerW          桌面
//   Shell_TrayWnd              任务栏
//   Windows.UI.Core.CoreWindow UWP 应用的核心窗口（设置、Realtek 控制台等铺满屏幕也不代表全屏）
//   XamlExplorerHostIslandWindow / MultitaskingViewIsland / ForegroundStaging  任务切换遮罩等
export const DESKTOP_CLASSES = new Set([
  "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd",
  "Windows.UI.Core.CoreWindow", "ApplicationManager_DesktopShellWindow",
  "XamlExplorerHostIslandWindow", "MultitaskingViewFrame", "ForegroundStaging",
  "TaskManagerWindow",
]);

/** 纯函数判定：可单测，不碰任何原生调用。 */
export function decideFullscreen(s) {
  const quns = s && typeof s.quns === "number" ? s.quns : null;
  const fg = (s && s.fg) || null;

  if (quns === QUNS.RUNNING_D3D_FULL_SCREEN || quns === QUNS.PRESENTATION_MODE) {
    return { fullscreen: true, strong: true, reason: "quns=" + quns + "(" + (QUNS_NAME[quns] || "?") + ")" };
  }
  if (!fg || !fg.hwnd || BigInt(fg.hwnd) === 0n) {
    return { fullscreen: false, strong: false, reason: "no-foreground" };
  }
  if (s.selfHwnd && BigInt(fg.hwnd) === BigInt(s.selfHwnd)) {
    return { fullscreen: false, strong: false, reason: "foreground-is-self" };
  }
  // 只有 QUNS_BUSY 才往下看几何；其它状态（5 可接收通知 / 7 Store 应用 / 1 无人 / 6 免打扰）一律不算
  if (quns !== QUNS.BUSY) {
    return { fullscreen: false, strong: false, reason: "quns=" + quns + "(" + (QUNS_NAME[quns] || "?") + ")" };
  }
  if (DESKTOP_CLASSES.has(fg.cls || "")) {
    return { fullscreen: false, strong: false, reason: "desktop-class:" + fg.cls };
  }
  if (fg.zoom) return { fullscreen: false, strong: false, reason: "maximized(IsZoomed)" };
  if ((fg.style >>> 0) & WS_CAPTION) return { fullscreen: false, strong: false, reason: "has-caption" };
  if (!fg.covers) {
    return { fullscreen: false, strong: false, reason: "not-covering-monitor " + (fg.rect || "?") + " vs " + (fg.monitor || "?") };
  }
  // 走几何判定的，不给 strong（要求连续 confirmTicks 次成立才动作，避免切窗口时闪一下）
  return { fullscreen: true, strong: false, reason: "quns=2+borderless-fullscreen(" + (fg.cls || "?") + ")" };
}

function wide(buf, n, off = 0) {
  if (!n || n <= 0) return "";
  return Buffer.from(buf.buffer, off, n * 2).toString("utf16le");
}

/**
 * 加载 Win32 绑定。失败只返回 { ok:false, error }，不抛。
 * @returns {Promise<{ok:true, api:object}|{ok:false, error:string}>}
 */
export async function loadWin32(log = () => {}) {
  let koffi;
  try {
    const mod = await import("koffi");
    koffi = mod && mod.default ? mod.default : mod;
    if (!koffi || typeof koffi.load !== "function") throw new Error("koffi 形状不对");
  } catch (e) {
    return { ok: false, error: "koffi 加载失败：" + String(e && e.message ? e.message : e) };
  }
  try {
    const shell32 = koffi.load("shell32.dll");
    const user32 = koffi.load("user32.dll");
    const RECT = koffi.struct("FS_RECT", { left: "int32_t", top: "int32_t", right: "int32_t", bottom: "int32_t" });
    const MONITORINFO = koffi.struct("FS_MONITORINFO", { cbSize: "uint32_t", rcMonitor: RECT, rcWork: RECT, dwFlags: "uint32_t" });
    const api = {
      version: typeof koffi.version === "string" ? koffi.version : "unknown",
      SHQueryUserNotificationState: shell32.func("int SHQueryUserNotificationState(_Out_ int *pquns)"),
      GetForegroundWindow: user32.func("void *GetForegroundWindow()"),
      GetClassNameW: user32.func("int GetClassNameW(void *hWnd, _Out_ uint16_t *buf, int nMax)"),
      GetWindowTextW: user32.func("int GetWindowTextW(void *hWnd, _Out_ uint16_t *buf, int nMax)"),
      GetWindowRect: user32.func("bool GetWindowRect(void *hWnd, _Out_ FS_RECT *r)"),
      GetWindowLongW: user32.func("int32_t GetWindowLongW(void *hWnd, int idx)"),
      IsZoomed: user32.func("bool IsZoomed(void *hWnd)"),
      MonitorFromWindow: user32.func("void *MonitorFromWindow(void *hWnd, uint32_t flags)"),
      GetMonitorInfoW: user32.func("bool GetMonitorInfoW(void *hMon, _Inout_ FS_MONITORINFO *mi)"),
      address: koffi.address,
    };
    // 自检：probe 最少要能跑通一次，否则当作不可用（比如被安全软件拦了 shell32）
    const r = queryOnce(api, {});
    if (!r.ok) throw new Error(r.error || "自检失败");
    log("[pet-fs] Win32 绑定就绪 · koffi " + api.version + " · 自检 quns=" + r.snap.quns + "(" + (QUNS_NAME[r.snap.quns] || "?") + ")");
    return { ok: true, api };
  } catch (e) {
    return { ok: false, error: "Win32 绑定失败：" + String(e && e.message ? e.message : e) };
  }
}

/** 读一次当前状态（不抛异常，错误塞进 ok:false） */
export function queryOnce(api, { selfHwnd = 0n } = {}) {
  try {
    const out = [0];
    const hr = api.SHQueryUserNotificationState(out);
    if (hr !== 0) return { ok: false, error: "SHQueryUserNotificationState hr=0x" + (hr >>> 0).toString(16) };
    const quns = out[0];

    const fgH = api.GetForegroundWindow();
    let fg = null;
    if (fgH) {
      const cbuf = new Uint16Array(512);
      const ncls = api.GetClassNameW(fgH, cbuf, 512);
      const cls = wide(cbuf, ncls);
      let title = "";
      try {
        const tbuf = new Uint16Array(512);
        const nt = api.GetWindowTextW(fgH, tbuf, 512);
        title = wide(tbuf, nt);
      } catch {}
      let rect = null, monitor = null, covers = false;
      try {
        const r = {};
        api.GetWindowRect(fgH, r);
        rect = r.left + "," + r.top + "," + r.right + "," + r.bottom;
        const hm = api.MonitorFromWindow(fgH, 2); // MONITOR_DEFAULTTONEAREST
        if (hm) {
          const mi = { cbSize: 40 };
          if (api.GetMonitorInfoW(hm, mi)) {
            const m = mi.rcMonitor;
            monitor = m.left + "," + m.top + "," + m.right + "," + m.bottom;
            covers = r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom;
          }
        }
      } catch {}
      fg = {
        hwnd: api.address(fgH),
        cls, title, rect, monitor, covers,
        zoom: !!api.IsZoomed(fgH),
        style: api.GetWindowLongW(fgH, -16) >>> 0,
      };
    }
    const d = decideFullscreen({ quns, fg, selfHwnd });
    return {
      ok: true,
      snap: { quns, qunsName: QUNS_NAME[quns] || "?", fg, fullscreen: d.fullscreen, strong: d.strong, reason: d.reason, at: Date.now() },
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

/**
 * 全屏状态观察器。
 * @param {object} opts
 *   log            (...a) => void
 *   intervalMs     轮询间隔，默认 1200ms（1~2s 区间；别更密）
 *   confirmTicks   几何判定（非 strong）要连续几次成立才动作，默认 2
 *   getSelfHwnd    () => bigint（桌宠自己的 HWND，前台是自己时不算全屏）
 *   isEnabled      () => boolean（用户在设置里关掉就返回 false）
 *   onEnter(snap)  进入全屏：调用方负责 hide + 停 ticker
 *   onExit(snap)   退出全屏：调用方负责 showInactive + 恢复档位/位置
 *   probeFile      自动化钩子：给一个 JSON 文件路径，每轮从文件读 {fullscreen, strong, reason}，
 *                  用来在不动真实探测的前提下验证「隐藏/恢复」整条链路（只给测试用）
 */
export async function createFullscreenWatcher(opts) {
  const log = opts.log || (() => {});
  const intervalMs = Math.max(500, Number(opts.intervalMs || 1200));
  const confirmTicks = Math.max(1, Number(opts.confirmTicks || 2));
  const getSelfHwnd = opts.getSelfHwnd || (() => 0n);
  const isEnabled = opts.isEnabled || (() => true);
  const probeFile = opts.probeFile || null;

  let api = null;
  let loadError = null;
  let timer = null;
  let running = false;
  let hidden = false;        // 由本模块判定「因全屏而隐藏」
  let streak = 0;
  let last = null;
  let errLogged = 0;
  let fileWarned = false;

  const probe = () => {
    if (probeFile) {
      try {
        const raw = JSON.parse(fs.readFileSync(probeFile, "utf8"));
        return {
          ok: true,
          snap: {
            quns: typeof raw.quns === "number" ? raw.quns : (raw.fullscreen ? 3 : 5),
            qunsName: "INJECTED",
            fg: raw.fg || null,
            fullscreen: !!raw.fullscreen,
            strong: raw.strong !== false,
            reason: "inject:" + (raw.reason || (raw.fullscreen ? "on" : "off")),
            at: Date.now(),
          },
        };
      } catch (e) {
        if (!fileWarned) { fileWarned = true; log("[pet-fs] 注入状态文件读不到（按非全屏处理）：" + String(e && e.message ? e.message : e)); }
        return { ok: true, snap: { quns: null, qunsName: "INJECTED", fg: null, fullscreen: false, strong: false, reason: "inject:no-file", at: Date.now() } };
      }
    }
    if (!api) return { ok: false, error: loadError || "未加载" };
    return queryOnce(api, { selfHwnd: getSelfHwnd() });
  };

  const tick = () => {
    if (!running) return;
    if (!isEnabled()) {
      streak = 0;
      if (hidden) { hidden = false; safeExit({ reason: "disabled" }); }
      return;
    }
    const r = probe();
    if (!r.ok) {
      last = { ok: false, error: r.error, at: Date.now() };
      if (errLogged < 3) { errLogged++; log("[pet-fs] 探测失败（第 " + errLogged + " 次）：" + r.error); }
      return;
    }
    const snap = r.snap;
    last = snap;
    if (snap.fullscreen) {
      streak++;
      const need = snap.strong ? 1 : confirmTicks;
      if (!hidden && streak >= need) {
        hidden = true;
        log("[pet-fs] 判定进入全屏 · " + snap.reason + " · 连续 " + streak + "/" + need +
            (snap.fg ? " · 前台「" + (snap.fg.title || "").slice(0, 40) + "」" + snap.fg.cls : ""));
        safeEnter(snap);
      }
    } else {
      if (hidden) {
        hidden = false;
        log("[pet-fs] 判定退出全屏 · " + snap.reason);
        safeExit(snap);
      }
      streak = 0;
    }
  };

  function safeEnter(snap) {
    try { opts.onEnter && opts.onEnter(snap); } catch (e) { log("[pet-fs] onEnter 异常：" + String(e && e.stack ? e.stack : e)); }
  }
  function safeExit(snap) {
    try { opts.onExit && opts.onExit(snap); } catch (e) { log("[pet-fs] onExit 异常：" + String(e && e.stack ? e.stack : e)); }
  }

  const watcher = {
    running: () => running,
    hidden: () => hidden,
    last: () => last,
    info: () => ({
      running, hidden, intervalMs, confirmTicks,
      api: probeFile ? "inject" : api ? "koffi " + api.version : "none",
      error: loadError,
      last: last ? { fullscreen: !!last.fullscreen, reason: last.reason, at: last.at } : null,
    }),
    /** 打开/关闭（设置里关掉 = false）；关掉时若正隐藏会恢复出来 */
    setEnabled(on) {
      if (!on && hidden) { hidden = false; streak = 0; safeExit({ reason: "disabled" }); }
      return !!on;
    },
    /** 立即判定一次（菜单改开关后马上生效，不用等下一个 tick） */
    refresh() { tick(); },
    start() {
      if (running) return true;
      if (probeFile) {
        running = true;
        timer = setInterval(tick, intervalMs);
        log("[pet-fs] 观察器启动（注入模式）· 每 " + intervalMs + "ms · " + probeFile);
        tick();
        return true;
      }
      if (!api) { log("[pet-fs] 全屏检测不可用，功能禁用（不隐藏桌宠）" + (loadError ? "：" + loadError : "")); return false; }
      running = true;
      timer = setInterval(tick, intervalMs);
      log("[pet-fs] 观察器启动 · 每 " + intervalMs + "ms · 强判定 quns∈{" + STRONG_STATES.join(",") + "} · 几何判定需连续 " + confirmTicks + " 次");
      tick();
      return true;
    },
    stop() {
      running = false;
      if (timer) { clearInterval(timer); timer = null; }
    },
    /** 内部：加载 Win32（start 之前调用；失败只禁功能） */
    async load() {
      if (probeFile) return true;
      const r = await loadWin32(log);
      if (r.ok) { api = r.api; return true; }
      loadError = r.error;
      log("[pet-fs] " + r.error + " → 全屏检测禁用（桌宠照常显示，不崩）");
      return false;
    },
  };
  return watcher;
}
