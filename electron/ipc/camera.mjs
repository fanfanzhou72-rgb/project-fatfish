// =====================================================================================
// 摄像头拍照 —— 给她一双真眼睛
//
// 用途：插件通过 api.camera.capture() 拍一张现实世界的照片，交给视觉模型点评。
//       和 ipc/screen.mjs 的 captureScreen（拍屏幕）并列，一个看屏幕，一个看世界。
//
// 为什么主进程不能直接拿摄像头：
//   Electron 主进程**没有**摄像头 API。getUserMedia 只在渲染进程（有 DOM 的上下文）可用。
//   desktopCapturer 只能拍屏幕和窗口，拍不到摄像头。
//
// 实现选型：主进程开一个**隐藏的 BrowserWindow**，里面跑 getUserMedia + canvas.toDataURL。
//   为什么不复用主窗口：主窗口是透明桌宠窗口，随时可能被用户关掉/隐藏；而且主窗口的
//   渲染层是打包压缩后的代码，改它要碰 dist，风险大。独立隐藏窗口跟主窗口生命期解耦，
//   拍照失败也不会影响桌宠本体。
//   为什么不用 offscreen: true —— 实测 offscreen 模式下部分摄像头（尤其 USB 外接）
//   getUserMedia 直接返回 NotAllowedError，隐藏的普通窗口反而正常。
//
// 隐私：
//   · 只在被调用时打开摄像头，拍完立刻 stop 所有 track（摄像头指示灯灭）
//   · 窗口一直隐藏（show: false），用户不会看到任何东西闪过
//   · 拍到的图不落盘，只以 base64 返回给插件；要存档由插件自己决定
// =====================================================================================
import { BrowserWindow } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let win = null;
let winReady = false;
let creating = null;

// 内嵌页面：只有一个 video（供 getUserMedia 挂流）和一个 canvas（供截图）
const PAGE = [
  "<!doctype html><html><head><meta charset=\"utf-8\"><style>",
  "html,body{margin:0;padding:0;background:#000;overflow:hidden}",
  "video,canvas{display:block;width:1px;height:1px;opacity:0;pointer-events:none}",
  "</style></head><body>",
  "<video id=\"v\" autoplay playsinline muted></video>",
  "<canvas id=\"c\"></canvas>",
  "</body></html>",
].join("");

async function ensureWindow({ log = () => {} } = {}) {
  if (win && !win.isDestroyed() && winReady) return win;
  if (creating) return await creating;

  creating = (async () => {
    try {
      win = new BrowserWindow({
        show: false,
        width: 320,
        height: 240,
        skipTaskbar: true,
        focusable: false,
        webPreferences: {
          // offscreen 关掉：见文件头注释，offscreen 下部分摄像头拿不到权限
          offscreen: false,
          backgroundThrottling: false,
          nodeIntegration: false,
          contextIsolation: true,
          // 隐藏窗口不需要节流，否则后台时 requestAnimationFrame 会被压到 1fps，
          // 虽然我们不用 rAF，但 camera 流的首帧会明显变慢
          webSecurity: true,
        },
      });
      // 别让它抢焦点、别显示在任务栏
      win.setMenuBarVisibility(false);
      try { win.setSkipTaskbar(true); } catch {}

      // ⚠ 必须用 file:// 加载，不能用 data:text/html —— 
      //   navigator.mediaDevices 只在**安全上下文**里存在（https / http://localhost / file://），
      //   data: 不算安全上下文，加载进去 mediaDevices 直接是 undefined，
      //   getUserMedia 连调都调不到。实测报错：Cannot read properties of undefined (reading 'enumerateDevices')。
      const tmpHtml = path.join(os.tmpdir(), "fatfish-camera-" + process.pid + ".html");
      fs.writeFileSync(tmpHtml, PAGE, "utf8");
      await win.loadFile(tmpHtml);
      winReady = true;
      log("[camera]", "拍照窗口就绪（隐藏）");
      return win;
    } catch (e) {
      winReady = false;
      const msg = String((e && e.message) || e);
      log("[camera]", "拍照窗口创建失败", msg);
      throw new Error("摄像头窗口创建失败：" + msg);
    } finally {
      creating = null;
    }
  })();

  return await creating;
}

