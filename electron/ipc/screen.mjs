// =====================================================================================
// 屏幕截取 + 鼠标控制
//
// 给插件用的两种系统级能力：
//   screen  -> 截屏（整屏 / 指定显示器 / 指定区域），返回 base64 PNG
//   mouse   -> 移动 / 点击 / 滚轮 / 拖拽 / 读光标位置
//
// 实现取舍：
//   · 截屏走 Electron 的 desktopCapturer（主进程侧可用，不需要 koffi）
//   · 鼠标走 koffi 调 user32（SetCursorPos / mouse_event / GetCursorPos）
//   · koffi 加载失败 -> 鼠标功能整体禁用并写日志，截屏照常，**绝不崩**
// =====================================================================================
import { desktopCapturer, screen, nativeImage, powerMonitor } from "electron";

let koffi = null;
let SetCursorPos = null;
let GetCursorPos = null;
let mouse_event = null;
let keybd_event = null;
let VkKeyScanW = null;
let GetLastInputInfo = null;
let GetTickCount64 = null;
let koffiError = "";

try {
  koffi = (await import("koffi")).default;
  const user32 = koffi.load("user32.dll");

  // BOOL SetCursorPos(int X, int Y)
  SetCursorPos = user32.func("bool __stdcall SetCursorPos(int x, int y)");

  // BOOL GetCursorPos(LPPOINT lpPoint)
  const POINT = koffi.struct("POINT_FISH", { x: "long", y: "long" });
  GetCursorPos = user32.func("bool __stdcall GetCursorPos(_Out_ POINT_FISH *p)");
  GetCursorPos.POINT = POINT;

  // void mouse_event(DWORD dwFlags, DWORD dx, DWORD dy, DWORD dwData, ULONG_PTR dwExtraInfo)
  mouse_event = user32.func("void __stdcall mouse_event(uint32 dwFlags, uint32 dx, uint32 dy, uint32 dwData, uintptr dwExtraInfo)");

  // void keybd_event(BYTE bVk, BYTE bScan, DWORD dwFlags, ULONG_PTR dwExtraInfo)
  keybd_event = user32.func("void __stdcall keybd_event(uint8 bVk, uint8 bScan, uint32 dwFlags, uintptr dwExtraInfo)");
  // SHORT VkKeyScanW(WCHAR ch) —— 把字符换算成 虚拟键码 + shift 状态
  VkKeyScanW = user32.func("int16 __stdcall VkKeyScanW(uint16 ch)");

  // 系统空闲检测：暂时停用 —— 怀疑 kernel32.load 在部分环境让整个模块加载失败
  // const LASTINPUTINFO = koffi.struct("LASTINPUTINFO_X", { cbSize: "uint32", dwTime: "uint32" });
  // GetLastInputInfo = user32.func("bool __stdcall GetLastInputInfo(_Inout_ LASTINPUTINFO_X *p)");
  // GetLastInputInfo.INFO = LASTINPUTINFO;
  // const kernel32 = koffi.load("kernel32.dll");
  // GetTickCount64 = kernel32.func("uint64 __stdcall GetTickCount64()");
} catch (e) {
  koffiError = String(e && e.message ? e.message : e);
}

export const mouseAvailable = () => !!SetCursorPos && !!mouse_event;

export const mouseError = () => koffiError;

