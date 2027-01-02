// 模型库（主进程）
// 三个来源统一进一个列表：
//   a) 内置高清  assets/model       （标记 内置·高清）
//   b) 内置流畅  assets/model-2048  （标记 内置·流畅）
//   c) 用户导入  %APPDATA%\<产品名>\models\<名字>\  （每个子目录一个模型）
// 只做纯文件系统的事：扫描 / 校验 / 复制 / 删除 / 解析当前生效模型 / 生成渲染侧 URL。
// IPC 与菜单在 electron/ipc/models.mjs、electron/menu.mjs。
import path from "node:path";
import fs from "node:fs";
import { app } from "electron";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..");

// 本机 Live2D Core 是 5.1.0，moc3 头第 5 字节（offset 0x04）是版本号，只收 3..5
export const MOC3_MAX_VERSION = 5;
export const MOC3_MIN_VERSION = 3;

export const BUILTIN = [
  { id: "builtin-hd", label: "内置·高清", rel: path.join("assets", "model") },
  { id: "builtin-lite", label: "内置·流畅", rel: path.join("assets", "model-2048") },
];
/** 兜底用的内置版本：cfg 指向的东西没了就回它 */
export const FALLBACK_ID = "builtin-lite";

const log = (...a) => console.log("[models]", ...a);

/** 模型库根目录（不存在则创建） */
export function modelsRoot() {
  let dir;
  try { dir = path.join(app.getPath("userData"), "models"); }
  catch { dir = path.join(process.env.APPDATA || ROOT, "models"); }
  try { fs.mkdirSync(dir, { recursive: true }); }
  catch (e) { log("建模型库目录失败", dir, String(e)); }
  return dir;
}

// 内置模型的候选根目录（导出的原因：protocol 白名单也要用同一份来源）。
// 开发态：public（Vite 源目录）+ dist（构建产物），两个都找。
// 打包态：模型按作者授权不入包（electron-builder.yml 的 "!dist/assets/model{,/**}"），
//         app.asar 里一个模型文件都没有（实测 1244 个条目里 model 相关 0 个）。
//         所以打包态**故意不去 app.asar 里找**，只认 asar 之外的 resources 目录 ——
//         将来若改用 extraResources 投递内置小模型，这里自动生效。
export function builtinCandidates(rel) {
  if (app.isPackaged) {
    const res = process.resourcesPath || path.dirname(ROOT);
    return [path.join(res, rel), path.join(res, "app.asar.unpacked", rel)];
  }
  return [path.join(ROOT, "public", rel), path.join(ROOT, "dist", rel)];
}

function builtinBase(rel) {
  const cands = builtinCandidates(rel);
  for (const c of cands) if (fs.existsSync(c)) return c;
  return cands[0];
}

// Reject truncated/bogus PNG structure; full decoder validation remains the renderer's job.
function validPngStructure(file) {
  let fd;
  try {
    fd=fs.openSync(file,'r');
    const size=fs.fstatSync(fd).size;
    const h=Buffer.alloc(24), c=Buffer.alloc(8);
    if(fs.readSync(fd,h,0,24,0)!==24 || !h.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || h.readUInt32BE(8)!==13 || h.toString('ascii',12,16)!=='IHDR' || !h.readUInt32BE(16) || !h.readUInt32BE(20)) return false;
    let off=8, hasData=false, chunks=0;
    while(off+12<=size && ++chunks<=100000) {
      if(fs.readSync(fd,c,0,8,off)!==8) return false;
      const n=c.readUInt32BE(0), type=c.toString('ascii',4,8);
      if(off+12+n>size) return false;
      if(type==='IDAT' && n>0) hasData=true;
      if(type==='IEND') return n===0 && hasData && off+12===size;
      off+=12+n;
    }
    return false;
  } catch {return false;} finally {if(fd!==undefined)try{fs.closeSync(fd);}catch{}}
}

function pngSize(file) {
  try {
    const fd = fs.openSync(file, "r");
    const b = Buffer.alloc(24);
    fs.readSync(fd, b, 0, 24, 0);
    fs.closeSync(fd);
    if (b.toString("latin1", 1, 4) !== "PNG") return null;
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  } catch { return null; }
}

function dirSize(dir) {
  let total = 0;
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { try { total += fs.statSync(p).size; } catch {} }
    }
  };
  walk(dir);
  return total;
}

/** 读 model3.json 里登记的贴图，附实际像素尺寸（验收要看两档差异） */
function readTextures(dir, entry) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, entry), "utf8").replace(/^\uFEFF/, ""));
    const arr = (j.FileReferences && j.FileReferences.Textures) || [];
    return arr.map((rel) => {
      const fp = path.join(dir, String(rel));
      const s = pngSize(fp);
      return { file: String(rel), exists: fs.existsSync(fp), w: s ? s.w : null, h: s ? s.h : null };
    });
  } catch { return []; }
}

