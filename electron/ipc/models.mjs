// IPC · 模型库域：列表 / 当前生效 / 导入 / 删除 / 切换 / 重新加载 / 状态回写
// 渲染进程通过 preload 末尾追加的 window.petModels 访问这些通道。
import { ipcMain, dialog, shell, app, nativeImage } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as lib from "../models.mjs";
import { normalizeFace } from "../menu.mjs";

export function register(ctx) {
  const log = (...a) => ctx.log("[models]", ...a);

  // 模型列表（含内置两套 + 已导入）
  ipcMain.handle("models:list", () => {
    const models = lib.list();
    const active = lib.resolveActive(ctx.getCfg(), ctx.saveCfg, (...a) => log(...a));
    log("列表", models.length, "项 | 生效", active ? active.id : "(无)");
    return { ok: true, models, active };
  });

  // 渲染进程启动时问「我该加载哪个」
  ipcMain.handle("models:active", () => {
    const active = lib.resolveActive(ctx.getCfg(), ctx.saveCfg, (...a) => log(...a));
    if (!active) {
      log("没有可用的模型（内置流畅版也读不到）");
      return { ok: false, active: null, error: "没有可用的模型" };
    }
    log("下发模型", JSON.stringify({
      id: active.id, dir: active.dir, entry: active.entry, url: active.url, fallback: !!active.fallback,
      textures: (active.textures || []).map((t) => t.w + "x" + t.h),
    }));
    return { ok: true, active };
  });

  // 表情 / 道具 / 体型 / 手势的持久化状态（下次启动恢复）
  ipcMain.handle("models:face", () => {
    const face = normalizeFace(ctx.getCfg().face);
    log("下发外观状态", JSON.stringify(face));
    return { ok: true, face };
  });

  // 切换（设置面板 / 菜单贴图规格走这里）：写 cfg + 提示重启
  ipcMain.handle("models:switch", (_e, id) => {
    const r = lib.switchTo(id, ctx.getCfg(), ctx.saveCfg, (...a) => log(...a));
    log("切换模型", String(id), r.ok ? "OK" : "失败: " + r.error);
    return r;
  });

  // 0.4.10 简化导入：传文件夹 / .model3.json / .moc3 都行；选到「上一层」也会自动往下找
  function resolveModelSource(src) {
    try {
      let p = String(src || "");
      if (!p) return { ok: false, error: "没给路径" };
      if (!fs.existsSync(p)) return { ok: false, error: "路径不存在：" + p };
      const st = fs.statSync(p);
      if (st.isFile()) {
        const nm = path.basename(p).toLowerCase();
        if (nm.endsWith(".model3.json") || nm.endsWith(".moc3")) p = path.dirname(p);
        else return { ok: false, error: "这不是模型文件。拖 .zip、模型文件夹，或 .model3.json 文件都可以。" };
      }
      if (!fs.statSync(p).isDirectory()) return { ok: false, error: "不是文件夹：" + p };
      const hasM3 = (d) => { try { return fs.readdirSync(d).some((n) => n.toLowerCase().endsWith(".model3.json")); } catch (e) { return false; } };
      if (hasM3(p)) return { ok: true, dir: p };
      let front = [p];
      for (let depth = 0; depth < 3 && front.length; depth++) {
        const next = [];
        for (const d of front) {
          let sub = [];
          try { sub = fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name)); } catch (e) {}
          for (const s of sub) { if (hasM3(s)) return { ok: true, dir: s, autoFound: depth + 1 }; next.push(s); }
        }
        front = next;
      }
      return { ok: false, error: "没找到 .model3.json —— 这个文件夹和它下面 3 层里都没有。\n正确的模型包应该长这样：\n  xxx.model3.json\n  xxx.moc3\n  贴图文件夹/\n选包含它们的那个文件夹，或者把它的上一级文件夹拖进来也行。" };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  }

  function friendlyImportError(e) {
    const s = String(e || "");
    if (s.indexOf("没有 .model3.json") >= 0) return "这个文件夹里没找到 .model3.json（Live2D 模型的入口文件）。\n模型包应该有：xxx.model3.json + xxx.moc3 + 贴图文件夹。";
    if (s.indexOf("没有 .moc3") >= 0) return "没找到 .moc3（模型本体）—— 这个模型包不完整。";
    if (s.indexOf("moc3 版本") >= 0) return s + "（这个模型用的 Cubism 版本太新，本机 Core 还不支持）";
    return s;
  }

  // 选择目录导入
  ipcMain.handle("models:import", async () => {
    const win = ctx.getWin();
    const opts = {
      title: "选择模型文件夹 —— 里面有 .model3.json 就行（选上一级也会自动往下找）",
      properties: ["openDirectory"],
    };
    let picked;
    try {
      picked = win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts);
    } catch (e) {
      return { ok: false, error: "打开目录选择失败: " + String(e) };
    }
    if (picked.canceled || !picked.filePaths || !picked.filePaths.length) return { ok: false, canceled: true };
    const dir = picked.filePaths[0];
    const rr = resolveModelSource(dir);
    if (!rr.ok) { log("导入失败(resolve):", rr.error); return rr; }
    if (rr.autoFound) log("选到上一层，自动往下找了", rr.autoFound, "层 →", rr.dir);
    const r = lib.importFrom(rr.dir, { log });
    log("导入结果", JSON.stringify(r));
    if (!r.ok) return { ok: false, error: friendlyImportError(r.error) };
    return r;
  });

  // 免对话框导入（自动化验收 / 拖拽路径）：参数就是磁盘上的一个目录
  ipcMain.handle("models:import-path", (_e, src) => {
    const rr = resolveModelSource(src);
    if (!rr.ok) { log("导入结果(import-path)", String(src), "失败: " + rr.error); return rr; }
    const r = lib.importFrom(rr.dir, { log });
    log("导入结果(import-path)", String(src), r.ok ? "OK " + r.model.id : "失败: " + r.error);
    if (!r.ok) return { ok: false, error: friendlyImportError(r.error) };
    return r;
  });

  // ---------------------------------------------------------------------------
  // 从 zip 导入 + 预览（拖放 / 对话框）
  // 0.4.10 · 思路取自 Wuwiii 的 live2d-zip-loader + live2d-preview
  // ---------------------------------------------------------------------------

  // 共用前半段：解压 zip → 找 .model3.json。返回 { tmp, modelDir, model3 }（调用方负责清理 tmp）
  async function unzipModel(zip) {
    const p = String(zip || "");
    if (!p) throw new Error("没给 zip 路径");
    if (!/\.zip$/i.test(p)) throw new Error("不是 .zip 文件：" + p);
    if (!fs.existsSync(p)) throw new Error("找不到文件：" + p);

    const tmp = path.join(os.tmpdir(), "pf-model-" + Date.now() + "-" + Math.floor(Math.random() * 1e6));
    fs.mkdirSync(tmp, { recursive: true });
    try {
      const unzipper = await import("unzipper");
      const zipDir = await unzipper.Open.file(p);
      // 不用 zipDir.extract() —— 它把文件名一律当 UTF-8 解，中文 zip（GBK 字节、无 0x800 位）会解成乱码，
      // 结果 model3.json 里写的 大肥鱼.moc3 对不上磁盘，模型加载失败。
      // 这里自己走 entry.pathBuffer（原始字节）重新解码：非 UTF-8 标记的试 GBK。
      let fixedNames = 0;
      for (const entry of zipDir.files) {
        let name = entry.path;
        const pb = entry.pathBuffer || (entry.props && entry.props.pathBuffer);
        const isUni = entry.isUnicode !== undefined ? entry.isUnicode : (entry.props && entry.props.isUnicode);
        if (pb && !isUni) {
          try {
            const gbk = new TextDecoder("gbk").decode(pb);
            if (gbk.indexOf("\uFFFD") < 0 && gbk !== name) { name = gbk; fixedNames++; }
          } catch (e) {}
        }
        const out = path.join(tmp, name);
        if (out !== tmp && !out.startsWith(tmp + path.sep)) continue;   // 防路径穿越
        if (entry.type === "Directory") { try { fs.mkdirSync(out, { recursive: true }); } catch (e) {} continue; }
        try { fs.mkdirSync(path.dirname(out), { recursive: true }); } catch (e) {}
        await new Promise(function (res) {
          let done = false;
          const fin = function () { if (done) return; done = true; res(); };
          try { entry.stream().pipe(fs.createWriteStream(out)).on("finish", fin).on("error", fin); } catch (e) { fin(); }
        });
      }
      if (fixedNames) log("zip 文件名 GBK 解码修正 " + fixedNames + " 个");

      const found = [];
      (function walk(d) {
        let it = [];
        try { it = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const x of it) {
          const f = path.join(d, x.name);
          if (x.isDirectory()) walk(f);
          else if (/\.model3\.json$/i.test(x.name)) found.push(f);
        }
      })(tmp);
      if (!found.length) throw new Error("zip 里没找到 .model3.json —— 不是 Cubism 3/4 模型包");
      return { tmp, modelDir: path.dirname(found[0]), model3: found[0] };
    } catch (e) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) {}
      throw e;
    }
  }

  function dirSize(d) {
    let n = 0;
    (function walk(x) { let it = []; try { it = fs.readdirSync(x, { withFileTypes: true }); } catch (e) { return; } for (const e of it) { const p = path.join(x, e.name); if (e.isDirectory()) walk(p); else { try { n += fs.statSync(p).size; } catch (e2) {} } } })(d);
    return n;
  }

  // 整包导入（菜单「从 zip 导入模型…」直接走这里）
  async function importZip(zip) {
    let u;
    try { u = await unzipModel(zip); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
    try {
      log("zip 里找到 model3.json:", path.relative(u.tmp, u.model3).slice(0, 200));
      const r = lib.importFrom(u.modelDir, { log });
      log("导入结果(import-zip):", r.ok ? "OK " + r.model.id : "失败: " + r.error);
      return r;
    } catch (e) {
      return { ok: false, error: "导入失败: " + String(e && e.message || e) };
    } finally {
      try { fs.rmSync(u.tmp, { recursive: true, force: true }); } catch {}
    }
  }

  // ---------------------------------------------------------------------------
  // 预览：先看再决定（Wuwiii 的 live2d-preview）
  //   models:zip-preview  解压 → 读 model3.json / 贴图 → 返回信息 + 256px 缩略图（不导入）
  //   models:zip-commit   确认 → importFrom → 清临时
  //   models:zip-cancel   取消 → 清临时
  // ---------------------------------------------------------------------------
  const zipPreviews = new Map();

  ipcMain.handle("models:zip-preview", async (_e, zipPath) => {
    let u;
    try { u = await unzipModel(zipPath); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
    try {
      let j = {};
      try { j = JSON.parse(fs.readFileSync(u.model3, "utf8")); } catch (e) {}
      const fr = (j && j.FileReferences) || {};
      const texList = Array.isArray(fr.Textures) ? fr.Textures : [];
      const textures = texList.map(function (t) {
        const f = path.join(u.modelDir, String(t));
        let w = 0, h = 0;
        try { const s = nativeImage.createFromPath(f).getSize(); w = s.width; h = s.height; } catch (e) {}
        return { file: String(t), exists: fs.existsSync(f), w, h };
      });
      const motions = fr.Motions || {};
      let motionCount = 0;
      for (const k in motions) if (Array.isArray(motions[k])) motionCount += motions[k].length;
      const expressions = Array.isArray(fr.Expressions) ? fr.Expressions.length : 0;
      let thumb = "";
      try {
        for (const t of textures) {
          if (!t.exists) continue;
          const img = nativeImage.createFromPath(path.join(u.modelDir, t.file));
          if (!img.isEmpty()) { thumb = img.resize({ width: 256 }).toDataURL(); break; }
        }
      } catch (e) {}

      const id = "pv-" + Date.now() + "-" + Math.floor(Math.random() * 1e6);
      zipPreviews.set(id, { tmp: u.tmp, modelDir: u.modelDir, at: Date.now() });
      // 顺手清掉超过 10 分钟的旧预览
      for (const [k, v] of zipPreviews) if (Date.now() - v.at > 10 * 60 * 1000) { try { fs.rmSync(v.tmp, { recursive: true, force: true }); } catch (e) {} zipPreviews.delete(k); }

      const out = {
        ok: true, id,
        name: path.basename(u.modelDir),
        entry: path.basename(u.model3),
        moc3: String(fr.Moc || ""),
        textures, motionCount, expressionCount: expressions,
        sizeMB: +(dirSize(u.modelDir) / 1024 / 1024).toFixed(1),
        thumb,
      };
      log("zip 预览:", out.name, "| 贴图 " + textures.length + " | 动作 " + motionCount + " | 表情 " + expressions + " | " + out.sizeMB + "MB | 缩略图 " + (thumb ? "有" : "无"));
      return out;
    } catch (e) {
      try { fs.rmSync(u.tmp, { recursive: true, force: true }); } catch (e2) {}
      return { ok: false, error: String(e && e.message || e) };
    }
  });

  ipcMain.handle("models:zip-commit", async (_e, id) => {
    const v = zipPreviews.get(String(id || ""));
    if (!v) return { ok: false, error: "预览已过期，请重新拖一次 zip" };
    zipPreviews.delete(String(id));
    try {
      const r = lib.importFrom(v.modelDir, { log });
      log("导入结果(zip-commit):", r.ok ? "OK " + r.model.id : "失败: " + r.error);
      return r;
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    } finally {
      try { fs.rmSync(v.tmp, { recursive: true, force: true }); } catch {}
    }
  });

  ipcMain.handle("models:zip-cancel", (_e, id) => {
    const v = zipPreviews.get(String(id || ""));
    if (v) { try { fs.rmSync(v.tmp, { recursive: true, force: true }); } catch (e) {} zipPreviews.delete(String(id)); }
    return { ok: true };
  });

  ipcMain.handle("models:import-zip", (_e, zipPath) => importZip(zipPath));

  async function importZipDialog() {
    const win = ctx.getWin();
    const opts = {
      title: "选择模型 zip（里面要有 .model3.json）",
      filters: [{ name: "Live2D 模型包", extensions: ["zip"] }],
      properties: ["openFile"],
    };
    let picked;
    try {
      picked = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    } catch (e) { return { ok: false, error: "打开选择框失败: " + String(e) }; }
    if (picked.canceled || !picked.filePaths || !picked.filePaths.length) return { ok: false, canceled: true };
    return importZip(picked.filePaths[0]);
  }

  ipcMain.handle("models:import-zip-dialog", () => importZipDialog());
  // 托盘 / 右键菜单：贴图规格 → 从 zip 导入模型…
  ctx.importModelZip = () => importZipDialog();

  ipcMain.handle("models:remove", (_e, id) => {
    const r = lib.removeModel(id);
    if (r.ok && ctx.getCfg().model && ctx.getCfg().model.id === id) {
      ctx.getCfg().model = null;
      ctx.saveCfg();
      log("删除的是当前生效模型，已清空 cfg.model，重启回落内置");
    }
    log("删除模型", String(id), r.ok ? "OK" : "失败: " + r.error);
    return r;
  });

  ipcMain.on("models:reload", () => {
    const win = ctx.getWin();
    if (!win || win.isDestroyed()) return;
    log("重新加载模型：reload 渲染进程");
    win.webContents.reload();
  });

  ipcMain.on("models:open-folder", () => {
    const dir = lib.modelsRoot();
    log("打开模型库文件夹", dir);
    shell.openPath(dir).catch(() => {});
  });

  // 渲染进程上报「当前生效的表情 / 道具 / 体型 / 手势」→ 写 cfg.face
  ipcMain.on("pet:ui-state", (_e, s) => {
    const face = normalizeFace(s);
    ctx.setUiState(face);
    ctx.getCfg().face = face;
    ctx.saveCfg();
    log("外观状态上报", JSON.stringify(face));
  });

  log("IPC 就绪 models:list/active/face/switch/import/import-path/remove · models:reload/open-folder · pet:ui-state");
}
