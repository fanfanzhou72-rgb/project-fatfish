// IPC · 摄像头面捕域（cfg.faceTracking 是唯一真源）
//
// 约定与 physics 域一致：
//   主进程持有开关与参数（cfg.faceTracking / cfg.faceTrack），改完落盘 + 推 face:change；
//   渲染进程只负责「按配置开/关、跑、把真实状态报回来」。
//   状态回流：渲染进程 send("face:status", {status,label,detail,fps,delegate}) → 这里存下来
//   给菜单/托盘显示，并且首次进入错误态时弹一次原生提示（不重复弹）。
//
// 隐私：推理全在渲染进程里用本地 wasm + 本地 .task 跑，主进程不碰画面、不落盘、不上传。
import { ipcMain, dialog } from "electron";

export const FACE_FPS_CHOICES = [15, 20, 30];
export const FACE_GAIN_CHOICES = [0.6, 1, 1.4];

export const FACE_DEFAULTS = Object.freeze({
  detectFps: 15,   // 检测频率（不是渲染帧率）：人类头动没那么快，15fps 足够
  head: 1,         // 头部灵敏度倍率
  eye: 1,          // 眼球灵敏度倍率
  mouth: 1,        // 口型灵敏度倍率
});

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const num = (v, d, lo, hi) => {
  const n = Number(v);
  return Number.isFinite(n) ? clamp(n, lo, hi) : d;
};

export function normalizeFaceCfg(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const fps = Number(r.detectFps);
  return {
    detectFps: FACE_FPS_CHOICES.includes(fps) ? fps : FACE_DEFAULTS.detectFps,
    head: num(r.head, FACE_DEFAULTS.head, 0.4, 2),
    eye: num(r.eye, FACE_DEFAULTS.eye, 0.4, 2),
    mouth: num(r.mouth, FACE_DEFAULTS.mouth, 0.4, 2),
  };
}

const ERR = new Set(["no-camera", "denied", "busy", "no-model", "error"]);