// MOUSEEVENTF_*
const MOUSEEVENTF = {
  LEFTDOWN: 0x0002,
  LEFTUP: 0x0004,
  RIGHTDOWN: 0x0008,
  RIGHTUP: 0x0010,
  MIDDLEDOWN: 0x0020,
  MIDDLEUP: 0x0040,
  WHEEL: 0x0800,
  ABSOLUTE: 0x8000,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * 等用户停手再动手。
 *
 * 为什么必须有这一层：AI 移动鼠标 / 打字的时候，如果用户正在操作，
 * 光标会被抢走、按键会串到别的窗口。这不是理论风险 ——
 * 之前她真的在用户打字时 SetCursorPos，把输入焦点抢跑了。
 *
 * 实现选型：用 Electron 内置的 powerMonitor.getSystemIdleTime()。
 * **不要用 koffi 加载 kernel32 的 GetLastInputInfo** ——
 * 之前试过，koffi.load("kernel32.dll") 会让主进程静默崩溃（进程数掉到 1、无日志），
 * GetLastInputInfo 还要求 _Inout_ 而不是 _Out_，踩过两次。
 *
 * @param {number} idleMs    要等用户「安静」多少毫秒才算可以动手（默认 2000）
 * @param {number} maxWaitMs 最多等多久，超时就不动手（默认 15000）
 * @returns {{ok: boolean, waitedMs: number, reason?: string}}
 */
export async function waitUserIdle(idleMs = 2000, maxWaitMs = 15000) {
  const started = Date.now();
  const needSec = Math.max(0, Number(idleMs) || 0) / 1000;
  const capMs = Math.max(0, Number(maxWaitMs) || 0);

  // getSystemIdleTime 不可用就直接放行（比如非 Windows 平台或 Electron 版本太低）
  const idle = () => {
    try {
      const v = powerMonitor && typeof powerMonitor.getSystemIdleTime === "function"
        ? powerMonitor.getSystemIdleTime()
        : null;
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    } catch {
      return null;
    }
  };

  // 第一次就读不到 -> 环境不支持，不阻塞（但要留下痕迹，方便排查）
  if (idle() === null) {
    return {
      ok: true,
      waitedMs: 0,
      reason: "空闲检测不可用，直接执行",
      diag: "powerMonitor=" + (powerMonitor ? typeof powerMonitor : "undefined") +
            " hasFn=" + (powerMonitor && typeof powerMonitor.getSystemIdleTime === "function"),
    };
  }

  while (Date.now() - started < capMs) {
    const sec = idle();
    if (sec === null) return { ok: true, waitedMs: Date.now() - started };
    if (sec >= needSec) {
      return { ok: true, waitedMs: Date.now() - started };
    }
    await sleep(200);
  }

  return {
    ok: false,
    waitedMs: Date.now() - started,
    reason: "用户已经连续操作了 " + Math.round(capMs / 1000) + " 秒以上，我不抢鼠标键盘",
  };
}

/**
 * 逻辑坐标 → 物理坐标的倍率。
 *
 * 桌宠进程是 DPI-aware（per-monitor v2），SetCursorPos / GetCursorPos 收发的是
 * **物理像素**；而 electron 的 screen API、截图里的 display 边界、以及用户看到的
 * 一切都是**逻辑像素**（150% 缩放时物理 2560 对应逻辑 1707）。
 *
 * 不换算的实测后果：逻辑 (400,300) 会让光标落到物理 400 处，也就是逻辑 (267,200)，
 * 偏三分之一 —— 点哪儿都不对。
 */
function dpr(x, y) {
  try {
    const d = Number.isFinite(x) && Number.isFinite(y)
      ? screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) })
      : screen.getPrimaryDisplay();
    const f = Number(d && d.scaleFactor);
    return Number.isFinite(f) && f > 0 ? f : 1;
  } catch {
    return 1;
  }
}

/** 读光标位置 */
export function getCursorPos() {
  if (!GetCursorPos) return null;
  try {
    const p = {};
    GetCursorPos(p);
    // 系统给物理像素，对外统一逻辑像素（和 display.bounds 一套坐标系）
    const f = dpr(p.x, p.y);
    return { x: Math.round(p.x / f), y: Math.round(p.y / f) };
  } catch {
    return null;
  }
}