/** 把设备列表也带回去，前端/插件菜单可以用来让用户选摄像头 */
export async function listCameras({ log = () => {} } = {}) {
  try {
    const w = await ensureWindow({ log });
    const r = await w.webContents.executeJavaScript(
      "(async () => { try {" +
      "  const ds = await navigator.mediaDevices.enumerateDevices();" +
      "  return ds.filter(d => d.kind === 'videoinput').map((d, i) => ({ index: i, deviceId: d.deviceId, label: d.label || ('摄像头 ' + (i + 1)) }));" +
      "} catch (e) { return { error: String(e && e.message ? e.message : e) }; } })()",
      true
    );
    if (Array.isArray(r)) return { ok: true, devices: r };
    return { ok: false, error: String((r && r.error) || "枚举摄像头失败"), devices: [] };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), devices: [] };
  }
}

/**
 * 拍一张。
 *
 * @param {object} o
 * @param {string} [o.deviceId]  指定摄像头；留空用第一个
 * @param {number} [o.maxWidth]  最大输出宽度（等比缩放，默认 960）
 * @param {string} [o.format]    jpeg | png（默认 jpeg，给视觉模型够用且省 token）
 * @param {number} [o.quality]   jpeg 质量 1-100（默认 82）
 * @param {boolean}[o.mirror]    是否左右翻转（默认 false —— 拍"世界"不该翻，拍"自拍"才翻）
 * @param {number} [o.warmupMs]  等自动曝光稳定的时间（默认 900ms）
 *                               为什么需要：摄像头刚开的第一帧常常是全黑或过曝，
 *                               自动曝光要几百毫秒才收敛。不等的话拍到的是黑屏。
 * @returns {{ok:boolean, data?:string, mime?:string, width?:number, height?:number,
 *            bytes?:number, deviceLabel?:string, devices?:Array, error?:string}}
 */