/** 校验 moc3 头：magic 必须是 MOC3，版本 3..5 */
export function checkMoc3(file) {
  try {
    const fd = fs.openSync(file, "r");
    const b = Buffer.alloc(8);
    const length=fs.fstatSync(fd).size;
    const read=fs.readSync(fd, b, 0, 8, 0);
    fs.closeSync(fd);
    if (length < 64 || read !== 8) return { ok:false,magic:null,version:null,error:"moc3 文件过短，可能损坏" };
    const magic = b.toString("latin1", 0, 4);
    const version = b[4];
    if (magic !== "MOC3") return { ok: false, magic, version, error: "moc3 头不是 MOC3（读到 " + JSON.stringify(magic) + "）" };
    if (version < MOC3_MIN_VERSION || version > MOC3_MAX_VERSION) {
      return { ok: false, magic, version, error: "moc3 版本 " + version + " 超出支持区间 " + MOC3_MIN_VERSION + ".." + MOC3_MAX_VERSION };
    }
    return { ok: true, magic, version, error: null };
  } catch (e) {
    return { ok: false, magic: null, version: null, error: "读 moc3 失败: " + String(e) };
  }
}

/** 检查一个模型目录：有 .model3.json + 至少一个 .moc3 + moc3 版本可用 */
export function inspectDir(dir) {
  const out = {
    dir, ok: false, entry: null, moc3: null, moc3Version: null,
    error: null, textures: [], sizeMB: 0,
  };
  if (!dir || !fs.existsSync(dir)) { out.error = "目录不存在: " + String(dir); return out; }
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name); }
  catch (e) { out.error = "目录读不出来: " + String(e); return out; }

  const m3 = names.filter((n) => n.toLowerCase().endsWith(".model3.json")).sort((a, b) => a.length - b.length);
  if (!m3.length) { out.error = "目录里没有 .model3.json"; return out; }
  out.entry = m3[0];
  let refs;
  try { refs = JSON.parse(fs.readFileSync(path.join(dir,out.entry),"utf8").replace(/^\uFEFF/,"")).FileReferences; }
  catch { out.error = "模型入口 JSON 无法解析"; return out; }
  const validFile = rel => {
    if (typeof rel !== "string" || !rel.trim()) return false;
    const abs = path.resolve(dir,rel);
    try { return abs.startsWith(path.resolve(dir) + path.sep) && fs.statSync(abs).isFile() && fs.statSync(abs).size > 0; }
    catch { return false; }
  };
  if (!validFile(refs?.Moc)) { out.error = "入口引用的 .moc3 不存在"; return out; }
  if (!Array.isArray(refs.Textures) || !refs.Textures.length || !refs.Textures.every(validFile)) {
    out.error = "模型贴图缺失或为空，请检查入口中的 Textures"; return out;
  }
  out.moc3 = refs.Moc;
  const m = checkMoc3(path.join(dir, out.moc3));
  out.moc3Version = m.version;
  if (!m.ok) { out.error = m.error; return out; }

  for (const rel of refs.Textures) {
    if (/\.png$/i.test(rel) && !validPngStructure(path.resolve(dir,rel))) {
      out.error = "模型 PNG 贴图损坏或不完整：" + rel; return out;
    }
  }
  out.textures = readTextures(dir, out.entry);
  out.sizeMB = +(dirSize(dir) / 1048576).toFixed(1);
  out.ok = true;
  return out;
}