/**
 * 移动光标。默认是「划过去」——不是瞬移。
 *
 * 人手移动鼠标的四个特征，这里都还原了：
 *   1) 弧线轨迹：两点之间走二次贝塞尔，控制点垂直偏移 arc*距离（人手不会走绝对直线）
 *   2) 加减速：ease-in-out，起步慢 → 中间快 → 收尾慢
 *   3) 微颤：每步叠加 jitter 像素的随机抖动（手抖）
 *   4) 过冲：overshoot>0 时先冲过目标再回来（快速甩动的自然结果）
 *
 * 步数和时长都按距离自适应（Fitts 定律：远距离耗时更长、采样更密）。
 * smooth=false 才走瞬移。
 */
export async function moveTo(x, y, {
  smooth = true,
  steps = 0,
  durationMs = 0,
  arc = 0.18,
  jitter = 0.5,
  overshoot = 0,
} = {}) {
  if (!SetCursorPos) return { ok: false, error: "鼠标控制不可用：" + koffiError };

  // 对外收逻辑坐标、getCursorPos 也返回逻辑，轨迹全程按逻辑算；
  // 只在真正调 SetCursorPos 的那一刻乘倍率换成物理像素。
  // 之前是「起点逻辑 + 终点物理」混着算，距离和弧线都偏 1.5 倍。
  const lx = Math.round(Number(x) || 0);
  const ly = Math.round(Number(y) || 0);
  const f = dpr(lx, ly);
  const toPhys = (v) => Math.round(v * f);

  if (!smooth) {
    const ok = SetCursorPos(toPhys(lx), toPhys(ly));
    return { ok: !!ok, x: lx, y: ly, mode: "instant" };
  }

  const from = getCursorPos() || { x: lx, y: ly };
  const dx = lx - from.x;
  const dy = ly - from.y;
  const dist = Math.sqrt(dx * dx + dy * dy);

  // 近距离人手就是一个小跳，不画弧
  if (dist < 6) {
    SetCursorPos(toPhys(lx), toPhys(ly));
    return { ok: true, x: lx, y: ly, dist: Math.round(dist), mode: "tiny" };
  }

  // 步数：越远采样越密（6px 一步，12~90 步之间）
  const n = steps > 0 ? Math.max(3, Math.min(160, Math.round(steps))) : Math.max(30, Math.min(120, Math.round(dist / 4)));

  // 时长：Fitts 定律的粗略拟合。
  // 下限 700ms / 上限 1500ms —— 900~2600 太拖，180~900 太快，1500ms 封顶是肉眼能看清又不磨人的点。
  const dur = durationMs > 0 ? Math.max(60, Math.round(durationMs)) : Math.round(Math.min(1500, Math.max(700, 380 + dist * 0.72)));
  const gap = Math.max(9, Math.round(dur / n));

  // 弧线控制点：垂直于起终点连线，随机左右偏
  const ux = dx / dist;
  const uy = dy / dist;
  const nx = -uy;
  const ny = ux;
  const side = Math.random() < 0.5 ? -1 : 1;
  const bow = dist * arc * side;
  const cx = (from.x + lx) / 2 + nx * bow;
  const cy = (from.y + ly) / 2 + ny * bow;

  // 过冲终点（可选）
  let ex = lx;
  let ey = ly;
  if (overshoot > 0) {
    const over = Math.min(36, dist * overshoot);
    ex = lx + ux * over;
    ey = ly + uy * over;
  }

  const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const e = easeInOut(t);
    // 二次贝塞尔：P = (1-e)²·A + 2(1-e)e·C + e²·E
    const m = 1 - e;
    let px = m * m * from.x + 2 * m * e * cx + e * e * ex;
    let py = m * m * from.y + 2 * m * e * cy + e * e * ey;

    // 微颤（收尾那几步不抖，保证落点准）
    if (jitter > 0 && i < n - 1) {
      px += (Math.random() - 0.5) * jitter * 2;
      py += (Math.random() - 0.5) * jitter * 2;
    }

    SetCursorPos(toPhys(px), toPhys(py));
    if (gap) await sleep(gap);
  }

  // 精确落点：最后一帧一定在目标上，避免抖动留下误差
  SetCursorPos(toPhys(lx), toPhys(ly));

  return {
    ok: true,
    x: lx, y: ly,
    from: { x: from.x, y: from.y },
    distance: Math.round(dist),
    steps: n,
    durationMs: dur,
    arcOffset: Math.round(bow),
    mode: "glide",
  };
}

