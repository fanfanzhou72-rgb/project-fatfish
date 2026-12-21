// 首次运行引导 · 空模型库的唯一入口（主进程）
//
// 背景：安装包按模型作者授权「不得重新分发模型文件」，故意不含任何模型。
// 朋友装完第一次启动时模型库必然是空的，必须能走通「导入模型」，否则等于交付失败。
//
// 本模块是这一套引导的唯一实现，三条入口全部收敛到这里（接线见 electron/main.js 末尾的追加段）：
//   1) 启动时空模型库            -> startupGuard()  -> guide()
//   2) 托盘「工具 ▸ 导入模型…」   -> importEntry()   -> guide()/importFlow()
//   3) 右键「设置 ▸ 贴图规格 ▸ 导入模型…」-> 同一个 ctx.importModel binding -> importEntry()
// menu.mjs 里两处「导入模型…」都调 ctx.importModel，main.js 把同一个 binding 指到 importEntry，
// 因此不存在第二套实现，也不需要改 menu.mjs 一行。
//
// 只做三件事：判空（models.libraryStatus）、引导（原生 dialog）、导入后立刻生效（写 cfg.model + reload）。
import { app, dialog, shell } from "electron";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import * as models from "./models.mjs";

const TAG = "[firstrun]";

// 引导按钮（顺序固定：0 去导入 / 1 打开模型库文件夹 / 2 退出）
const BTN_IMPORT = "一键导入大肥鱼模型";
const BTN_FOLDER = "打开模型库文件夹";
const BTN_QUIT = "退出";
const BUTTONS = [BTN_IMPORT, BTN_FOLDER, BTN_QUIT];

// 自动化开关（正常用户不设这些环境变量，行为即「真弹窗」）：
//   PET_FIRSTRUN_AUTO=off            只跳过启动引导（用于菜单入口探针）
//   PET_FIRSTRUN_AUTO=import:<dir>   自动化 + 把 <dir> 当作「用户选中的文件夹」
//   PET_FIRSTRUN_AUTO=guide          自动化但不给目录（导入会返回「取消」）
// 自动化含义：对话框不真的弹出来（否则无人值守会卡死），文案照样写进日志。
const AUTO = () => String(process.env.PET_FIRSTRUN_AUTO || "");
const autoOn = () => !!AUTO();
const autoDir = () => {
  const v = AUTO();
  return v.startsWith("import:") ? v.slice("import:".length) : null;
};

let logFile = null;
function log(...a) {
  const line = TAG + " " + a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  console.log(line);
  // 落一份到 userData：打包成 exe 后控制台常常没有，验收只能靠这个文件
  try {
    if (!logFile) logFile = path.join(app.getPath("userData"), "firstrun.log");
    fs.appendFileSync(logFile, new Date().toISOString() + " " + line + "\n");
  } catch {}
}

/**
 * 接线工厂。deps 由 main.js 注入（不重复持有窗口/配置的所有权）：
 *   getWin() / getCfg() / saveCfg() / quitApp() / log(...)
 */
