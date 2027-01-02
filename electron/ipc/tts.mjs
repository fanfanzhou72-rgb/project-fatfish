// IPC · 语音域：合成 / 服务探测 / 配置
import { ipcMain, dialog, app } from "electron";
import fs from "node:fs";
import path from "node:path";
import { createTts } from "../tts.mjs";

export function register(ctx) {
  const log = (...a) => ctx.log("[tts]", ...a);
  const tts = createTts({
    getConfig: () => (ctx.getCfg().tts || {}),
    setConfig: (next) => { ctx.getCfg().tts = next; try { ctx.saveCfg(); } catch {} },
    log,
  });
  ctx.tts = tts;

  // 初始化配置（老 cfg 没有就补默认）
  const cfg = ctx.getCfg();
  if (!cfg.tts || typeof cfg.tts !== "object") {
    cfg.tts = tts.normalize({});
    try { ctx.saveCfg(); } catch {}
  } else {
    cfg.tts = tts.normalize(cfg.tts);
  }
  log("语音域就绪 · 开关", cfg.tts.enabled ? "开" : "关", "· 端点", cfg.tts.endpoint);

  ipcMain.handle("tts:probe", () => tts.probe());
  ipcMain.handle("tts:probe-rvc", () => tts.probeRvc());

  // 0.4.10：合成失败**不再弹窗**（每次开机语音服务还在加载就弹一次，烦）
  // → 只写日志 + 记最后一条错误，控制台「语音」页会显示它
  let lastFailNotify = 0;
  let lastTtsError = "";
  try { ctx.getTtsError = () => lastTtsError; } catch {}
  function notifyFail(err) {
    const msg = String(err || "");
    lastTtsError = msg;
    const now = Date.now();
    if (now - lastFailNotify < 5 * 60 * 1000) return;
    lastFailNotify = now;
    log("语音没出声（只记日志，不弹窗）▸", msg);
  }

  ipcMain.handle("tts:speak", async (_e, text) => {
    const c = tts.config();
    if (!c.enabled) return { ok: false, error: "语音未开启" };
    const r = await tts.synthesize(text);
    if (!r.ok) { notifyFail(r.error); return { ok: false, error: r.error }; }
    // 用 base64 传：结构化克隆对 Buffer 的处理在不同版本上不一致
    return { ok: true, audio: r.wav.toString("base64"), ms: r.ms, cached: r.cached };
  });

  // 选参考音频：不打包音色，让用户自己指定
  ipcMain.handle("tts:pick-ref", async () => {
    const win = ctx.getWin && ctx.getWin();
    const r = await dialog.showOpenDialog(win && !win.isDestroyed() ? win : null, {
      title: "选一段参考音频（约 5~10 秒的干净人声）",
      properties: ["openFile"],
      filters: [
        { name: "音频", extensions: ["wav", "mp3", "flac", "ogg", "m4a"] },
        { name: "全部", extensions: ["*"] },
      ],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    const file = r.filePaths[0];
    const next = tts.setConfig({ refAudio: file });
    log("参考音频已设为", file);
    return { ok: true, refAudio: file, config: next };
  });

  // ---- 预生成台词音频 ----
  // build/voice/lines/line_XX.wav 随安装包分发，命中就 0 延迟播放
  function presetDir() {
    const cands = [
      path.join(process.resourcesPath || "", "voice", "lines"),
      path.join(app.getAppPath(), "..", "voice", "lines"),
      path.join(app.getAppPath(), "build", "voice", "lines"),
    ];
    for (const d of cands) if (d && fs.existsSync(d)) return d;
    return "";
  }

  // 台词文本 → 文件路径的映射。台词表从渲染层传过来，这里只负责找文件
  const presetIndex = { map: {} };
  ipcMain.handle("tts:preset-index", (_e, texts) => {
    const dir = presetDir();
    presetIndex.map = {};
    if (!dir || !Array.isArray(texts)) return presetIndex.map;
    texts.forEach((text, i) => {
      const f = path.join(dir, "line_" + String(i + 1).padStart(2, "0") + ".wav");
      if (fs.existsSync(f)) presetIndex.map[text] = f;
    });
    log("预生成台词索引", Object.keys(presetIndex.map).length, "/", texts.length);
    return presetIndex.map;
  });

  ipcMain.handle("tts:preset-read", (_e, file) => {
    try {
      if (typeof file !== "string" || !Object.values(presetIndex.map).includes(file) || !fs.existsSync(file)) return {ok:false,error:"未登记的预生成音频"};
      const dir = presetDir();
      if (!dir || path.dirname(fs.realpathSync(file)) !== fs.realpathSync(dir) || !/^line_\d+\.wav$/i.test(path.basename(file))) return {ok:false,error:"音频路径不在预生成目录"};
      const buf = fs.readFileSync(file);
      return { ok: true, audio: buf.toString("base64"), bytes: buf.length };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  });

  ipcMain.handle("tts:config", (_e, patch) => {
    const next = patch ? tts.setConfig(patch) : tts.config();
    log("配置更新", JSON.stringify({ enabled: next.enabled, speed: next.speed }));
    return next;
  });

  ipcMain.handle("tts:stats", () => tts.stats());
  return tts;
}
