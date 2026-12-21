// IPC · 尺寸域：自定义大小（右键菜单 / 滚轮 / 配置记忆）
// 基准尺寸 420x620 对应 scale=1；缩放以窗口中心为锚点，避免放大后跑出屏幕。
import { ipcMain, screen } from "electron";

const BASE_W = 420;
const BASE_H = 620;
const MIN_SCALE = 0.4;
const MAX_SCALE = 3;
/** 菜单与滚轮共用的档位（等比，不要用等差，视觉上才均匀） */
const STEPS = [0.5, 0.6, 0.75, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2, 2.5, 3];

const clampScale = (v) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number(v) || 1));

export function register(ctx) {
  const log = (...a) => ctx.log("[size]", ...a);

  const get = () => {
    const cfg = ctx.getCfg();
    const win = ctx.getWin();
    const b = win && !win.isDestroyed() ? win.getBounds() : null;
    return { scale: Number(cfg.scale) || 1, bounds: b, base: { w: BASE_W, h: BASE_H } };
  };

  const apply = (rawScale, opts) => {
    const s = clampScale(rawScale);
    const cfg = ctx.getCfg();
    cfg.scale = s;
    try { ctx.saveCfg(); } catch {}
    const win = ctx.getWin();
    if (!win || win.isDestroyed()) return { ok: false, scale: s };
    const b = win.getBounds();
    const w = Math.round(BASE_W * s);
    const h = Math.round(BASE_H * s);
    // 以中心为锚点：放大时向两侧扩，不会突然往右下角跑
    let x = Math.round(b.x + (b.width - w) / 2);
    let y = Math.round(b.y + (b.height - h) / 2);
    // 夹回工作区
    try {
      const wa = screen.getDisplayNearestPoint({ x, y }).workArea;
      x = Math.max(wa.x, Math.min(x, wa.x + wa.width - w));
      y = Math.max(wa.y, Math.min(y, wa.y + wa.height - h));
    } catch {}
    win.setBounds({ x, y, width: w, height: h });
    ctx.invalidatePointer && ctx.invalidatePointer();
    if (!opts || !opts.silent) log("尺寸 " + Math.round(s * 100) + "%", JSON.stringify(win.getBounds()));
    return { ok: true, scale: s, bounds: win.getBounds() };
  };

  const step = (dir) => {
    const cur = Number(ctx.getCfg().scale) || 1;
    let i = STEPS.findIndex((v) => v >= cur - 0.001);
    if (i < 0) i = STEPS.indexOf(1);
    i = Math.max(0, Math.min(STEPS.length - 1, i + (dir > 0 ? 1 : -1)));
    return apply(STEPS[i]);
  };

  ipcMain.handle("size:get", () => get());
  ipcMain.handle("size:set", (_e, s) => apply(s));
  ipcMain.handle("size:step", (_e, dir) => step(dir));

  // 供菜单与启动恢复复用
  ctx.setScale = (s) => apply(s);
  ctx.scaleStep = (d) => step(d);
  ctx.scaleGet = get;
  ctx.scaleSteps = STEPS;

  // 启动时按配置恢复（窗口已由 main.js 建好）
  const s0 = Number(ctx.getCfg().scale) || 1;
  if (Math.abs(s0 - 1) > 0.001) setTimeout(() => apply(s0, { silent: true }), 300);

  return { apply, step, get };
}