/** 点击。button: left/right/middle；clicks: 连击次数 */
export async function click({ x, y, button = "left", clicks = 1, holdMs = 30, moveFirst = true } = {}) {
  if (!mouse_event) return { ok: false, error: "鼠标控制不可用：" + koffiError };
  if (moveFirst && x != null && y != null) await moveTo(x, y);
  const b = String(button).toLowerCase();
  const down = b === "right" ? MOUSEEVENTF.RIGHTDOWN : b === "middle" ? MOUSEEVENTF.MIDDLEDOWN : MOUSEEVENTF.LEFTDOWN;
  const up = b === "right" ? MOUSEEVENTF.RIGHTUP : b === "middle" ? MOUSEEVENTF.MIDDLEUP : MOUSEEVENTF.LEFTUP;
  const n = Math.max(1, Math.min(3, Math.round(clicks)));
  for (let i = 0; i < n; i++) {
    mouse_event(down, 0, 0, 0, 0);
    if (holdMs) await sleep(holdMs);
    mouse_event(up, 0, 0, 0, 0);
    if (i < n - 1) await sleep(60);
  }
  return { ok: true, button: b, clicks: n };
}

// ---- 键盘 ----

const VK = {
  ENTER: 0x0D, TAB: 0x09, ESC: 0x1B, BACK: 0x08, DELETE: 0x2E,
  HOME: 0x24, END: 0x23, LEFT: 0x25, UP: 0x26, RIGHT: 0x27, DOWN: 0x28,
  CTRL: 0x11, SHIFT: 0x10, ALT: 0x12, SPACE: 0x20,
};

/** 按一下某个虚拟键（可选按住 shift / ctrl） */
async function tapKey(vk, { shift = false, ctrl = false, holdMs = 45 } = {}) {
  if (!keybd_event) return false;
  if (ctrl) keybd_event(VK.CTRL, 0, 0, 0);
  if (shift) keybd_event(VK.SHIFT, 0, 0, 0);
  keybd_event(vk, 0, 0, 0);
  if (holdMs) await sleep(holdMs);
  keybd_event(vk, 0, 0x0002, 0);   // KEYEVENTF_KEYUP
  if (shift) keybd_event(VK.SHIFT, 0, 0x0002, 0);
  if (ctrl) keybd_event(VK.CTRL, 0, 0x0002, 0);
  return true;
}

/**
 * 打一段文字。走 VkKeyScanW 把字符换成虚拟键码，再 keybd_event。
 *
 * 局限（写清楚免得踩坑）：
 *   · 只覆盖 ASCII 可见字符 + 换行/制表；中文需要 IME 或剪贴板，这里不做
 *   · 每个字符间隔 62~100ms（带随机抖动），比机器快打慢得多，但肉眼能看清一个个字符落下来
 *   · 24 个字符的网址约 2 秒打完
 */
/**
 * 剪贴板粘贴：给 typeText 处理非 ASCII（中文/emoji）用。
 *
 * 为什么必须这样：VkKeyScanW 只能把 ASCII 映射成虚拟键码，
 * 中文在 code > 0x7F 那里会被直接 continue 跳过 —— 之前的表现就是
 * 「让她在记事本里打中文，结果一个字都没进去」。
 * 用 base64 传文本，避开 PowerShell 单引号/反斜杠/中文转义的坑。
 */
