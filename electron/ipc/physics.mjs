// IPC · 物理域：参数读写 + 右键菜单「物理 ▸」子菜单
//
// 约定：
//   cfg.physics 是唯一真源（{ mode, fps, strength, wind, dragging, freeze }）。
//   菜单改 → 写 cfg → saveCfg → 推给渲染进程即时生效；重启从 cfg 恢复。
//   渲染进程也可以用 window.petPhysics.set(patch) 反向改（调试面 / 自动化验收用）。
//
// 菜单项是原生 Menu，没有滑块，所以 0~100 的项用 10 一档的 radio 呈现；
// 需要任意值（比如验收里的 25）走 window.petPhysics.set 或直接改 cfg。
import { ipcMain } from "electron";

export const PHYSICS_FPS_CHOICES = [0, 30, 60, 120];

export const PHYSICS_DEFAULTS = Object.freeze({
  // 默认 legacy：dist 自身就是固定步长 + 插值（physics3.json Meta.Fps=60），与 VTS 同款。
  // bridge 会在这之上再插一层，实测让 LArm/RHand 等输出一抽一抽。
  mode: "legacy",
  fps: 60,          // 0 = 同步（每渲染帧一步）
  strength: 60,     // 物理强度 0~100（2026-11-26 定稿 50 → 60）
  wind: 40,         // 风力 0~100（2026-11-26 定稿 0 → 40）
  dragging: 40,     // 拖拽强度 0~100（2026-11-26 定稿 60 → 40）
  freeze: false,    // 调试：停止推进物理
});

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function slider(v, dflt) {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return dflt;
  return clamp(Math.round(n), 0, 100);
}

/** 把任意来源（旧 cfg / 菜单 / IPC）洗成合法值 */
export function normalizePhysics(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const fpsRaw = Number(r.fps);
  const fps = PHYSICS_FPS_CHOICES.includes(fpsRaw) ? fpsRaw
    : PHYSICS_FPS_CHOICES.includes(Number(r.physicsFPS)) ? Number(r.physicsFPS)
      : PHYSICS_DEFAULTS.fps;
  return {
    // 注意：不能写成 r.mode === "legacy" ? ... : "bridge"，那样空配置会永远落到 bridge，
    // 默认值形同虚设（之前手抖就是因为这个：主进程把 bridge 下发了下去）。
    mode: (r.mode ?? PHYSICS_DEFAULTS.mode) === "legacy" ? "legacy" : "bridge",
    fps,
    strength: r.strength == null ? PHYSICS_DEFAULTS.strength : slider(r.strength, PHYSICS_DEFAULTS.strength),
    wind: r.wind == null ? PHYSICS_DEFAULTS.wind : slider(r.wind, PHYSICS_DEFAULTS.wind),
    dragging: r.dragging == null ? PHYSICS_DEFAULTS.dragging : slider(r.dragging, PHYSICS_DEFAULTS.dragging),
    freeze: !!r.freeze,
  };
}

/** 0~100 → 强度倍率（和渲染侧同一套公式：(x/50)^2 clamp 0.05~4） */
export function strengthMultOf(strength) {
  const s = clamp(Number(strength) || 0, 0, 100);
  const k = s / 50;
  return clamp(k * k, 0.05, 4);
}

const LABEL = { strength: "物理强度", wind: "风力", dragging: "拖拽强度" };

function pushToRenderer(ctx, next, what) {
  const win = ctx.getWin && ctx.getWin();
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send("physics:change", next);
  ctx.log("[physics] → 渲染进程 physics:change", JSON.stringify(next), "·", what);
}

/** 写 cfg + 落盘 + 推给渲染进程 */
export function setPhysics(ctx, patch) {
  const cfg = ctx.getCfg();
  const before = normalizePhysics(cfg.physics);
  const next = normalizePhysics({ ...before, ...(patch || {}) });
  cfg.physics = next;
  ctx.saveCfg();
  const diff = Object.keys(next).filter((k) => before[k] !== next[k]);
  ctx.log("[physics] 写入 cfg", JSON.stringify(next),
    "| 变更", diff.length ? diff.join(",") : "(无)", "| 强度倍率", strengthMultOf(next.strength).toFixed(3));
  const win = ctx.getWin && ctx.getWin();
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send("physics:change", next);
  }
  if (ctx.refreshMenu) ctx.refreshMenu();
  return { ok: true, physics: next, strengthMult: +strengthMultOf(next.strength).toFixed(4), changed: diff };
}

/**
 * 生成「物理 ▸」子菜单。
 * ctx 需要：getCfg / saveCfg / getWin / log / refreshMenu
 */
export function physicsMenu(ctx) {
  const cur = normalizePhysics(ctx.getCfg().physics);
  const apply = (patch) => setPhysics(ctx, patch);

  const build = (key) => {
    const items = [];
    for (let v = 0; v <= 100; v += 10) {
      items.push({
        label: key === "strength" ? v + "（×" + strengthMultOf(v).toFixed(2) + "）" : String(v),
        type: "radio",
        checked: Number(cur[key]) === v,
        click: () => apply({ [key]: v }),
      });
    }
    return items;
  };

  const fpsItems = PHYSICS_FPS_CHOICES.map((f) => ({
    label: f === 0 ? "同步渲染帧率（不插值）" : f + " Hz（固定步长 + 插值）",
    type: "radio",
    checked: Number(cur.fps) === f,
    click: () => apply({ fps: f }),
  }));

  return [
    { label: LABEL.strength + " ▸ 当前 " + cur.strength, submenu: build("strength") },
    { label: LABEL.wind + " ▸ 当前 " + cur.wind, submenu: build("wind") },
    { label: LABEL.dragging + " ▸ 当前 " + cur.dragging, submenu: build("dragging") },
    { type: "separator" },
    { label: "解算帧率 ▸ 当前 " + (cur.fps === 0 ? "同步" : cur.fps + "Hz"), submenu: fpsItems },
    { type: "separator" },
    { label: cur.freeze ? "恢复物理推进" : "冻结物理（调试）", click: () => apply({ freeze: !cur.freeze }) },
    { label: "恢复物理默认值", click: () => apply({ ...PHYSICS_DEFAULTS }) },
  ];
}

export function register(ctx) {
  const log = (...a) => ctx.log("[physics]", ...a);

  ipcMain.handle("physics:get", () => {
    const cfg = ctx.getCfg();
    const cur = normalizePhysics(cfg.physics);
    cfg.physics = cur;
    log("下发", JSON.stringify(cur), "| 强度倍率", strengthMultOf(cur.strength).toFixed(3));
    return { ok: true, physics: cur, strengthMult: +strengthMultOf(cur.strength).toFixed(4) };
  });

  ipcMain.handle("physics:set", (_e, patch) => {
    const r = setPhysics(ctx, patch);
    log("IPC 设置", JSON.stringify(patch), "->", JSON.stringify(r.physics), "changed", r.changed.join(",") || "(无)");
    return r;
  });

  // 渲染进程上报探测到的实际行为（验收/排查用；只打日志，不进 cfg）
  ipcMain.on("physics:probe", (_e, d) => log("渲染进程探测", JSON.stringify(d)));

  log("IPC 就绪 physics:get / physics:set · 菜单「物理 ▸」");
}
