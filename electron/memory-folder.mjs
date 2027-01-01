// Project Fatfish · 记忆文件夹（0.4.6）
//
// 为什么要这一层：
//   SQLite 的 facts 表是「机器给的东西」—— key 是自动生成的，用户看不见，她也没法
//   主动往上写「我想记住这个」。日记是「按时间写的」，但没有结构。
//   这里给一个**人能直接打开看、她能主动读写的**文件夹，让记忆变成文件。
//
// 设计取舍：
//   · 纯 Markdown，不用数据库 —— 用户能直接打开，也能用 git 备份
//   · 固定目录 + 固定文件，不让她自己发明结构
//   · 只给 4 个操作：list / read / write / append
//   · 所有路径都在 memory/ 里面，不许 ../ 越狱

import fs from "node:fs";
import path from "node:path";

export const MEMORY_FILES = {
  "索引": { rel: "000-索引.md", desc: "目录：有哪些记忆文件、各写什么" },
  "用户": { rel: "人/用户.md", desc: "关于用户：习惯、偏好、在意的事、说过的话" },
  "我自己": { rel: "人/我自己.md", desc: "关于你自己：学会了什么、改变的想法、自我认知" },
  "关系": { rel: "人/关系.md", desc: "你们之间：一起做过的事、约定的东西、重要的时刻" },
  "做过的": { rel: "事/做过的.md", desc: "完成的事：时间 + 做了什么 + 结果" },
  "在做的": { rel: "事/在做的.md", desc: "进行中的任务：跨天接得上" },
  "坑": { rel: "事/坑.md", desc: "踩过的坑：什么不行、为什么、下次怎么办" },
};

const TEMPLATES = {
  "索引": "# 记忆索引\n\n本MD由小虾仁出品\n免费共享任何人皆可转载\n\n> 这是我自己的记忆目录。想看什么就翻对应文件。\n> 新的一天开始时，先读这里的「在做的」和「用户」。\n\n## 有什么\n\n| 文件 | 里面是什么 | 什么时候看 |\n|---|---|---|\n| 人/用户.md | 关于他：习惯、偏好、在意的事 | 每次对话前 |\n| 人/我自己.md | 关于我：学会了什么、怎么想的 | 想不起来自己是谁的时候 |\n| 人/关系.md | 我们一起做过的事 | 聊到过去的时候 |\n| 事/做过的.md | 完成的事 | 想知道「上次那个」怎么弄的 |\n| 事/在做的.md | 进行中的任务 | **每天第一件事：读这个** |\n| 事/坑.md | 踩过的坑 | 做事之前先看一眼，别重犯 |\n\n## 怎么用\n\n- 记事实 → 写进「用户」或「我自己」\n- 开始一件事 → 写进「在做的」\n- 做完了 → 从「在做的」挪到「做过的」\n- 搞砸了 → 写进「坑」，写清为什么\n",
  "用户": "# 关于他\n\n> 这里记关于他的事。只写确定的，不猜。\n> 每条一行，前面加日期。\n\n",
  "我自己": "# 关于我自己\n\n> 这里记我自己的事：学会了什么、改变了什么想法、发现自己擅长/不擅长什么。\n> 不是日记（日记在 memory/YYYY-MM-DD.md），是「沉淀下来的东西」。\n\n",
  "关系": "# 我们之间\n\n> 一起做过的事、说定的话、重要的时刻。\n> 不用记流水账，记那些「以后再提起还会有感觉」的。\n\n",
  "做过的": "# 做过的事\n\n> 完成的事。格式：- YYYY-MM-DD 做了什么 → 结果\n> 只记有结果的事，半途而废的写在「坑」里。\n\n",
  "在做的": "# 在做的事\n\n> **这个文件最重要。** 每天开始先读这里，知道自己昨天做到哪了。\n> 做完就删掉那一条，挪到「做过的」。\n\n",
  "坑": "# 踩过的坑\n\n> 什么不行、为什么不行、下次怎么办。\n> 格式：- YYYY-MM-DD 想做什么 → 怎么失败的 → 下次怎么做\n\n",
};