async function pasteText(text) {
  const s = String(text || "");
  try {
    const { exec } = await import("node:child_process");
    const b64 = Buffer.from(s, "utf8").toString("base64");
    const ps = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; " +
      "Add-Type -AssemblyName System.Windows.Forms; " +
      "$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64 + "')); " +
      "Set-Clipboard -Value $t; " +
      "Start-Sleep -Milliseconds 150; " +
      "[System.Windows.Forms.SendKeys]::SendWait('^v'); " +
      "Start-Sleep -Milliseconds 250; " +
      "Write-Output 'pasted'";
    await new Promise((resolve, reject) => {
      exec(ps, { timeout: 12000, windowsHide: true, shell: "powershell.exe" }, (err, stdout) => {
        if (err) reject(err); else resolve(stdout);
      });
    });
    return { ok: true, typed: s.length, total: s.length, skipped: 0, method: "clipboard" };
  } catch (e) {
    return {
      ok: false,
      typed: 0, total: s.length, skipped: s.length,
      error: "剪贴板粘贴失败：" + String((e && e.message) || e),
      method: "clipboard",
    };
  }
}

export async function typeText(text, { charDelayMs = 62, jitterMs = 38 } = {}) {
  if (!keybd_event || !VkKeyScanW) return { ok: false, error: "键盘控制不可用：" + koffiError };
  const s = String(text || "");

  // 含非 ASCII（中文、全角标点、emoji）→ 整段走剪贴板粘贴。
  // 逐字打对这些字符无能为力，硬打只会「一个字都没进去」还白花时间。
  if (/[^\x00-\x7F]/.test(s)) {
    return await pasteText(s);
  }

  let typed = 0;

  for (const ch of s) {
    if (ch === "\n") { await tapKey(VK.ENTER); typed++; await sleep(charDelayMs); continue; }
    if (ch === "\t") { await tapKey(VK.TAB); typed++; await sleep(charDelayMs); continue; }

    const code = ch.codePointAt(0);
    if (code > 0x7F) continue;              // 非 ASCII 跳过
    const vkScan = VkKeyScanW(code);
    if (vkScan === -1) continue;
    const vk = vkScan & 0xFF;
    const shift = (vkScan & 0x100) !== 0;
    const ctrl = (vkScan & 0x200) !== 0;
    const alt = (vkScan & 0x400) !== 0;
    if (alt) continue;                       // 需要 AltGr 的组合，跳过

    await tapKey(vk, { shift, ctrl });
    typed++;
    await sleep(charDelayMs + Math.random() * jitterMs);
  }

  return { ok: true, typed, total: s.length, skipped: s.length - typed };
}

/** 按一个具名键（Enter / Tab / Esc / Backspace / Ctrl+A 等） */
export async function pressKey(name, { shift = false, ctrl = false } = {}) {
  if (!keybd_event) return { ok: false, error: "键盘控制不可用：" + koffiError };
  const k = String(name || "").trim().toUpperCase();
  if (k === "CTRL+A") { await tapKey(0x41, { ctrl: true }); return { ok: true, key: "Ctrl+A" }; }
  if (k === "CTRL+V") { await tapKey(0x56, { ctrl: true }); return { ok: true, key: "Ctrl+V" }; }
  if (k === "CTRL+C") { await tapKey(0x43, { ctrl: true }); return { ok: true, key: "Ctrl+C" }; }
  if (k === "CTRL+L") { await tapKey(0x4C, { ctrl: true }); return { ok: true, key: "Ctrl+L" }; }
  const vk = VK[k];
  if (!vk) return { ok: false, error: "不认识的键：" + name + "（可用：ENTER/TAB/ESC/BACK/DELETE/HOME/END/LEFT/UP/RIGHT/DOWN/SPACE/CTRL+A/CTRL+V/CTRL+L）" };

  // ENTER 单独处理：地址栏提交靠它，按住时间短了会被吞
  if (k === "ENTER") {
    await tapKey(vk, { holdMs: 90 });
    await sleep(120);
    // 再补一次：浏览器地址栏有时第一次回车只是「确认自动补全」而不是「跳转」
    await tapKey(vk, { holdMs: 90 });
    return { ok: true, key: "ENTER", times: 2 };
  }

  await tapKey(vk, { shift, ctrl });
  return { ok: true, key: k };
}