function sanitize(name) {
  const s = String(name || "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "").trim();
  return s || "model";
}

function uniqueDir(root, base) {
  let dir = path.join(root, base);
  let n = 2;
  while (fs.existsSync(dir)) dir = path.join(root, base + "-" + n++);
  return dir;
}

function userDirs() {
  const root = modelsRoot();
  let ents = [];
  try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return ents.filter((e) => e.isDirectory()).map((e) => ({ name: e.name, path: path.join(root, e.name) }));
}

function describeBuiltin(b) {
  const dir = builtinBase(b.rel);
  const info = inspectDir(dir);
  return {
    ...info,
    id: b.id, label: b.label, source: "builtin",
    dir, entry: info.entry || "大肥鱼.model3.json",
  };
}

function describeUser(d) {
  const info = inspectDir(d.path);
  return { ...info, id: "user:" + d.name, label: d.name, source: "user", dir: d.path };
}

/** 全部模型 */
export function list() {
  const out = [];
  for (const b of BUILTIN) out.push(describeBuiltin(b));
  for (const d of userDirs()) out.push(describeUser(d));
  return out;
}

export function findModel(id) {
  return list().find((m) => m.id === id) || null;
}

/**
 * 模型库状态：到底有没有「能用的」模型。
 * 打包态（模型不入包）第一次启动时 usable 一定是空的 —— 这就是首启引导的判据。
 * empty=true 表示内置两套 + 用户模型库全都不行，此时不能白屏，要走 electron/firstrun.mjs。
 */
export function libraryStatus() {
  const all = list();
  const usable = all.filter((m) => m.ok);
  const unusable = all.filter((m) => !m.ok);
  return {
    empty: usable.length === 0,
    usable: usable.map((m) => ({ id: m.id, label: m.label, source: m.source, dir: m.dir, entry: m.entry, sizeMB: m.sizeMB })),
    unusable: unusable.map((m) => ({ id: m.id, label: m.label, source: m.source, dir: m.dir, error: m.error })),
    root: modelsRoot(),
    packaged: !!app.isPackaged,
    appRoot: ROOT,
    builtinRoots: BUILTIN.map((b) => ({ id: b.id, candidates: builtinCandidates(b.rel) })),
  };
}

/**
 * 当前生效模型：cfg.model = { id, dir, entry }。
 * 目录/入口没了就回落内置流畅（并写回 cfg），绝不白屏。
 */
export function resolveActive(cfg, saveCfg = () => {}, logger = log) {
  const want = cfg && cfg.model;

  // 从未选过（首次启动 / 老配置）：默认内置流畅。
  // 实测：高清档常驻 2097MB（GPU 进程 1413MB），流畅档 694MB，差 1.4GB。
  // 高清档在「设置 ▸ 贴图规格」里随时能切回来，不必默认吃满内存。
  if (!want) {
    const def = describeBuiltin(BUILTIN.find((b) => b.id === FALLBACK_ID) || BUILTIN[0]);
    if (def.ok) {
      cfg.model = { id: def.id, dir: def.dir, entry: def.entry };
      try { saveCfg(); } catch {}
      logger("cfg.model 未设置 → 默认内置流畅（高清档可在设置里切换）");
      return {
        id: def.id, dir: def.dir, entry: def.entry, label: def.label, source: "builtin",
        url: modelUrl(def.dir, def.entry), ok: true, fallback: false,
        moc3Version: def.moc3Version, textures: def.textures,
      };
    }
    logger("内置流畅读不到（" + def.error + "）→ 继续解析配置里的模型");
  }

  if (want && typeof want === "object" && want.dir && want.entry) {
    const entryPath = path.join(String(want.dir), String(want.entry));
    if (!isAllowedModelPath(String(want.dir))) {
      // 打包态只认「用户模型库」与 asar 之外的 resources。老配置可能还指着开发机的 public/assets，
      // 那种路径打包后既不在白名单里、也读不到（协议会 403）——直接当无效配置处理，别让启动去撞 403。
      logger("cfg.model 目录不在可读范围 → 回落（" + String(want.dir) + "）");
    } else if (fs.existsSync(entryPath)) {
      const info = inspectDir(String(want.dir));
      if (info.ok) {
        const known = BUILTIN.find((b) => b.id === want.id);
        return {
          id: String(want.id || "custom"),
          dir: String(want.dir),
          entry: String(want.entry),
          label: known ? known.label : path.basename(String(want.dir)),
          source: known ? "builtin" : "user",
          url: modelUrl(String(want.dir), String(want.entry)),
          ok: true,
          fallback: false,
          moc3Version: info.moc3Version,
          textures: info.textures,
        };
      }
      logger("cfg.model 目录存在但校验失败（" + info.error + "）→ 回落内置流畅");
    } else {
      logger("cfg.model 指向的模型文件不存在: " + entryPath + " → 回落内置流畅");
    }
  } else if (want) {
    logger("cfg.model 结构不完整: " + JSON.stringify(want) + " → 回落内置流畅");
  }

  const fb = describeBuiltin(BUILTIN.find((b) => b.id === FALLBACK_ID) || BUILTIN[1]);
  if (!fb.ok) {
    // 打包态（模型不入包）最常见的情形：内置两套都没有，但用户已经往模型库里放了一份。
    // 这时不能让启动变成「一个都没有」——按目录名序取第一份可用的用户模型写回 cfg。
    const usableUser = userDirs().map(describeUser).filter((m) => m.ok);
    if (usableUser.length) {
      const pick = usableUser[0];
      cfg.model = { id: pick.id, dir: pick.dir, entry: pick.entry };
      try { saveCfg(); } catch {}
      logger("内置两套都不可用（" + fb.error + "）→ 用模型库里的「" + pick.label + "」并写回 cfg.model");
      return {
        id: pick.id, dir: pick.dir, entry: pick.entry, label: pick.label, source: "user",
        url: modelUrl(pick.dir, pick.entry), ok: true, fallback: true,
        moc3Version: pick.moc3Version, textures: pick.textures,
      };
    }
    logger("内置流畅版也读不到，用户模型库也没有可用模型！", fb.error);
    return null;
  }
  cfg.model = { id: fb.id, dir: fb.dir, entry: fb.entry };
  try { saveCfg(); } catch {}
  return {
    id: fb.id, dir: fb.dir, entry: fb.entry, label: fb.label, source: "builtin",
    url: modelUrl(fb.dir, fb.entry), ok: true, fallback: true,
    moc3Version: fb.moc3Version, textures: fb.textures,
  };
}

/** 渲染侧用的 URL：petmodel://local/<逐段编码的绝对路径> */
export function modelUrl(dir, entry) {
  const segs = [];
  for (const s of path.resolve(String(dir)).split(/[\\/]+/)) if (s) segs.push(s);
  for (const s of String(entry).split(/[\\/]+/)) if (s) segs.push(s);
  return "petmodel://local/" + segs.map(encodeURIComponent).join("/");
}

/** petmodel URL → 磁盘路径（protocol.handle 用） */
export function urlToFile(urlStr) {
  const u = new URL(urlStr);
  const segs = u.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  if (!segs.length) return null;
  return segs.join(path.sep);
}

/** 协议只允许读模型库与内置 assets，避免变成任意文件读取通道 */
export function isAllowedModelPath(fp) {
  const p = path.resolve(fp);
  const roots = [
    modelsRoot(),
    ...BUILTIN.flatMap((b) => builtinCandidates(b.rel)),
  ].map((r) => path.resolve(r));
  return roots.some((r) => p === r || p.startsWith(r + path.sep));
}

/**
 * 导入一个模型目录（dialog 选完目录之后走这里；也可被自动化直接调用）。
 * 校验：有 .model3.json、有 .moc3、moc3 版本 ≤ 5 → 复制进模型库 → 复制后再校验一次。
 */
export function importFrom(srcDir, opts = {}) {
  const logger = opts.log || log;
  if (!srcDir || !fs.existsSync(srcDir)) return { ok: false, error: "目录不存在: " + String(srcDir) };
  let st;
  try { st = fs.statSync(srcDir); } catch (e) { return { ok: false, error: "读目录失败: " + String(e) }; }
  if (!st.isDirectory()) return { ok: false, error: "不是目录: " + srcDir };

  const src = inspectDir(srcDir);
  if (!src.ok) return { ok: false, error: src.error };
  if (src.moc3Version > MOC3_MAX_VERSION) {
    return { ok: false, error: "moc3 版本 " + src.moc3Version + " 高于本机 Core 支持上限 " + MOC3_MAX_VERSION };
  }

  const base = sanitize(path.basename(srcDir));
  const dst = uniqueDir(modelsRoot(), base);
  logger("导入", srcDir, "→", dst, "| entry", src.entry, "| moc3 v" + src.moc3Version, "|", src.sizeMB + "MB");
  try { fs.cpSync(srcDir, dst, { recursive: true }); }
  catch (e) { return { ok: false, error: "复制失败: " + String(e) }; }

  const info = inspectDir(dst);
  if (!info.ok) {
    try { fs.rmSync(dst, { recursive: true, force: true }); } catch {}
    return { ok: false, error: "复制后校验失败: " + info.error };
  }
  return {
    ok: true,
    model: { ...info, id: "user:" + path.basename(dst), label: path.basename(dst), source: "user", dir: dst },
  };
}

/** 删除导入的模型（内置的两套删不得） */
export function removeModel(id) {
  if (!id || !String(id).startsWith("user:")) return { ok: false, error: "只能删除导入的模型: " + String(id) };
  const name = String(id).slice(5);
  const dir = path.join(modelsRoot(), name);
  if (!fs.existsSync(dir)) return { ok: false, error: "模型不存在: " + dir };
  if (!isAllowedModelPath(dir)) return { ok: false, error: "路径越界: " + dir };
  try { fs.rmSync(dir, { recursive: true, force: true }); }
  catch (e) { return { ok: false, error: "删除失败: " + String(e) }; }
  return { ok: true, id, dir };
}

/** 切换生效模型：写 cfg.model（{id,dir,entry} 三字段）+ 落盘 */
export function switchTo(id, cfg, saveCfg = () => {}, logger = log) {
  const m = findModel(id);
  if (!m) return { ok: false, error: "没有这个模型: " + String(id) };
  if (!m.ok) return { ok: false, error: "模型不可用: " + (m.error || "未知原因") };
  cfg.model = { id: m.id, dir: m.dir, entry: m.entry };
  try { saveCfg(); } catch (e) { return { ok: false, error: "写配置失败: " + String(e) }; }
  logger("切换模型", m.id, "→ cfg.model =", JSON.stringify(cfg.model));
  return {
    ok: true,
    needRestart: true,
    model: {
      id: cfg.model.id, dir: cfg.model.dir, entry: cfg.model.entry,
      label: m.label, url: modelUrl(m.dir, m.entry),
    },
  };
}
