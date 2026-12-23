// IPC · 窗口交互域：穿透(hover) / 拖动 / 尺寸 / 右键菜单 / 渲染进程就绪上报
import { ipcMain, screen, Menu, desktopCapturer } from "electron";

export function register(ctx) {
  // 悬停命中：渲染进程读回像素 alpha 后告诉我们「光标压没压在角色身上」
  ipcMain.on("pet:hover", (_e, hit) => {
    const h = !!hit;
    ctx.setHoverHit(h);
    if (ctx.getDrag()) {
      ctx.log("hover", h, "被拖动锁定，忽略");
      return;
    }
    ctx.setIgnore(!h, h ? "hover-on-body" : "hover-transparent");
    ctx.applyFps(h ? "hover-on-body" : "hover-transparent");
  });

  // 拖动：按下记锚点，移动按屏幕坐标位移，松手写配置
  ipcMain.on("pet:drag-start", () => {
    const win = ctx.getWin();
    if (!win || win.isDestroyed()) return;
    if (ctx.getCfg && ctx.getCfg().fixedPos) { ctx.log("固定位置中，忽略拖动"); return; }
    const pt = screen.getCursorScreenPoint();
    const b = win.getBounds();
    ctx.setDrag({ cx: pt.x, cy: pt.y, x: b.x, y: b.y, w: b.width, h: b.height });
    ctx.touchInteraction();
    ctx.setIgnore(false, "drag-start");
    ctx.applyFps("drag-start");
    ctx.log("drag start ptr", pt.x + "," + pt.y, "win", b.x + "," + b.y);
  });

  ipcMain.on("pet:drag-move", (_e, sx, sy) => {
    const drag = ctx.getDrag();
    const win = ctx.getWin();
    if (!drag || !win || win.isDestroyed()) return;
    if (typeof sx !== "number" || typeof sy !== "number") return;
    win.setBounds({
      x: Math.round(drag.x + (sx - drag.cx)),
      y: Math.round(drag.y + (sy - drag.cy)),
      width: drag.w,
      height: drag.h,
    });
    ctx.touchInteraction();
  });

  ipcMain.on("pet:drag-end", () => {
    if (!ctx.getDrag()) return;
    ctx.setDrag(null);
    const win = ctx.getWin();
    if (!win || win.isDestroyed()) return;
    const [x, y] = win.getPosition();
    const b = win.getBounds();
    const cfg = ctx.getCfg();
    // 校验一下再存：user 拖完窗口位置一定是合法的（拖不出屏），
    // 但如果这个事件是 work-mode 切换过程中误触发的，getPosition() 会拿到中间值。
    const wa = screen.getDisplayNearestPoint({ x, y }).workArea;
    const TOL = 40;
    const ok = x >= wa.x - TOL && y >= wa.y - TOL
      && x + b.width <= wa.x + wa.width + TOL
      && y + b.height <= wa.y + wa.height + TOL;
    if (!ok) {
      ctx.log("drag end 位置异常，跳过写配置", x + "," + y, b.width + "x" + b.height);
      ctx.setDrag(null);
      return;
    }
    cfg.x = x; cfg.y = y;   // 只存位置；尺寸存逻辑值（实际 bounds 含系统边框，回写会漂移）
    ctx.saveCfg();
    ctx.touchInteraction();
    ctx.invalidatePointer();   // 窗口挪了，让主进程下一轮重发一次相对坐标
    ctx.log("drag end -> cfg", x + "," + y, "实际", b.width + "x" + b.height, "saved", ctx.getCfgPath());
    ctx.applyFps("drag-end");
  });

  // ---- 液态玻璃：抓桌面截图当玻璃的"背后内容" ----
  // 透明窗口的 backdrop-filter 采样不到桌面（那是别的进程的像素），
  // 所以要真玻璃就得自己抓一张，贴到面板底下再模糊/折射。
  ipcMain.handle("glass:capture-desktop", async () => {
    try {
      const d = screen.getPrimaryDisplay();
      const { width, height } = d.size;
      const scale = d.scaleFactor || 1;
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) },
      });
      if (!sources.length) return { ok: false, error: "没有可用的屏幕源" };
      const src = sources[0];
      const img = src.thumbnail;
      const png = img.toPNG();
      return {
        ok: true,
        dataUrl: "data:image/png;base64," + png.toString("base64"),
        screen: { x: d.bounds.x, y: d.bounds.y, w: width, h: height, scale },
      };
    } catch (e) {
      ctx.log("抓桌面失败", String(e));
      return { ok: false, error: String(e) };
    }
  });

  // 右键：默认交给渲染层画 HTML 菜单（毛玻璃 + 动画），
  // 渲染层没接管时回落到原生菜单，功能不会丢。
  ipcMain.on("pet:context-menu", () => {
    // 菜单已去掉 → 右键直接打开「控制台」窗口
    try {
      // 老菜单时代这里有 setIgnore(false)+touchInteraction；删菜单时一起删了 → 补回来（不然有可能卡在穿透/低帧）
      const win = ctx.getWin();
      if (win && !win.isDestroyed()) { ctx.setIgnore(false, "context-menu"); ctx.touchInteraction(); }
      if (ctx.openConsole) ctx.openConsole(); else ctx.log("ctx.openConsole 不存在");
    } catch (e) { ctx.log("右键打开控制台失败", String(e)); }
  });

  // 调整窗口大小（缩放模型时用，本轮不改尺寸）
  ipcMain.on("pet:resize", (_e, w, h) => {
    const win = ctx.getWin();
    if (!win || win.isDestroyed()) return;
    const bw = Math.round(w), bh = Math.round(h);
    const [x, y] = win.getPosition();
    win.setBounds({ x, y, width: bw, height: bh });
    const b = win.getBounds();
    const cfg = ctx.getCfg();
    cfg.width = bw; cfg.height = bh;   // 存请求值，同 createWin 的规则
    ctx.saveCfg();
    ctx.log("resize -> 请求", bw + "x" + bh, "实际", b.width + "x" + b.height);
  });

  // 渲染进程就绪（含 reload 之后）：主动上报一次自己当前的 hover 状态，
  // 主进程收到即应用，避免 reload 后卡在旧的穿透状态。
  ipcMain.on("pet:ready", (_e, s) => {
    const win = ctx.getWin();
    if (!win || win.isDestroyed()) return;
    ctx.resetIgnore();
    ctx.invalidatePointer();
    ctx.setHoverHit(false);
    ctx.setIgnore(true, "renderer-ready");   // 安全默认：先穿透，等下一次采样
    ctx.log("渲染进程就绪上报", JSON.stringify(s || {}), "-> 重置为穿透，重发帧率档");
    ctx.applyFps("renderer-ready", true);
  });
}