export function ensureMemoryFolder(userDataDir, log = () => {}) {
  const root = path.join(userDataDir, "memory");
  let created = 0;
  for (const [name, def] of Object.entries(MEMORY_FILES)) {
    const p = path.join(root, def.rel);
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      if (!fs.existsSync(p)) {
        fs.writeFileSync(p, TEMPLATES[name] || "# " + name + "\n\n", "utf8");
        created++;
      }
    } catch (e) {
      log("[memory-folder] 建 " + def.rel + " 失败", String(e));
    }
  }
  if (created) log("[memory-folder] 初始化 " + created + " 个记忆文件");
  return { ok: true, root, created };
}

function resolveFile(root, name) {
  const key = String(name || "").trim();
  if (!key) return { ok: false, error: "没给文件名" };
  if (MEMORY_FILES[key]) return { ok: true, abs: path.join(root, MEMORY_FILES[key].rel), label: key };
  for (const [label, def] of Object.entries(MEMORY_FILES)) {
    if (def.rel === key.replace(/\\/g, "/")) return { ok: true, abs: path.join(root, def.rel), label };
  }
  return { ok: false, error: "没有这个记忆文件：" + key + "。可用的有：" + Object.keys(MEMORY_FILES).join("、") };
}

export function listMemory(userDataDir) {
  const root = path.join(userDataDir, "memory");
  const files = [];
  for (const [label, def] of Object.entries(MEMORY_FILES)) {
    const p = path.join(root, def.rel);
    let size = 0, mtime = null;
    try { const st = fs.statSync(p); size = st.size; mtime = st.mtime.toISOString(); } catch {}
    files.push({ label, file: def.rel, desc: def.desc, size, mtime, exists: fs.existsSync(p) });
  }
  return { ok: true, root, files };
}

export function readMemory(userDataDir, name, { maxChars = 8000 } = {}) {
  const root = path.join(userDataDir, "memory");
  const r = resolveFile(root, name);
  if (!r.ok) return r;
  try {
    let text = fs.readFileSync(r.abs, "utf8");
    if (text.length > maxChars) text = text.slice(0, maxChars) + "\n\n…（后面还有 " + (text.length - maxChars) + " 字）";
    return { ok: true, label: r.label, file: MEMORY_FILES[r.label].rel, text, chars: text.length };
  } catch (e) {
    return { ok: false, error: "读不到：" + String((e && e.message) || e) };
  }
}

export function writeMemory(userDataDir, name, text) {
  const root = path.join(userDataDir, "memory");
  const r = resolveFile(root, name);
  if (!r.ok) return r;
  try {
    fs.mkdirSync(path.dirname(r.abs), { recursive: true });
    fs.writeFileSync(r.abs, String(text ?? ""), "utf8");
    return { ok: true, label: r.label, file: MEMORY_FILES[r.label].rel, chars: String(text ?? "").length };
  } catch (e) {
    return { ok: false, error: "写不进：" + String((e && e.message) || e) };
  }
}

export function appendMemory(userDataDir, name, text, { dated = true } = {}) {
  const root = path.join(userDataDir, "memory");
  const r = resolveFile(root, name);
  if (!r.ok) return r;
  const line = String(text ?? "").replace(/\r?\n/g, " ").trim();
  if (!line) return { ok: false, error: "内容是空的" };
  const d = new Date();
  const stamp = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  const prefix = dated ? "- " + stamp + " " : "- ";
  try {
    fs.mkdirSync(path.dirname(r.abs), { recursive: true });
    if (!fs.existsSync(r.abs)) fs.writeFileSync(r.abs, TEMPLATES[r.label] || "# " + r.label + "\n\n", "utf8");
    const tail = fs.readFileSync(r.abs, "utf8");
    fs.appendFileSync(r.abs, (tail && !tail.endsWith("\n") ? "\n" : "") + prefix + line + "\n", "utf8");
    return { ok: true, label: r.label, file: MEMORY_FILES[r.label].rel, line: prefix + line };
  } catch (e) {
    return { ok: false, error: "写不进：" + String((e && e.message) || e) };
  }
}