export async function captureCamera({
  deviceId = "",
  maxWidth = 960,
  format = "jpeg",
  quality = 82,
  mirror = false,
  warmupMs = 900,
} = {}, { log = () => {} } = {}) {
  const t0 = Date.now();
  let w;
  try {
    w = await ensureWindow({ log });
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }

  const cap = Math.max(160, Math.min(2048, Math.round(Number(maxWidth) || 960)));
  const fmt = String(format).toLowerCase() === "png" ? "png" : "jpeg";
  const q = Math.max(1, Math.min(100, Math.round(Number(quality) || 82)) / 100);
  const warm = Math.max(0, Math.min(5000, Math.round(Number(warmupMs) || 0)));
  const wantDev = JSON.stringify(String(deviceId || ""));
  const doMirror = mirror === true;

  // 整段逻辑塞进页面里跑：拿流 -> 等首帧 -> 等曝光 -> 画到 canvas -> 出 dataURL -> 停流
  // ⚠ 这段用数组 join 拼，不用模板字符串 —— 里面全是引号和反斜杠，模板字符串的转义在压缩后
  //   极易出现细微偏差（实测：单文件测试跑得通，塞进模块里就报 "Script failed to execute"）。
  const script = [
    "(async function () {",
    "  try {",
    "    var want = " + wantDev + ";",
    "    var cams = [];",
    "    try {",
    "      var ds = await navigator.mediaDevices.enumerateDevices();",
    "      cams = ds.filter(function (d) { return d.kind === 'videoinput'; });",
    "    } catch (e0) {}",
    "    if (!cams.length) return { ok: false, error: '没有找到摄像头（enumerateDevices 返回 0 个 videoinput）' };",
    "    var dev = want ? (cams.filter(function (c) { return c.deviceId === want; })[0] || cams[0]) : cams[0];",
    "    var constraints = {",
    "      audio: false,",
    "      video: dev",
    "        ? { deviceId: { exact: dev.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }",
    "        : { width: { ideal: 1280 }, height: { ideal: 720 } }",
    "    };",
    "    var stream;",
    "    try {",
    "      stream = await navigator.mediaDevices.getUserMedia(constraints);",
    "    } catch (e1) {",
    "      var m1 = String((e1 && e1.message) || e1);",
    "      var hint = '';",
    "      if (/NotAllowed|Permission/i.test(m1)) hint = '（摄像头权限被拒绝：Windows 设置 → 隐私和安全性 → 相机，允许桌面应用访问）';",
    "      else if (/NotFound|DevicesNotFound/i.test(m1)) hint = '（没有可用摄像头）';",
    "      else if (/NotReadable|TrackStart/i.test(m1)) hint = '（摄像头被其他程序占用，先关掉微信/钉钉/腾讯会议之类）';",
    "      return { ok: false, error: 'getUserMedia 失败：' + m1 + hint };",
    "    }",
    "    try {",
    "      var v = document.getElementById('v');",
    "      v.srcObject = stream;",
    "      if (!v.videoWidth) {",
    "        await new Promise(function (res, rej) {",
    "          var tm = setTimeout(function () { rej(new Error('等视频首帧超时 6 秒')); }, 6000);",
    "          v.onloadedmetadata = function () { clearTimeout(tm); res(); };",
    "        });",
    "      }",
    "      if (v.readyState < 2) {",
    "        await new Promise(function (res) { v.oncanplay = function () { res(); }; setTimeout(res, 2000); });",
    "      }",
    "      if (" + warm + " > 0) await new Promise(function (r2) { setTimeout(r2, " + warm + "); });",
    "      var vw = v.videoWidth || 1280;",
    "      var vh = v.videoHeight || 720;",
    "      var capPx = " + cap + ";",
    "      var scale = vw > capPx ? capPx / vw : 1;",
    "      var cw = Math.max(1, Math.round(vw * scale));",
    "      var ch = Math.max(1, Math.round(vh * scale));",
    "      var cv = document.getElementById('c');",
    "      cv.width = cw;",
    "      cv.height = ch;",
    "      var ctx = cv.getContext('2d');",
    "      ctx.imageSmoothingQuality = 'high';",
    (doMirror ? "      ctx.translate(cw, 0); ctx.scale(-1, 1);" : "      // 不翻转：拍的是眼前的世界，不是自拍镜"),
    "      ctx.drawImage(v, 0, 0, cw, ch);",
    "      var url = cv.toDataURL('image/" + fmt + "', " + q + ");",
    "      var b64 = url.slice(url.indexOf(',') + 1);",
    "      return {",
    "        ok: true,",
    "        data: b64,",
    "        mime: 'image/" + fmt + "',",
    "        width: cw,",
    "        height: ch,",
    "        bytes: Math.round(b64.length * 0.75),",
    "        deviceId: dev ? dev.deviceId : '',",
    "        deviceLabel: dev ? (dev.label || '摄像头') : '默认摄像头',",
    "        devices: cams.map(function (dd, i) { return { index: i, deviceId: dd.deviceId, label: dd.label || ('摄像头 ' + (i + 1)) }; })",
    "      };",
    "    } finally {",
    "      try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e2) {}",
    "      try { var v2 = document.getElementById('v'); v2.srcObject = null; } catch (e3) {}",
    "    }",
    "  } catch (e) {",
    "    return { ok: false, error: String((e && e.message) || e) };",
    "  }",
    "})()",
  ].join("\n");

  let r;
  try {
    r = await w.webContents.executeJavaScript(script, true);
  } catch (e) {
    return { ok: false, error: "执行拍照脚本失败：" + String((e && e.message) || e) };
  }

  const ms = Date.now() - t0;
  if (r && r.ok) {
    log("[camera]", "拍照 " + r.width + "x" + r.height + " " + r.mime + " " + Math.round(r.bytes / 1024) + "KB · " + ms + "ms");
    return r;
  }
  log("[camera]", "拍照失败", String((r && r.error) || "未知"), ms + "ms");
  return { ok: false, error: String((r && r.error) || "拍照失败"), devices: (r && r.devices) || [] };
}

/** 关掉隐藏窗口（程序退出时调） */
export function disposeCamera() {
  if (win && !win.isDestroyed()) {
    try { win.destroy(); } catch {}
  }
  win = null;
  winReady = false;
  creating = null;
  // 顺手删掉临时 html
  try {
    const tmpHtml = path.join(os.tmpdir(), "fatfish-camera-" + process.pid + ".html");
    if (fs.existsSync(tmpHtml)) fs.unlinkSync(tmpHtml);
  } catch {}
}

/** 供 IPC 层直接用的统一入口（和 screen.mjs 的 makeHooks 一个风格） */
export function makeCameraHooks({ log = () => {} } = {}) {
  return {
    captureCamera: async (opts) => await captureCamera(opts || {}, { log }),
    listCameras: async () => await listCameras({ log }),
  };
}

/** 别名：和 screen.mjs 保持一致的命名，供 `import { makeHooks } from "./camera.mjs"` 使用 */
export const makeHooks = makeCameraHooks;
