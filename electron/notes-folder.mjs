// Project Fatfish · 外部记忆文件夹（0.4.6）
//
// 和 memory-folder.mjs 的区别：
//   memory-folder  = 「她自己写的」记忆，她读写
//   notes-folder   = 「用户自己的」笔记/资料，**她只读**
//
// 为什么要有这一层：
//   用户可能有一个 Obsidian 库、一堆 Markdown 笔记、或者一个资料文件夹。
//   接进来之后她回答问题时能基于真实资料，而不是只凭上下文猜。
//
// 设计取舍：
//   · 只读 —— 那是用户的资料，写坏了赔不起
//   · 白名单文件夹 —— 配置里没列的路径一律拒绝，防 ../ 越狱
//   · 不建索引 —— 第一版用按需扫描 + 关键词匹配，简单可靠
//   · 跳过 .git / node_modules / .obsidian 这些噪音目录

import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([".git", ".obsidian", ".trash", "node_modules", ".idea", ".vscode", "__pycache__", ".next", "dist", "build"]);

const DEFAULT_CFG = {
  enabled: false,
  folders: [],
  extensions: [".md", ".txt", ".json", ".csv", ".log", ".yml", ".yaml"],
  maxFileKB: 512,
  maxResults: 20,
  maxScanFiles: 5000,
};

export function normalizeNotesCfg(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: c.enabled === true,
    folders: Array.isArray(c.folders) ? c.folders.filter((x) => typeof x === "string" && x.trim()).map((x) => path.resolve(x)) : [],
    extensions: Array.isArray(c.extensions) && c.extensions.length
      ? c.extensions.map((x) => String(x).toLowerCase()).filter((x) => x.startsWith("."))
      : DEFAULT_CFG.extensions.slice(),
    maxFileKB: Math.max(1, Math.min(8192, Number(c.maxFileKB) || DEFAULT_CFG.maxFileKB)),
    maxResults: Math.max(1, Math.min(100, Number(c.maxResults) || DEFAULT_CFG.maxResults)),
    maxScanFiles: Math.max(100, Math.min(50000, Number(c.maxScanFiles) || DEFAULT_CFG.maxScanFiles)),
  };
}

function inScope(cfg, abs) {
  const t = path.resolve(abs);
  for (const root of cfg.folders) {
    const r = path.resolve(root);
    if (t === r) return { ok: true, root: r };
    if (t.startsWith(r + path.sep)) return { ok: true, root: r };
  }
  return { ok: false };
}

function collectFiles(cfg, root, limit) {
  let total = 0, matched = 0, bytes = 0;
  const list = [];
  const walk = (dir, depth) => {
    if (total >= limit || depth > 12) return;
    let items = [];
    try { items = fs.readdirSync(dir); } catch { return; }
    for (const name of items) {
      if (total >= limit) return;
      if (SKIP_DIRS.has(name)) continue;
      const p = path.join(dir, name);
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.isDirectory()) { walk(p, depth + 1); continue; }
      total++;
      if (!cfg.extensions.some((e) => name.toLowerCase().endsWith(e))) continue;
      matched++;
      bytes += st.size;
      list.push({ abs: p, size: st.size, mtime: st.mtimeMs });
    }
  };
  walk(root, 0);
  return { total, matched, bytes, list };
}

export function listFolders(cfg) {
  if (!cfg.enabled) return { ok: false, error: "外部记忆没启用（设置 → 记忆 → 接一个文件夹）" };
  if (!cfg.folders.length) return { ok: false, error: "还没配任何文件夹（设置 → 记忆 → 加一个路径）" };
  const out = cfg.folders.map((root, i) => {
    let exists = false, files = 0, mdFiles = 0, bytes = 0;
    try { exists = fs.existsSync(root) && fs.statSync(root).isDirectory(); } catch {}
    if (exists) {
      const hit = collectFiles(cfg, root, 999999);
      files = hit.total;
      mdFiles = hit.matched;
      bytes = hit.bytes;
    }
    return { index: i, path: root, exists, files, matched: mdFiles, bytes };
  });
  return { ok: true, folders: out, extensions: cfg.extensions };
}

