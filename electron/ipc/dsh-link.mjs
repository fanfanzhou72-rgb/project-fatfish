// IPC · DSH 联动域：工作模式的位置/露出比例/移动时长/缓动曲线
//
// 约定（同 physics.mjs）：
//   cfg.dshLink 是唯一真源 { moveMs, reveal, easing }
//   菜单改 → 写 cfg → saveCfg → 下次进工作模式生效
//   渲染层不需要参与：窗口移动完全由主进程做
import { ipcMain } from "electron";

/** 缓动曲线：都是 ease 家族，区别在「起停有多软」 */
export const EASINGS = {
  // 两端对称减速，中段最快 —— 「飘过去」的感觉
  easeInOutCubic: (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
  // 两端更慢，中段更冲 —— 起停最软，默认值
  easeInOutQuint: (t) => (t < 0.5 ? 16 * Math.pow(t, 5) : 1 - Math.pow(-2 * t + 2, 5) / 2),
  // 起步最快、收尾慢 —— 老版本用的，收尾会显得「突然停住」
  easeOutCubic: (t) => 1 - Math.pow(1 - t, 3),
  // 冲过头再弹回来一点点
  easeOutBack: (t) => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); },
};

export const EASING_LABEL = {
  easeInOutQuint: "柔起柔停（推荐）",
  easeInOutCubic: "对称缓动",
  easeOutCubic: "快起慢停",
  easeOutBack: "轻微回弹",
};

export const DSH_DEFAULTS = Object.freeze({
  moveMs: 520,          // 窗口移动时长（毫秒）
  reveal: 67,           // 屏幕内露出比例（%），100 = 完全不出屏
  easing: "easeInOutQuint",
});

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/** 把任意来源（旧 cfg / 菜单 / IPC）洗成合法值 */
export function normalizeDshLink(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const ms = Number(r.moveMs);
  const rv = Number(r.reveal);
  return {
    moveMs: Number.isFinite(ms) ? clamp(Math.round(ms), 120, 1500) : DSH_DEFAULTS.moveMs,
    reveal: Number.isFinite(rv) ? clamp(Math.round(rv), 40, 100) : DSH_DEFAULTS.reveal,
    easing: Object.prototype.hasOwnProperty.call(EASINGS, r.easing) ? r.easing : DSH_DEFAULTS.easing,
  };
}

export function register(ctx) {
  const log = (...a) => ctx.log("[dsh-link]", ...a);

  const get = () => normalizeDshLink(ctx.getCfg().dshLink);

  const set = (patch) => {
    const next = normalizeDshLink({ ...get(), ...(patch || {}) });
    const cfg = ctx.getCfg();
    cfg.dshLink = next;
    try { ctx.saveCfg(); } catch {}
    log("参数", JSON.stringify(next));
    return next;
  };

  /** 右键菜单里的「DSH 联动 ▸」 */
  const menu = () => {
    const cur = get();
    return [
      {
        type: "slider", label: "移动时长", min: 120, max: 1500, step: 20,
        value: cur.moveMs, unit: "ms",
        onChange: (v) => { try { set({ moveMs: Math.round(v) }); } catch (e) { log("改时长失败", String(e)); } },
      },
      {
        type: "slider", label: "屏幕内露出", min: 40, max: 100, step: 1,
        value: cur.reveal, unit: "%",
        onChange: (v) => { try { set({ reveal: Math.round(v) }); } catch (e) { log("改露出失败", String(e)); } },
      },
      { type: "separator" },
      { label: "缓动曲线", enabled: false },
      ...Object.keys(EASINGS).map((k) => ({
        label: EASING_LABEL[k],
        type: "radio",
        checked: cur.easing === k,
        click: () => { try { set({ easing: k }); } catch (e) { log("改曲线失败", String(e)); } },
      })),
      { type: "separator" },
      {
        label: "预览移动（走一遍右下角）",
        click: () => { try { ctx.previewDshMove && ctx.previewDshMove(); } catch (e) { log("预览失败", String(e)); } },
      },
      {
        label: "恢复到默认值",
        click: () => { try { set(DSH_DEFAULTS); } catch (e) { log("恢复默认失败", String(e)); } },
      },
    ];
  };

  ipcMain.handle("dsh-link:get", () => get());
  ipcMain.handle("dsh-link:set", (_e, patch) => set(patch));

  ctx.getDshLink = get;
  ctx.setDshLink = set;
  ctx.dshLinkMenu = menu;
  ctx.dshLinkEase = (name) => EASINGS[name] || EASINGS[DSH_DEFAULTS.easing];

  log("就绪 · 默认", JSON.stringify(DSH_DEFAULTS));
  return { get, set, menu };
}