/** 滚轮。delta > 0 向上，< 0 向下 */
export async function scroll({ delta = 0, x, y } = {}) {
  if (!mouse_event) return { ok: false, error: "鼠标控制不可用：" + koffiError };
  if (x != null && y != null) await moveTo(x, y);
  const d = Math.round(Number(delta) || 0);
  // WHEEL 的 dwData 是有符号的“格数 * 120”
  const raw = d * 120;
  mouse_event(MOUSEEVENTF.WHEEL, 0, 0, raw >>> 0, 0);
  return { ok: true, delta: d };
}

/** 拖拽：按下 -> 分步移动 -> 松开 */
export async function drag({ fromX, fromY, toX, toY, button = "left", steps = 14, durationMs = 320, holdMs = 40 } = {}) {
  if (!mouse_event || !SetCursorPos) return { ok: false, error: "鼠标控制不可用：" + koffiError };
  const b = String(button).toLowerCase();
  const down = b === "right" ? MOUSEEVENTF.RIGHTDOWN : MOUSEEVENTF.LEFTDOWN;
  const up = b === "right" ? MOUSEEVENTF.RIGHTUP : MOUSEEVENTF.LEFTUP;

  await moveTo(fromX, fromY);
  mouse_event(down, 0, 0, 0, 0);
  if (holdMs) await sleep(holdMs);
  await moveTo(toX, toY, { smooth: true, steps, durationMs });
  if (holdMs) await sleep(holdMs);
  mouse_event(up, 0, 0, 0, 0);
  return { ok: true, from: { x: fromX, y: fromY }, to: { x: toX, y: toY } };
}

/**
 * 截屏。
 * @param {object} o
 * @param {number} [o.display]   显示器序号（0 = 主屏）
 * @param {object} [o.rect]      裁剪区域 {x,y,width,height}（屏幕坐标）
 * @param {number} [o.maxWidth]  最大输出宽度（等比缩放，默认 1600）
 * @param {string} [o.format]    png | jpeg（默认 png）
 * @param {number} [o.quality]   jpeg 质量 1-100
 */
export async function captureScreen({ display = 0, rect = null, maxWidth = 1600, format = "png", quality = 82 } = {}) {
  const displays = screen.getAllDisplays();
  const idx = Math.max(0, Math.min(displays.length - 1, Math.round(Number(display) || 0)));
  const disp = displays[idx];
  if (!disp) return { ok: false, error: "没有找到显示器 " + display };

  // desktopCapturer 按 display_id 匹配
  const wanted = String(disp.id);
  // thumbnailSize 必须是整数：disp.size 乘 scaleFactor 可能得到浮点数，
  // Electron 的 C++ 侧转换会抛 "Error processing argument at index 2"。
  const tw = Math.round(Math.min(3840, disp.size.width * (disp.scaleFactor || 1)));
  const th = Math.round(Math.min(2160, disp.size.height * (disp.scaleFactor || 1)));
  let sources = [];
  try {
    sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: tw, height: th },
    });
  } catch (e) {
    return { ok: false, error: "截屏失败：" + String(e && e.message ? e.message : e) };
  }

  let src = sources.find((s) => String(s.display_id) === wanted);
  if (!src) src = sources[idx] || sources[0];
  if (!src) return { ok: false, error: "没有拿到屏幕源" };

  let img = src.thumbnail;
  const full = img.getSize();

  // 局部裁剪
  if (rect && typeof rect === "object") {
    const sx = Math.max(0, Math.round(Number(rect.x) || 0));
    const sy = Math.max(0, Math.round(Number(rect.y) || 0));
    const sw = Math.max(1, Math.round(Number(rect.width) || 0));
    const sh = Math.max(1, Math.round(Number(rect.height) || 0));
    try {
      img = img.crop({
        x: Math.min(sx, full.width - 1),
        y: Math.min(sy, full.height - 1),
        width: Math.min(sw, full.width - sx),
        height: Math.min(sh, full.height - sy),
      });
    } catch (e) {
      return { ok: false, error: "裁剪失败：" + String(e && e.message ? e.message : e) };
    }
  }

  // 等比缩放
  const cur = img.getSize();
  const cap = Math.max(120, Math.min(4096, Math.round(Number(maxWidth) || 1600)));
  if (cur.width > cap) {
    const nh = Math.round((cur.height * cap) / cur.width);
    img = img.resize({ width: cap, height: Math.max(1, nh), quality: "good" });
  }

  const finalSize = img.getSize();
  const fmt = String(format).toLowerCase() === "jpeg" ? "jpeg" : "png";
  const buf = fmt === "jpeg" ? img.toJPEG(Math.max(1, Math.min(100, Math.round(quality)))) : img.toPNG();

  return {
    ok: true,
    format: fmt,
    width: finalSize.width,
    height: finalSize.height,
    // base64（不带 data: 前缀，前端自己拼）
    data: buf.toString("base64"),
    bytes: buf.length,
    display: idx,
    displayBounds: disp.bounds,
    displayScaleFactor: disp.scaleFactor,
    allDisplays: displays.map((d, k) => ({ index: k, id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor })),
  };
}