export function createFirstRun(deps = {}) {
  const getWin = deps.getWin || (() => null);
  const getCfg = deps.getCfg || (() => ({}));
  const saveCfg = deps.saveCfg || (() => {});
  const quitApp = deps.quitApp || (() => app.quit());

  // ---------- 原生对话框（自动化模式下只记录文案） ----------
  async function box(opts) {
    const o = { noLink: true, ...opts };
    const buttons = o.buttons || [];
    log("box ▸ " + JSON.stringify({ title: o.title, message: o.message, buttons }));
    if (o.detail) log("box 正文 ▸ " + String(o.detail).split("\n").join(" ⏎ "));
    if (autoOn()) {
      const i = o.defaultId != null ? o.defaultId : 0;
      log("（自动化）不弹窗，按 defaultId=" + i + " ▸ " + (buttons[i] || "(无)"));
      return { response: i };
    }
    const win = getWin();
    try {
      return win && !win.isDestroyed() ? await dialog.showMessageBox(win, o) : await dialog.showMessageBox(o);
    } catch (e) {
      log("对话框失败 ▸ " + String(e));
      const i = o.cancelId != null ? o.cancelId : buttons.length - 1;
      return { response: i };
    }
  }

  // ---------- 判空 / 环境来源 ----------
  function logSources() {
    let res = "(无)";
    try { res = process.resourcesPath || "(无)"; } catch {}
    log("运行环境 ▸ packaged=" + app.isPackaged + " · resourcesPath=" + res);
    log("代码根 ROOT ▸ " + models.ROOT + "（打包态就在 app.asar 里，模型按授权不在其中）");
    log("内置候选 ▸ " + JSON.stringify(models.BUILTIN.map((b) => ({ id: b.id, roots: models.builtinCandidates(b.rel) }))));
    log("用户模型库 ▸ " + models.modelsRoot() + " · 存在=" + fs.existsSync(models.modelsRoot()));
  }

  function guideDetail() {
    return [
      "这个安装包故意没有内置任何 Live2D 模型。",
      "原因：模型作者授权「不得重新分发模型文件」，所以模型要你自己准备。",
      "所以第一次启动时桌宠是空的 —— 不是坏了，也不是白屏。",
      "",
      "怎么做（一键）：",
      "1. 去 B 站搜「神宫凉子」，进作者主页下载大肥鱼模型包（.zip）",
      "2. 点下面的「" + BTN_IMPORT + "」，选那个 .zip —— 不用解压，程序自己解",
      "3. 导入成功后会自动加载，并提示「已就绪」",
      "",
      "（已经解压成文件夹的：把它拖到桌宠身上，或直接选到模型库目录）",
      "模型库目录：" + models.modelsRoot(),
    ].join("\n");
  }

  // ---------- 错误分类：把 models.mjs 的原始报错翻成用户能照着做的话 ----------
  function classify(error) {
    const e = String(error || "");
    if (/没有\s*\.model3\.json/i.test(e)) return "missing-model3";
    if (/没有\s*\.moc3/i.test(e)) return "missing-moc3";
    if (/moc3 版本/.test(e)) return "moc3-version";
    if (/目录不存在|不是目录/.test(e)) return "path";
    if (/复制失败|复制后校验失败/.test(e)) return "copy";
    if (/目录读不出来/.test(e)) return "unreadable";
    return "other";
  }

  function explain(error) {
    const kind = classify(error);
    const head = {
      "missing-model3": "这个文件夹里没有 .model3.json —— 那是模型的入口文件，没有它 Live2D 认不出模型。",
      "missing-moc3": "这个文件夹里没有 .moc3 —— model3.json 在，但模型本体（moc3）缺失或者在子目录里。",
      "moc3-version": "这个模型的 moc3 版本比本机 Live2D Core 新，加载不了。",
      "path": "这个路径不是一个能读的文件夹。",
      "copy": "扫描通过了，但复制进模型库时失败（多半是磁盘空间或权限）。",
      "unreadable": "这个文件夹读不出来（权限？还是已被删除？）。",
      "other": "这个文件夹不能当模型用。",
    }[kind] || "导入失败。";
    const tail = {
      "missing-model3": "正确的一层长这样：\n  某某.model3.json\n  某某.moc3\n  贴图目录/（.png）\n\n注意：要选「里面直接放着 .model3.json 的那一层」，不是它的上一层。",
      "missing-moc3": "通常是导出时漏了 moc3，或者 moc3 在子文件夹里（Live2D 只读同一层）。请换一份完整的模型。",
      "moc3-version": "本机 Live2D Core 支持的 moc3 版本是 " + models.MOC3_MIN_VERSION + ".." + models.MOC3_MAX_VERSION + "。请用配套版本的 Cubism Editor 重新导出，或换一份模型。",
      "path": "把文件夹拖到资源管理器里确认还在，然后重新选一次。",
      "copy": "关掉占用该文件夹的程序，确认 %APPDATA% 磁盘还有空间，再试一次。",
      "unreadable": "换个位置复制一份再导入。",
      "other": "确认选的是模型文件夹本身，而不是它的上级目录。",
    }[kind] || "";
    return head + "\n\n" + tail + "\n\n原始信息：" + String(error);
  }

  // ---------- 一键导入：zip 免解压（GBK 文件名同样处理，逻辑同 ipc/models.mjs 的 unzipModel） ----------
  async function unzipToDir(zip) {
    const p = String(zip || "");
    if (!fs.existsSync(p)) throw new Error("找不到文件：" + p);
    const tmp = path.join(os.tmpdir(), "pf-firstrun-" + Date.now() + "-" + Math.floor(Math.random() * 1e6));
    fs.mkdirSync(tmp, { recursive: true });
    try {
      const unzipper = await import("unzipper");
      const zipDir = await unzipper.Open.file(p);
      for (const entry of zipDir.files) {
        let name = entry.path;
        const pb = entry.pathBuffer || (entry.props && entry.props.pathBuffer);
        const isUni = entry.isUnicode !== undefined ? entry.isUnicode : (entry.props && entry.props.isUnicode);
        if (pb && !isUni) { try { const gbk = new TextDecoder("gbk").decode(pb); if (gbk.indexOf("\uFFFD") < 0 && gbk !== name) name = gbk; } catch (e) {} }
        const out = path.join(tmp, name);
        if (out !== tmp && !out.startsWith(tmp + path.sep)) continue;
        if (entry.type === "Directory") { try { fs.mkdirSync(out, { recursive: true }); } catch (e) {} continue; }
        try { fs.mkdirSync(path.dirname(out), { recursive: true }); } catch (e) {}
        await new Promise((res) => { let d = false; const fin = () => { if (d) return; d = true; res(); }; try { entry.stream().pipe(fs.createWriteStream(out)).on("finish", fin).on("error", fin); } catch (e) { fin(); } });
      }
      const found = [];
      (function walk(d) {
        let it = []; try { it = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const x of it) { const f = path.join(d, x.name); if (x.isDirectory()) walk(f); else if (/\.model3\.json$/i.test(x.name)) found.push(f); }
      })(tmp);
      if (!found.length) throw new Error("zip 里没找到 .model3.json —— 不是 Cubism 3/4 模型包");
      return { tmp, modelDir: path.dirname(found[0]), model3: found[0] };
    } catch (e) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) {} throw e; }
  }

  // 一键导入：选 .zip（或 .model3.json/.moc3 文件）—— 不是只能选文件夹了
  async function pickOne() {
    const preset = autoDir();
    if (preset) { log("（自动化）直接用预设 ▸ " + preset); return preset; }
    if (autoOn()) { log("（自动化）没有预设，跳过选择"); return null; }
    const opts = {
      title: "选大肥鱼模型包（.zip）—— 不用解压，程序自己解",
      buttonLabel: "一键导入",
      properties: ["openFile"],
      filters: [{ name: "Live2D 模型包", extensions: ["zip", "json"] }, { name: "全部文件", extensions: ["*"] }],
    };
    const win = getWin();
    try {
      const picked = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      if (picked.canceled || !picked.filePaths || !picked.filePaths.length) { log("用户取消了文件选择"); return null; }
      log("用户选了 ▸ " + picked.filePaths[0]);
      return picked.filePaths[0];
    } catch (e) { log("文件选择失败 ▸ " + String(e)); return null; }
  }

  // ---------- 目录选择（自动化模式用预设目录代替） ----------
  async function pickDir() {
    const preset = autoDir();
    if (preset) { log("（自动化）直接用预设目录 ▸ " + preset); return preset; }
    if (autoOn()) { log("（自动化）没有预设目录，跳过目录选择"); return null; }
    const opts = {
      title: "选择模型文件夹（里面要有 .model3.json 和 .moc3）",
      buttonLabel: "导入这个文件夹",
      properties: ["openDirectory"],
    };
    const win = getWin();
    try {
      const picked = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      if (picked.canceled || !picked.filePaths || !picked.filePaths.length) { log("用户取消了目录选择"); return null; }
      log("用户选了 ▸ " + picked.filePaths[0]);
      return picked.filePaths[0];
    } catch (e) {
      log("目录选择失败 ▸ " + String(e));
      return null;
    }
  }

  // 加载自证：reload 之后读渲染进程的 window.__pet.source（那是真正挂在舞台上的模型），
  // 写进 firstrun.log —— 打包成 exe 后控制台常常没有，验收只能靠这条日志。
  async function verifyLoaded(timeoutMs = 120000) {
    const win = getWin();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) { log("加载自证跳过：窗口不在"); return null; }
    const t0 = Date.now();
    log("加载自证 ▸ 最多等 " + Math.round(timeoutMs / 1000) + "s（读 window.__pet.source）");
    while (Date.now() - t0 < timeoutMs) {
      try {
        const s = await win.webContents.executeJavaScript("(window.__pet && window.__pet.source) || null", true);
        if (s && s.url) {
          log("✔ 渲染进程已加载 ▸ id=" + s.id + " · label=" + s.label + " · url=" + s.url + " · 用时 " + ((Date.now() - t0) / 1000).toFixed(1) + "s");
          return s;
        }
      } catch { /* reload 期间 executeJavaScript 会抛，继续等 */ }
      await new Promise((r) => setTimeout(r, 700));
    }
    log("✘ 等不到 window.__pet.source（超时 " + Math.round(timeoutMs / 1000) + "s）");
    return null;
  }

  function reloadRenderer() {
    const win = getWin();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) { log("窗口不在，跳过 reload（下次启动生效）"); return false; }
    log("reload 渲染进程：让它按新的 cfg.model 重新加载");
    win.webContents.reload();
    return true;
  }

  // ---------- 导入流程（唯一实现） ----------
  async function importFlow({ reason = "unknown" } = {}) {
    log("importFlow() 入口 ▸ reason=" + reason);
    const src = await pickOne();
    if (!src) return { ok: false, canceled: true };

    let modelDir = src, tmpDir = null;
    try {
      if (/\.zip$/i.test(src)) {
        const u = await unzipToDir(src);
        modelDir = u.modelDir; tmpDir = u.tmp;
        log("zip 已解开 ▸ " + u.modelDir);
      } else {
        const st = fs.statSync(src);
        if (st.isFile()) {
          const nm = path.basename(src).toLowerCase();
          if (!nm.endsWith(".model3.json") && !nm.endsWith(".moc3")) throw new Error("这个文件不是模型包 —— 请选 .zip");
          modelDir = path.dirname(src);
        }
      }
    } catch (e) {
      log("一键导入解包失败 ▸ " + String(e && e.message || e));
      await box({ type: "error", title: "导入失败", message: "这个文件不能当模型包用", detail: String(e && e.message || e) + "\n\n请选从 B 站作者主页下载的大肥鱼模型包（.zip）。", buttons: ["知道了"], defaultId: 0, cancelId: 0 });
      return { ok: false, error: String(e && e.message || e) };
    }

    const r = models.importFrom(modelDir, { log: (...a) => log("import ▸", ...a) });
    try { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
    if (!r.ok) {
      const kind = classify(r.error);
      log("导入失败 ▸ " + kind + " ▸ " + r.error);
      await box({
        type: "error",
        title: "导入失败",
        message: "这个文件夹不能当模型用",
        detail: explain(r.error),
        buttons: ["知道了"],
        defaultId: 0,
        cancelId: 0,
      });
      return { ok: false, error: r.error, kind };
    }

    // 导入成功 → 立刻写成生效模型（switchTo 会再校验一次并落盘）
    const sw = models.switchTo(r.model.id, getCfg(), saveCfg, (...a) => log("switch ▸", ...a));
    if (!sw.ok) {
      log("写 cfg.model 失败 ▸ " + sw.error);
      await box({ type: "error", title: "导入失败", message: "模型导入了，但没法设为当前模型", detail: String(sw.error), buttons: ["知道了"], defaultId: 0 });
      return { ok: false, error: sw.error, kind: "switch" };
    }

    const tex = (r.model.textures || []).map((t) => t.w + "x" + t.h).join(",");
    log("模型已就绪 ▸ " + r.model.label + " ▸ cfg.model=" + JSON.stringify(getCfg().model) + " ▸ url=" + (sw.model && sw.model.url));

    await box({
      type: "info",
      title: "已就绪",
      message: "模型已导入并启用：" + r.model.label,
      detail: [
        "位置：" + r.model.dir,
        "moc3 版本 " + r.model.moc3Version + " · 贴图 " + (tex || "(读不到)") + " · " + r.model.sizeMB + "MB",
        "",
        "正在加载，稍等一下桌宠就会出现在屏幕上。",
        "以后想换模型：托盘 ▸ 工具 ▸ 导入模型…，或桌宠右键 ▸ 设置 ▸ 贴图规格。",
      ].join("\n"),
      buttons: ["知道了"],
      defaultId: 0,
      cancelId: 0,
    });

    reloadRenderer();
    const loaded = await verifyLoaded();
    return { ok: true, model: r.model, switch: sw, loaded };
  }

  // ---------- 引导（空模型库时唯一的那套对话） ----------
  async function guide({ reason = "unknown" } = {}) {
    log("guide() 入口 ▸ reason=" + reason);
    const maxRounds = autoOn() ? 2 : 8;
    for (let round = 1; round <= maxRounds; round++) {
      const st = models.libraryStatus();
      log("模型库状态 ▸ 可用 " + st.usable.length + " 项 / 不可用 " + st.unusable.length + " 项 · empty=" + st.empty + " · 目录 " + st.root);
      const r = await box({
        type: "info",
        title: "还没有模型",
        message: "还没有可用的 Live2D 模型",
        detail: guideDetail(),
        buttons: BUTTONS,
        defaultId: 0,
        cancelId: 2,
      });
      const pick = BUTTONS[r.response] || "";
      log("引导选择 ▸ 「" + pick + "」（response=" + r.response + "）");

      if (pick === BTN_QUIT) {
        log("用户在引导里选择退出");
        quitApp();
        return { ok: false, quit: true };
      }
      if (pick === BTN_FOLDER) {
        const p = models.modelsRoot();
        log("打开模型库文件夹 ▸ " + p);
        try { await shell.openPath(p); } catch (e) { log("打开模型库失败 ▸ " + String(e)); }
        continue;
      }
      const res = await importFlow({ reason: "guide/" + reason + "/r" + round });
      if (res.ok) return res;
      // 取消或失败：importFlow 已经把具体原因讲清楚过，这里回到引导让用户重试
      log("本轮导入未完成 ▸ " + (res.canceled ? "用户取消" : res.error));
    }
    log("引导循环到上限 " + maxRounds + " 次，停止弹窗（进程不退出，托盘还在）");
    return { ok: false, error: "引导未完成" };
  }

  // ---------- 入口：菜单（托盘 / 右键都走这里） ----------
  function callerSite() {
    const stack = String(new Error().stack || "").split("\n").slice(1);
    const hit = stack.find((s) => /menu\.mjs|main\.js/.test(s));
    return hit ? hit.trim().replace(/^at\s+/, "") : "(原生点击/未知调用点)";
  }

  async function importEntry() {
    const caller = callerSite();
    log("importEntry() 入口 ▸ caller=" + caller);
    const st = models.libraryStatus();
    if (st.empty) {
      log("模型库为空 ▸ 转同一套引导 guide()（不另写一套）");
      return guide({ reason: "importEntry(" + caller + ")" });
    }
    return importFlow({ reason: "importEntry(" + caller + ")" });
  }

  // ---------- 入口：启动 ----------
  async function startupGuard() {
    logSources();
    const st = models.libraryStatus();
    if (!st.empty) {
      log("模型库可用 ▸ " + st.usable.map((m) => m.id + "(" + m.label + ")").join(", ") + " → 不启动引导");
      return { guided: false };
    }
    log("模型库为空（内置 0 项 / 用户 0 项）→ 启动引导：不白屏、不静默退出");
    if (AUTO() === "off") {
      log("PET_FIRSTRUN_AUTO=off ▸ 跳过启动引导（仅自动化用）");
      return { guided: false, skipped: true };
    }
    return guide({ reason: "startup" });
  }

  return { startupGuard, importEntry, importFlow, guide, verifyLoaded, libraryStatus: () => models.libraryStatus(), logSources, importLogPath: () => logFile };
}