export function registerFace(ctx) {
  const log = (...a) => ctx.log("[face]", ...a);

  const ensure = () => {
    const cfg = ctx.getCfg();
    if (typeof cfg.faceTracking !== "boolean") {
      cfg.faceTracking = false;      // 默认关：老 cfg 没有这一项就补 false
      ctx.saveCfg();
      log("cfg.faceTracking 初始化", cfg.faceTracking, "（默认关）");
    }
    cfg.faceTrack = normalizeFaceCfg(cfg.faceTrack);
    return cfg;
  };

  let status = {
    status: "off", label: "已关闭", detail: "", enabled: false,
    fps: 0, delegate: "", modelLoaded: false, at: Date.now(),
  };
  let notified = "";          // 已经弹过提示的错误态（同一个状态只弹一次）

  const push = (why) => {
    const cfg = ensure();
    const win = ctx.getWin && ctx.getWin();
    const payload = { enabled: !!cfg.faceTracking, cfg: cfg.faceTrack, why };
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send("face:change", payload);
    log("→ 渲染进程 face:change", JSON.stringify(payload));
    if (ctx.refreshMenu) ctx.refreshMenu();
  };

  const set = (patch) => {
    const cfg = ensure();
    const before = { enabled: !!cfg.faceTracking, ...cfg.faceTrack };
    if (patch && typeof patch === "object") {
      if ("enabled" in patch) cfg.faceTracking = !!patch.enabled;
      cfg.faceTrack = normalizeFaceCfg({ ...cfg.faceTrack, ...patch });
    }
    ctx.saveCfg();
    const after = { enabled: !!cfg.faceTracking, ...cfg.faceTrack };
    const changed = Object.keys(after).filter((k) => before[k] !== after[k]);
    log("写入 cfg", JSON.stringify(after), "| 变更", changed.length ? changed.join(",") : "(无)");
    if (changed.length) push("cfg");
    return { ok: true, enabled: !!cfg.faceTracking, cfg: cfg.faceTrack, changed };
  };

  // ---- IPC ----
  ipcMain.handle("face:get", () => {
    const cfg = ensure();
    log("下发", JSON.stringify({ enabled: !!cfg.faceTracking, cfg: cfg.faceTrack, status: status.status }));
    return {
      ok: true,
      enabled: !!cfg.faceTracking,
      cfg: cfg.faceTrack,
      status: status.status,
      detail: status.detail,
      state: status,
      privacy: "全部本地 WASM 推理：画面不出进程，不落盘、不上传",
    };
  });

  ipcMain.handle("face:set", (_e, patch) => {
    const r = set(patch);
    log("IPC 设置", JSON.stringify(patch), "->", JSON.stringify(r));
    return r;
  });

  // 渲染进程报真实状态（运行中 / 无摄像头 / 无权限 …）
  ipcMain.on("face:status", (_e, d) => {
    if (!d || typeof d !== "object") return;
    const prev = status.status;
    status = {
      status: String(d.status || "off"),
      label: String(d.label || "已关闭"),
      detail: String(d.detail || ""),
      enabled: !!d.enabled,
      fps: Number(d.fps) || 0,
      delegate: String(d.delegate || ""),
      modelLoaded: !!d.modelLoaded,
      at: Date.now(),
    };
    const line = JSON.stringify({ status: status.status, label: status.label, fps: status.fps, delegate: status.delegate, modelLoaded: status.modelLoaded, detail: status.detail });
    if (prev !== status.status) log("渲染进程状态", prev, "->", status.status, line);
    else log("渲染进程状态", line);

    // 明确提示：首次进入错误态才弹，避免每次 3s 上报都弹一次
    if (ERR.has(status.status) && notified !== status.status + status.detail) {
      notified = status.status + status.detail;
      showError(status);
    }
    if (!ERR.has(status.status)) notified = "";
    if (ctx.refreshMenu) ctx.refreshMenu();
  });

  ipcMain.on("face:probe", (_e, d) => log("渲染进程采样", JSON.stringify(d)));

  function showError(st) {
    const win = ctx.getWin && ctx.getWin();
    const opts = {
      type: "warning",
      title: "摄像头面捕",
      message: "面捕已自动关闭：" + st.label,
      detail: (st.detail || "摄像头不可用") +
        "\n\n已自动回落为关闭状态，桌宠其它功能不受影响。" +
        "\n可以在「面捕」菜单里再试一次，或先检查系统隐私设置里的摄像头权限。",
      buttons: ["知道了"],
      noLink: true,
    };
    try {
      if (win && !win.isDestroyed()) dialog.showMessageBox(win, opts);
      else dialog.showMessageBox(opts);
    } catch (e) { log("提示框失败", String(e)); }
  }

  // 给菜单用：发一条命令到渲染进程（重标定等）
  const sendCmd = (cmd) => {
    const win = ctx.getWin && ctx.getWin();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false;
    win.webContents.send("face:cmd", cmd);
    log("→ 渲染进程 face:cmd", JSON.stringify(cmd));
    return true;
  };

  const menu = () => {
    const cfg = ensure();
    const on = !!cfg.faceTracking;
    const running = status.status === "running";
    const gain = (key, label) => ({
      label: label + " ▸ 当前 ×" + cfg.faceTrack[key].toFixed(1),
      submenu: FACE_GAIN_CHOICES.map((v) => ({
        label: "×" + v.toFixed(1),
        type: "radio",
        checked: Math.abs(cfg.faceTrack[key] - v) < 1e-6,
        click: () => set({ [key]: v }),
      })),
    });
    return [
      { label: "状态：" + status.label + (running && status.fps ? " · 检测 " + status.fps + " fps" : ""), enabled: false },
      { type: "separator" },
      { label: on ? "关闭面捕" : "开启面捕", type: "checkbox", checked: on, click: () => set({ enabled: !on }) },
      {
        label: "检测帧率 ▸ 当前 " + cfg.faceTrack.detectFps + " fps",
        enabled: on,
        submenu: FACE_FPS_CHOICES.map((f) => ({
          label: f + " fps",
          type: "radio",
          checked: cfg.faceTrack.detectFps === f,
          click: () => set({ detectFps: f }),
        })),
      },
      gain("head", "头部灵敏度"),
      gain("mouth", "口型灵敏度"),
      gain("eye", "眼球灵敏度"),
      { type: "separator" },
      { label: "重新标定（正面看屏幕 2 秒）", enabled: running, click: () => sendCmd({ kind: "calibrate" }) },
      { label: "校准中立位（坐正后点一下）", click: () => {
        const w = ctx.getWin && ctx.getWin();
        if (w && !w.isDestroyed()) w.webContents.send("pet:command", { kind: "face-calibrate" });
        log("[face] 已请求校准中立位");
      } },
    { label: "查看面捕诊断…", click: () => showDiagnostics(cfg) },
      { type: "separator" },
      { label: "隐私：本地 WASM 推理，画面不出进程", enabled: false },
    ];
  };

  function showDiagnostics(cfg) {
    const win = ctx.getWin && ctx.getWin();
    const detail = [
      "开关：cfg.faceTracking = " + !!cfg.faceTracking,
      "状态：" + status.label + (status.detail ? "（" + status.detail + "）" : ""),
      "检测帧率：cfg " + cfg.faceTrack.detectFps + " fps" + (status.fps ? " · 实测 " + status.fps + " fps" : ""),
      "推理后端：delegate = " + (status.delegate || "-") + " · 模型已加载 = " + (status.modelLoaded ? "是" : "否"),
      "灵敏度：头 ×" + cfg.faceTrack.head + " / 口 ×" + cfg.faceTrack.mouth + " / 眼 ×" + cfg.faceTrack.eye,
      "摄像头采集：640×480（1920×1080 YUY2 会顶爆 USB 带宽，实测会抓帧失败）",
      "",
      "隐私：MediaPipe 在渲染进程里用本地 wasm 推理 ",
      "（dist/wasm + dist/models/face_landmarker.task），",
      "画面帧不写盘、不出进程、不上传。",
      "",
      "配置文件：" + (ctx.getCfgPath ? ctx.getCfgPath() : "(未知)"),
    ].join("\n");
    const opts = { type: "info", title: "摄像头面捕 · 诊断", message: "面捕诊断", detail, buttons: ["关闭"], noLink: true };
    try {
      if (win && !win.isDestroyed()) dialog.showMessageBox(win, opts);
      else dialog.showMessageBox(opts);
    } catch (e) { log("诊断框失败", String(e)); }
  }

  ensure();
  log("IPC 就绪 face:get / face:set / face:status · 菜单「面捕」· 默认关");

  return { menu, status: () => status, set, sendCmd };
}