/** 供 IPC 层直接用的统一入口 */
export function makeHooks({ log = () => {} } = {}) {
  return {
    captureScreen: async (opts) => {
      const r = await captureScreen(opts || {});
      if (r.ok) log("[screen]", "截屏 " + r.width + "x" + r.height + " " + r.format + " " + Math.round(r.bytes / 1024) + "KB");
      else log("[screen]", "截屏失败", r.error);
      return r;
    },

    /** 键盘：{ action: "type", text } 或 { action: "key", name } */
    keyboardControl: async ({ action = "type", text, name, shift, ctrl } = {}) => {
      const a = String(action).toLowerCase();
      try {
        if (a === "type") {
          const r = await typeText(text);
          log("[keyboard]", "打字 " + (r.typed || 0) + "/" + (r.total || 0));
          return r;
        }
        if (a === "key") {
          const r = await pressKey(name, { shift, ctrl });
          log("[keyboard]", "按键 " + (name || "?") + " → " + (r.ok ? "OK" : "失败"));
          return r;
        }
        return { ok: false, error: "不支持的键盘动作：" + action + "（可用：type/key）" };
      } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        log("[keyboard]", "失败", msg);
        return { ok: false, error: msg };
      }
    },

    mouseControl: async ({ action = "pos", ...rest } = {}) => {
      const a = String(action).toLowerCase();
      try {
        if (a === "pos") return { ok: true, ...getCursorPos() };
        if (a === "move") return await moveTo(rest.x, rest.y, rest);
        if (a === "click") return await click(rest);
        if (a === "scroll") return await scroll(rest);
        if (a === "drag") return await drag(rest);
        return { ok: false, error: "不支持的鼠标动作：" + action + "（可用：pos/move/click/scroll/drag）" };
      } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        log("[mouse]", "动作 " + a + " 失败", msg);
        return { ok: false, error: msg };
      }
    },

    /** 系统空闲时长（毫秒），-1 表示拿不到 */
    idleMs: async () => {
      try { return { ok:true, idleMs: powerMonitor.getSystemIdleTime() * 1000 }; }
      catch { return { ok:false, idleMs:-1 }; }
    },

    screenInfo: async () => ({
      ok: true,
      mouse: { available: mouseAvailable(), error: koffiError || undefined, cursor: getCursorPos() },
      displays: screen.getAllDisplays().map((d, k) => ({ index: k, id: d.id, bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor })),
      cursor: getCursorPos(),
    }),
  };
}