export function treeNotes(cfg, { folder = 0, depth = 2 } = {}) {
  if (!cfg.enabled) return { ok: false, error: "外部记忆没启用" };
  const root = cfg.folders[folder];
  if (!root) return { ok: false, error: "没有第 " + folder + " 个文件夹（一共 " + cfg.folders.length + " 个）" };
  if (!fs.existsSync(root)) return { ok: false, error: "这个路径不存在了：" + root };
  const lines = [];
  const walk = (dir, prefix, d) => {
    if (d > depth) return;
    let items = [];
    try { items = fs.readdirSync(dir).sort(); } catch { return; }
    const shown = items.filter((n) => !SKIP_DIRS.has(n)).slice(0, 60);
    shown.forEach((name, i) => {
      const last = i === shown.length - 1;
      const p = path.join(dir, name);
      let st; try { st = fs.statSync(p); } catch { return; }
      if (st.isDirectory()) {
        lines.push(prefix + (last ? "└─ " : "├─ ") + name + "/");
        walk(p, prefix + (last ? "   " : "│  "), d + 1);
      } else {
        if (!cfg.extensions.some((e) => name.toLowerCase().endsWith(e))) return;
        lines.push(prefix + (last ? "└─ " : "├─ ") + name + "  " + fmtSize(st.size));
      }
    });
    if (items.length > shown.length) lines.push(prefix + "   …还有 " + (items.length - shown.length) + " 项");
  };
  lines.push(root);
  walk(root, "", 0);
  return { ok: true, root, depth, tree: lines.join("\n"), lines: lines.length };
}

export function searchNotes(cfg, { query, folder = null, maxResults = null } = {}) {
  if (!cfg.enabled) return { ok: false, error: "外部记忆没启用" };
  const q = String(query || "").trim();
  if (!q) return { ok: false, error: "没给关键词" };
  const limit = Math.min(cfg.maxResults, Number(maxResults) || cfg.maxResults);
  const maxBytes = cfg.maxFileKB * 1024;
  const roots = folder == null ? cfg.folders : [cfg.folders[folder]].filter(Boolean);
  if (!roots.length) return { ok: false, error: "没有可搜的文件夹" };

  const hits = [];
  let scanned = 0;
  const ql = q.toLowerCase();

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const { list } = collectFiles(cfg, root, cfg.maxScanFiles);
    for (const f of list) {
      if (hits.length >= limit) break;
      if (f.size > maxBytes) continue;
      scanned++;
      let text = "";
      try { text = fs.readFileSync(f.abs, "utf8"); } catch { continue; }
      const idx = text.toLowerCase().indexOf(ql);
      if (idx < 0) continue;
      const lines = text.split("\n");
      const lineNo = text.slice(0, idx).split("\n").length;
      const around = [];
      for (let i = Math.max(0, lineNo - 2); i < Math.min(lines.length, lineNo + 1); i++) {
        around.push({ n: i + 1, text: lines[i].slice(0, 200) });
      }
      hits.push({
        path: path.relative(root, f.abs).replace(/\\/g, "/"),
        root, line: lineNo, size: f.size, mtime: f.mtime, around,
      });
    }
  }
  return { ok: true, query: q, scanned, total: hits.length, hits, limit };
}

export function readNote(cfg, { path: rel, folder = 0 } = {}) {
  if (!cfg.enabled) return { ok: false, error: "外部记忆没启用" };
  const root = cfg.folders[folder];
  if (!root) return { ok: false, error: "没有第 " + folder + " 个文件夹" };
  const r = String(rel || "").trim();
  if (!r) return { ok: false, error: "没给文件路径" };
  const abs = path.resolve(root, r);
  const scope = inScope(cfg, abs);
  if (!scope.ok) return { ok: false, error: "这个路径不在接入的文件夹里：" + r };
  if (!fs.existsSync(abs)) return { ok: false, error: "文件不存在：" + r };
  const st = fs.statSync(abs);
  if (st.isDirectory()) return { ok: false, error: "这是个文件夹，不是文件（用 tree 看目录）" };
  const maxBytes = cfg.maxFileKB * 1024;
  if (st.size > maxBytes) return { ok: false, error: "文件太大（" + fmtSize(st.size) + "），超过上限 " + cfg.maxFileKB + "KB" };
  try {
    const text = fs.readFileSync(abs, "utf8");
    return { ok: true, path: r, abs, size: st.size, chars: text.length, lines: text.split("\n").length, text };
  } catch (e) {
    return { ok: false, error: "读不到：" + String((e && e.message) || e) };
  }
}

function fmtSize(n) {
  if (n < 1024) return n + "B";
  if (n < 1048576) return (n / 1024).toFixed(0) + "KB";
  return (n / 1048576).toFixed(1) + "MB";
}
