// IPC · AI 对话域：chat:send / chat:abort / chat:history / settings:get / settings:set
//
// 约定：
//  - API Key 只在主进程里出现。settings:get 只回 hasKey 布尔和来源（config/env），不回 Key 本身。
//  - 情绪不进正文流：主进程解析首行哨兵后，单独发 pet:emotion { tag, intensity }，
//    渲染进程据此驱动表情；正文走 chat:chunk 逐字上屏。
//  - 上下文窗口 = 人设 + 全部 facts + 最近 N 轮消息（memory.mjs 负责裁剪）。
//  - 配置复用主进程已有的 cfg 对象（electron/main.js 的 initConfig/saveCfg，落盘 %APPDATA%\大肥鱼桌宠\desk-pet.json）；
//    额外兼容一个手写的 config.json（用户可能直接改文件填 Key）。
import { ipcMain, app, shell } from "electron";
import fs from "node:fs";
import { searchIntent, searchChat } from "../chat-search.mjs";
import path from "node:path";
import { spawn } from "node:child_process";

import { openMemory, summarizeChat, summarizeDiary, extractMem } from "../memory.mjs";
import { runViaDsh, checkRuntime as checkDshRuntime } from "../dsh-runner.mjs";
import { captureScreen, moveTo, click as mouseClick, typeText, pressKey, waitUserIdle, scroll as mouseScroll, drag as mouseDrag } from "./screen.mjs";
import { createLlm, redact, DEFAULT_BASE_URL, DEFAULT_MODEL, DEFAULT_PERSONA, EMOTION_TAGS } from "../llm.mjs";
import { dialogueMood, hasSweetJealousy, playAside } from "../freud.mjs";
import { ragSearch, ragLine } from "../rag.mjs";
import { describeImage, parseSticker, randomSticker, listStickers, guessMime } from "../scene-tools.mjs";


const DB_FILE = "memory.sqlite";     // 记忆库放在 userData 下，跟 desk-pet.json 同目录

/**
 * 聊天内容也写进「她的记忆文件夹」：%APPDATA%/大肥鱼桌宠/memory/YYYY-MM-DD.md
 * 跟 screen-comment 插件写的是同一批文件，但这里写「对话」类型。
 * 只追加，不改不删；出任何错都静默（记忆写不进去不能影响聊天）。
 */
// =====================================================================================
// 自然语言 → 桌面操作
//
// 为什么不走 function calling：llm.mjs 是纯 SSE 流式 + thinking disabled，加 tools 要动核心链路。
// 改成「前置意图识别」：先用一次非流式的小请求判断她该不该出手，执行完再把结果塞回上下文。
// 代价是每句话多约 300 token、约 0.6 秒；换来的是核心聊天链路一行没动。
// =====================================================================================

// =====================================================================================
// ⚠️ 关键：Agent 的停止标志必须是模块级 let
//
// 为什么：runChat 里 `stopFlag = true`（用户喊停）、runAgent 里 `if (stopFlag)`（每步检查），
// 两处作用域不重叠，只能放在模块顶层。
//
// 之前的版本漏了这行声明 —— ESM（.mjs）默认严格模式，给未声明变量赋值会抛
// ReferenceError: stopFlag is not defined。这个异常又被 runChat 的意图识别 try 块吞掉，
// 结果就是：**每次判成 agent 都静默降级成普通聊天**，她只会说「本鱼没手，你自己弄」。
// action.log 里那行 `[intent] 失败 stopFlag is not defined` 就是这个。
// =====================================================================================
let stopFlag = false;
// MCP 由内置 DSH 自己管（它的 profile 里配了 mcp-client-pet），桌宠这边不再维护 MCP 中枢

/** 动作日志落盘：firstrun.log 只有启动信息，主进程 console.log 打包后看不见，只能自己写 */
function actionLog(...args) {
  const line = "[" + new Date().toISOString() + "] " + args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") + "\n";
  // app 还没 ready 时 getPath 会抛，退回 APPDATA 环境变量
  let base = "";
  try {
    if (app.isReady()) base = app.getPath("userData");
  } catch {}
  if (!base) {
    try { base = path.join(process.env.APPDATA || "", "大肥鱼桌宠"); } catch {}
  }
  if (!base) return;
  try {
    if (!fs.existsSync(base)) fs.mkdirSync(base, { recursive: true });
    fs.appendFileSync(path.join(base, "action.log"), line, "utf8");
  } catch {}
}

/**
 * 完整 Agent 会话日志：agent-full.log
 * 跟 action.log 的区别：这里不截断命令、不截断输出，并记下模型的原始决定。
 */
function agentTrace(_dir, tag, payload) {
  try {
    let base = "";
    try { if (app.isReady()) base = app.getPath("userData"); } catch {}
    if (!base) { try { base = path.join(process.env.APPDATA || "", "大肥鱼桌宠"); } catch {} }
    if (!base) return;
    const f = path.join(base, "agent-full.log");
    const ts = new Date().toLocaleString("zh-CN", { hour12: false });
    const body = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
    fs.appendFileSync(f,
      "\n" + "=".repeat(70) + "\n[" + ts + "] " + tag + "\n" + "-".repeat(70) + "\n" + body + "\n",
      "utf8");
  } catch {}
}

/**
 * 把 Agent 的执行轨迹写进记忆文件夹。
 * trail 只在内存里，一轮结束就丢 —— 写进 md 之后下一轮能参考。
 */
function logAgentTrail(userText, reply, trail, hitLimit) {
  try {
    let base = "";
    try { if (app.isReady()) base = app.getPath("userData"); } catch {}
    if (!base) { try { base = path.join(process.env.APPDATA || "", "大肥鱼桌宠"); } catch {} }
    if (!base) return;
    const dir = path.join(base, "memory");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const key = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0") + "-" + String(now.getDate()).padStart(2, "0");
    const f = path.join(dir, key + ".md");
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    const steps = (trail || []).map((t, i) => (i + 1) + ". " + (t.tool || "?") + (t.ok === false ? "（失败）" : "")).join("、");
    let head = "";
    if (!fs.existsSync(f)) {
      head = "# " + key + " · 大肥鱼的记忆\n\n本MD由小虾仁出品\n免费共享任何人皆可转载\n\n" +
        "> 她每次偷偷看一眼屏幕、每次被摸被蹭、每次聊天、每次动手改电脑，都在这里记一笔。\n\n---\n";
    }
    const entry = "\n## " + hh + ":" + mm + ":" + ss + "\n\n" +
      "- **他让我干活**：" + String(userText || "").replace(/\s+/g, " ").slice(0, 150) + "\n" +
      "- **我做了**：" + (steps || "（没调工具）") + (hitLimit ? " ← 到上限，没干完" : "") + "\n" +
      "- **我说**：" + String(reply || "").replace(/\s+/g, " ").slice(0, 200) + "\n";
    fs.appendFileSync(f, head + entry, "utf8");
  } catch {}
}

/** 常见程序的落地路径。找不到就报错，不假装成功。 */
const KNOWN_APPS = {
  "chrome": ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"],
  "谷歌浏览器": ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"],
  "edge": ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"],
  "firefox": ["C:\\Program Files\\Mozilla Firefox\\firefox.exe", "C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe"],
  "记事本": ["C:\\Windows\\System32\\notepad.exe"],
  "notepad": ["C:\\Windows\\System32\\notepad.exe"],
  "计算器": ["C:\\Windows\\System32\\calc.exe"],
  "calc": ["C:\\Windows\\System32\\calc.exe"],
  "画图": ["C:\\Windows\\System32\\mspaint.exe"],
  "资源管理器": ["C:\\Windows\\explorer.exe"],
  "explorer": ["C:\\Windows\\explorer.exe"],
  "任务管理器": ["C:\\Windows\\System32\\Taskmgr.exe"],
  "cmd": ["C:\\Windows\\System32\\cmd.exe"],
  "控制面板": ["C:\\Windows\\System32\\control.exe"],
  "汽水音乐": [path.join(process.env.LOCALAPPDATA || path.join(app.getPath("home"), "AppData", "Local"), "Programs", "Soda Music", "SodaMusicLauncher.exe")],
};

/** 中文名 → 磁盘上的目录/文件名关键词。中文 App 名匹配不上英文目录，必须过一层。 */
const APP_ALIASES = {
  "汽水音乐": ["soda music", "sodamusic", "soda"],
  "抖音": ["douyin", "tiktok"],
  "微信": ["wechat", "weixin"],
  "企业微信": ["wxwork", "wecom"],
  "qq": ["tencent", "qq"],
  "网易云音乐": ["cloudmusic", "netease"],
  "网易云": ["cloudmusic", "netease"],
  "钉钉": ["dingtalk"],
  "飞书": ["feishu", "lark"],
  "腾讯会议": ["wemeet", "tencent meeting"],
  "百度网盘": ["baidunetdisk", "baidu netdisk"],
  "迅雷": ["thunder", "xunlei"],
  "哔哩哔哩": ["bilibili"],
  "b站": ["bilibili"],
  "vscode": ["microsoft vs code", "vscode", "code"],
  "visual studio code": ["microsoft vs code", "vscode"],
  "steam": ["steam"],
  "qq音乐": ["qqmusic", "qq music"],
  "酷狗": ["kugou"],
  "搜狗输入法": ["sogou"],
};

/** 在常见安装目录里按名字搜 exe。返回第一个像样的候选。 */
function searchAppExe(name) {
  const kw0 = String(name || "").toLowerCase().replace(/\s+/g, "");
  if (!kw0) return "";
  // 别名优先
  const aliases = APP_ALIASES[kw0] || APP_ALIASES[name] || [];
  const keywords = [kw0, ...aliases.map((a) => a.replace(/\s+/g, ""))];

  const roots = [
    "C:\\Program Files",
    "C:\\Program Files (x86)",
    (() => { try { return path.join(app.getPath("home"), "AppData", "Local", "Programs"); } catch { return ""; } })(),
    (() => { try { return path.join(app.getPath("home"), "AppData", "Local"); } catch { return ""; } })(),
  ].filter(Boolean);

  const hitDirs = [];
  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root); } catch { continue; }
    for (const d of entries) {
      const dk = d.toLowerCase().replace(/\s+/g, "");
      if (!keywords.some((k) => dk.includes(k) || k.includes(dk))) continue;
      hitDirs.push(path.join(root, d));
    }
  }

  // 在命中的目录里找 exe（跳过卸载/更新/崩溃报告）
  for (const dir of hitDirs) {
    let files = [];
    try { files = fs.readdirSync(dir); } catch { continue; }
    const exes = files.filter((f) => /\.exe$/i.test(f) && !/unins|update|crash|setup|install/i.test(f));
    // 优先名字里带 launcher 或跟关键词最像的
    exes.sort((a, b) => {
      const sa = /launcher/i.test(a) ? 2 : 0;
      const sb = /launcher/i.test(b) ? 2 : 0;
      return sb - sa;
    });
    if (exes.length) {
      actionLog("[searchAppExe] 命中", dir, "→", exes[0]);
      return path.join(dir, exes[0]);
    }
    // 目录里没有 exe（比如只有版本号子目录）→ 再看一层
    for (const sub of files) {
      const subPath = path.join(dir, sub);
      try {
        if (!fs.statSync(subPath).isDirectory()) continue;
        const subExes = fs.readdirSync(subPath).filter((f) => /\.exe$/i.test(f) && !/unins|update|crash|setup|install/i.test(f));
        if (subExes.length) {
          actionLog("[searchAppExe] 命中（子目录）", subPath, "→", subExes[0]);
          return path.join(subPath, subExes[0]);
        }
      } catch {}
    }
  }
  return "";
}

/** 找浏览器 exe：优先已知路径，再用 where 查 */
function findBrowserExe() {
  for (const k of ["chrome", "edge", "firefox"]) {
    for (const p of KNOWN_APPS[k]) {
      try { if (fs.existsSync(p)) return p; } catch {}
    }
  }
  return "";
}

/**
 * 当前时间，每次调用现算。
 * 写死会让模型把日期编成训练集里的某一天（之前真发生过：让它写今天日期，它写了 2025-01-01）。
 */
function nowText() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const week = "日一二三四五六"[d.getDay()];
  return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) +
    " 星期" + week + " " + p2(d.getHours()) + ":" + p2(d.getMinutes());
}

const INTENT_RULES_BASE = [
  "判断用户是不是要让桌面助手执行操作。只返回 JSON，不要代码块标记、不要解释。",
  '能执行的动作：{"action":"open_url","args":{"url":"https://完整地址"}}',
  '             {"action":"open_app","args":{"name":"程序名"}}',
  '             {"action":"click","args":{"target":"要点的东西的自然语言描述"}}',
  '             {"action":"create_file","args":{"dir":"desktop","name":"日记.txt","content":"文件内容"}}',
  '             {"action":"agent","args":{}}',
  '             {"action":"stop","args":{}}',
  '             {"action":"none","args":{}}',
  "判断规则：",
  '- "在浏览器打开抖音" / "打开抖音网站" / "上B站" → open_url，url 用 https:// 开头',
  '- 只做一件事的"打开记事本" / "启动微信" / "开一下计算器" → open_app，name 填程序名',
  '   ⚠️ 但"打开 X"后面还跟着"做什么"，一律走 agent —— open_app 只会启动程序，不会操作它：',
  '     ✗ "用计算器算 123 乘 45"      → 判 open_app 就只会弹出计算器，数字根本没算',
  '     ✗ "打开记事本打一句话"        → 判 open_app 就只会打开空白记事本',
  '     ✗ "在浏览器里搜XX"            → 判 open_app 就只会弹出浏览器',
  '     ✓ 上面三条都该走 agent，由它一步一步点按钮/打字',
  '   判据：句子里除了"打开"还有第二个动作（算、打、搜、找、填、选、点），就是 agent。',
  '- "点一下XX" / "找到XX点它" / "帮我按那个按钮" → click，target 填描述',
  '- "在桌面创个日记文档" / "新建一个XX文件" / "帮我建个 txt" → create_file',
  '    · dir 只能是 desktop / documents / downloads / pictures 之一',
  '    · name 带扩展名（.txt / .md / .json / .csv），不填就 .txt',
  '    · content 是文件内容；用户没说内容就留空字符串',
  '- 其他需要"动手改这台电脑"的事 → agent。比如：',
  '    "把桌面截图存到文档里" / "查一下C盘还剩多少空间" / "把这个文件夹里的图片都改名" /',
  '    "看看我电脑上装了什么软件" / "帮我把这段代码存成文件" / "整理一下下载文件夹"',
  '  ⚠️ 只要用户想让你**操作电脑**（不是问问题、不是聊天），而上面三个动作都办不了，就选 agent。',
  '- "停" / "别做了" / "不用了" / "够了" / "停下" / "取消" → stop（用户要中止你正在干的事）',
  "- 只是聊天、问问题、要建议 → none",
  "",
  "⚠️ 但下面这些虽然是「问」，也一律走 agent —— 因为答案必须现查，不能靠记忆编：",
  '- "去 GitHub 上找 XX" / "搜一下 star 最多的 XX" / "GitHub 上有没有 XX 项目" → agent',
  '- "查一下最新的 XX" / "现在 XX 是什么版本" / "最近有什么新的 XX" → agent',
  '- "看看这个网址写了什么" / "读一下这个页面" → agent',
  '- 任何涉及「网上的信息」「最新」「现在」「star / 下载量 / 排名」的 → agent',
  "  理由：你自己编一个名字和 star 数，用户拿去用会出事。宁可现查，查不到就说查不到。",
  "",
  "⚠️ 还有一类「问」也必须走 agent —— 问的是「此刻的画面」：",
  '- "你猜一猜我在干什么" / "看看我在干嘛" / "我手上拿着什么" / "我戴眼镜吗" /',
  '- "我背后是什么" / "现在我屏幕上是什么" / "我在哪" / "我穿什么"',
  '- 任何需要「看现在这一秒的画面」才能回答的问题（屏幕 / 摄像头）→ agent',
  "  理由：这些只有 pet_look 能拍到现在。走 none 的普通聊天没有这个工具，你只能拿记忆编 ——",
  "  实测踩过：他说「你猜一猜我在干什么」，判成 none，她没工具只能编「你在刷抖音」。",
  "  判据：**这个答案需要「看见」才能答吗？** 需要 → agent，不管句式像不像问问题。",
  "- 拿不准 → none（宁可不动手）",
  "常见网站自己补全域名：抖音 douyin.com、B站 bilibili.com、淘宝 taobao.com、",
  "知乎 zhihu.com、微博 weibo.com、GitHub github.com、YouTube youtube.com、",
  "百度 baidu.com、小红书 xiaohongshu.com、网易云 music.163.com。",
].join("\n");

/** 意图规则 + 当前时间。用户说「写今天的日期」时要靠这个，不然模型会编。 */
// 注意：INTENT_RULES_BASE 已经是 join 过的字符串，这里不能再 join。
const INTENT_RULES = () => INTENT_RULES_BASE + "\n\n当前时间：" + nowText();

/**
 * Agent 的系统提示词。每次拼上当前时间 —— 写死会让模型把日期编成训练集里的某一天。
 */
/** 带对话历史的 JSON 调用（Agent 循环用） */
async function askJson(s, messages, maxTokens) {
  const url = String(s.baseURL || "").replace(/\/+$/, "") + "/chat/completions";
  const body = {
    model: s.model,
    messages,
    max_tokens: maxTokens || 2600,
    temperature: 0.2,
    thinking: { type: "disabled" },
  };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 180000);
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + s.apiKey },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
  } finally { clearTimeout(t); }
  if (!res.ok) throw new Error("HTTP " + res.status);
  const j = await res.json();
  let out = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (Array.isArray(out)) out = out.map((x) => (typeof x === "string" ? x : (x && x.text) || "")).join("");
  const raw = String(out || "").trim();
  const cleaned = raw.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();

  // 只有「是普通对象、且带 tool 字段」才算合法。
  // 实测模型偶尔返回 ["shell", {...}] 这种数组，JSON.parse 会成功但 tool 是 undefined，
  // 一路传下去就变成记忆里那行「1. undefined（失败）」——占全部任务的 40%。
  const isCall = (o) => o && typeof o === "object" && !Array.isArray(o) && typeof o.tool === "string" && o.tool;

  const tryParse = (txt) => {
    try {
      const o = JSON.parse(txt);
      if (isCall(o)) return o;
      if (Array.isArray(o)) {
        const found = o.find(isCall);
        if (found) return found;
      }
      // 模型可能包了一层 {"action":{...}} 之类
      if (o && typeof o === "object") {
        for (const k of Object.keys(o)) {
          if (isCall(o[k])) return o[k];
        }
      }
    } catch {}
    return null;
  };

  const a1 = tryParse(cleaned);
  if (a1) return a1;
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) {
    const a2 = tryParse(m[0]);
    if (a2) return a2;
  }
  return { tool: "parse_error", args: { raw: raw.slice(0, 300) }, why: "上一句不是合法 JSON" };
}

/** 非流式的一次性调用（意图识别 / 视觉定位共用） */
async function onceJson(s, sysPrompt, userContent) {
  const url = String(s.baseURL || "").replace(/\/+$/, "") + "/chat/completions";
  const body = {
    model: s.model,
    messages: [
      { role: "system", content: sysPrompt },
      { role: "user", content: userContent },
    ],
    max_tokens: 2600,            // 推理模型：低于 2000 正文会被 reasoning 挤空
    temperature: 0.1,
    thinking: { type: "disabled" },
  };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 60000);
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + s.apiKey },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
  } finally { clearTimeout(t); }
  if (!res.ok) throw new Error("HTTP " + res.status);
  const j = await res.json();
  let out = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (Array.isArray(out)) out = out.map((x) => (typeof x === "string" ? x : (x && x.text) || "")).join("");
  const raw = String(out || "").trim();
  const cleaned = raw.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try { return JSON.parse(cleaned); } catch {}
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return null;
}

/**
 * 网格逐层收敛定位 —— 解决「让模型给坐标」误差几百像素的问题。
 *
 * 原理：模型做「坐标回归」很差，做「九宫格分类」很准。
 * 所以不问「它在哪」，而是问「它在九个格子的哪一个」，然后只保留那一格再问一次。
 * 4 层下来：屏幕 1700px → 566 → 188 → 62 → 21px，精度约 ±10px。
 */
/**
 * 常见操作的快捷键映射。
 *
 * 为什么要有这个：音乐播放器的播放键只有 56px，视觉定位误差能到 150px。
 * 但空格键在任何播放器里都是播放/暂停 —— 确定性 100%，不依赖任何视觉能力。
 * 原则：能用快捷键就别用像素。
 */
/**
 * 尝试用快捷键完成操作。认不出就打空格试试（播放器的通用键）。
 * @returns {{key:string, note:string}|null} 认不出对应热键就返回 null，交给视觉点击
 */
/**
 * 二分收敛定位 —— 解决「模型看不清小图标」的问题。
 *
 * 为什么不用九宫格：整屏缩到 560px 后，56px 的按钮只剩 18px，模型在第 1 层就说「不在」。
 * 二分法每层只问「在哪一 half」，二选一比 9 选 1 简单得多；而且每层都重截该区域，
 * 图会被自动放大到接近目标真实尺寸，越问越清楚。
 *
 * 每层一次调用，6 层就能从 1707px 收敛到 27px。每层都保存判定结果，失败可回溯。
 */
/**
 * 在屏幕上找到 target 并点它。**两步定位**，专治小按钮点不准。
 *
 * 为什么不能只截一张图：播放按钮 30px 宽，全屏缩到 1000px 后只剩 12px，
 * 视觉模型在这种尺寸下的坐标误差能到几十像素 —— 点到隔壁去了。
 *
 * 第 1 步：全屏粗定位（1000px）→ 拿到「大概在哪」
 * 第 2 步：以那个点为中心裁 40% 区域，放大到 1000px（相当于 2.5 倍）→ 精确定位
 */
/** 执行一个工具，返回给模型看的纯文本结果 */
/**
 * 把工具输出里的密钥打码。
 *
 * 为什么必须有这一层：prompt 规则 15 只是「劝」她别读敏感文件，
 * 实际发生过她 Get-Content plugin-config.json 把 DeepSeek Key 明文读到
 * action.log 和记忆文件里的事。代码层兜底比 prompt 可靠。
 */
/**
 * 从模型返回里挑出正文。
 * askJson/onceJson 强制 JSON，模型有时按我们说的字段给，有时自己编字段名，
 * 有时干脆返回纯文本被包成 { tool: "parse_error", args: { raw: "..." } }。
 * 这里按优先级挨个试，保证拿得到东西。
 */
function pickText(r) {
  if (!r) return "";
  if (typeof r === "string") return r.trim();
  if (r.tool === "parse_error" && r.args && typeof r.args.raw === "string") {
    return String(r.args.raw).trim();
  }
  const keys = ["text", "content", "scene", "summary", "result", "output", "文字", "内容", "描述"];
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  const vals = Object.values(r).filter((v) => typeof v === "string" && v.trim());
  if (vals.length === 1) return String(vals[0]).trim();
  try { return JSON.stringify(r).slice(0, 600); } catch { return ""; }
}

function sanitizeOutput(s) {
  return String(s == null ? "" : s)
    // sk- 开头的 key（DeepSeek / OpenAI / Anthropic 都是这个前缀）
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, "sk-***已隐藏***")
    // Bearer token
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, "$1***已隐藏***")
    // JSON / ini 里的 apiKey / token / secret / password
    .replace(/("?(?:api[_-]?key|apikey|token|secret|password|passwd)"?\s*[:=]\s*")[^"]{6,}"/gi, '$1***已隐藏***"')
    // xoxb- / ghp_ / AKIA 这类常见前缀
    .replace(/(xox[baprs]-|ghp_|gho_|AKIA)[A-Za-z0-9-]{10,}/g, "$1***已隐藏***");
}

/** 对外的 runTool：跑完统一过一遍密钥过滤 */
/**
 * 跑一轮 Agent 循环。
 * @param {string} text 用户的话
 * @param {object} s settings
 * @param {Function} log 日志
 * @param {number} maxSteps 最多几步（防跑飞）
 */
/**
 * 跑 Agent，直到任务真的完成 —— 不是跑一轮就停。
 *
 * 三个层级：
 *   步（step）  单次「想 → 做 → 看结果」，上限 maxSteps
 *   轮（round） 一步用完就停？不。自动续下一轮，把「还没完」告诉它，让它接着做
 *   总（total） 总步数兜底，防跑飞
 *
 * 什么时候停：模型自己说 done / 轮数上限 / 总步数上限 / 用户说「停」
 */
/** 执行一个动作，返回给模型看的结果描述 *//** 执行一个动作，返回给模型看的结果描述 */
async function runAction(intent, s, log, cfgOpenUrlMode) {
  const a = String(intent && intent.action || "none");
  const args = (intent && intent.args) || {};

  if (a === "open_url") {
    let url = String(args.url || "").trim();
    if (!url) return null;
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;

    const mode = String(cfgOpenUrlMode || "human");

    // fast：系统 API，0.1 秒，不碰鼠标
    if (mode === "fast") {
      await shell.openExternal(url);
      log("已打开网址（fast）", url);
      return { kind: "url", value: url, text: "已经在浏览器打开了 " + url, mode: "fast" };
    }

    // human：像人一样 —— 划到地址栏 → 停一下 → 点它 → 打字 → 回车
    // 关键：每一步都要有肉眼能看见的停顿，否则你会以为鼠标没动。
    actionLog("[open_url] 拟人模式", url);
    try {
      const shot = await captureScreen({ maxWidth: 1600, format: "jpeg", quality: 84 });
      actionLog("[open_url] 截屏", shot && shot.ok ? shot.width + "x" + shot.height : "失败");

      let usedMouse = false;

      // ================= 第 1 步：看现在的界面是什么 =================
      // 不能直接找地址栏 —— 桌面上没有地址栏，模型会按惯性编一个坐标出来。
      // 先问「有没有浏览器」，再决定下一步做什么。
      let probe = null;
      if (shot && shot.ok) {
        probe = await onceJson(
          s,
          "你是屏幕识别助手。只回答看到的事实，不要推测，不要按常理脑补。",
          [
            { type: "text", text:
              "看这张屏幕截图。\n" +
              "问题 1：画面上有没有打开的浏览器窗口（Chrome / Edge / Firefox / 任何带地址栏的浏览器）？\n" +
              "问题 2：如果有，它的**地址栏**在哪？\n" +
              "  ⚠️ 地址栏 = 能输入网址的那一条：左边有锁或站点图标，中间显示当前网址，右边有刷新/收藏按钮。\n" +
              "  ⚠️ **不是**标签页栏（上面那些显示网页标题的小方块，比如「百度一下」「新标签页」）。\n" +
              "  ⚠️ **不是**书签栏（一排收藏的快捷链接）。\n" +
              "  ⚠️ 地址栏通常在标签页栏的**下面一行**。坐标一定要给地址栏那一条的中间，不是标签页。\n" +
              "问题 3：如果**没有**浏览器，那任务栏（屏幕最底部那条）上有没有浏览器的图标？桌面（左半边）上有没有浏览器的快捷方式？\n\n" +
              '只返回 JSON：\n' +
              '{"hasBrowser":true或false,\n' +
              ' "addressBar":{"found":true或false,"x":整数,"y":整数},\n' +
              ' "browserIcon":{"found":true或false,"x":整数,"y":整数,"what":"描述"}}\n\n' +
              "⚠️ 画面上是桌面或别的程序时，hasBrowser 必须 false，addressBar.found 也必须 false。\n" +
              "⚠️ 绝对不要因为「地址栏一般在这个位置」就编坐标。" },
            { type: "image_url", image_url: { url: "data:image/jpeg;base64," + shot.data } },
          ]
        );
        actionLog("[open_url] 界面判断", JSON.stringify(probe));
      }

      const kx = shot && shot.ok ? shot.displayBounds.width / shot.width : 1;
      const ky = shot && shot.ok ? shot.displayBounds.height / shot.height : 1;
      const toScreen = (ix, iy) => ({
        x: Math.round((shot.displayBounds.x || 0) + Number(ix) * kx),
        y: Math.round((shot.displayBounds.y || 0) + Number(iy) * ky),
      });

      // ================= 第 2 步：没有浏览器 → 用程序把它拉起来 =================
      // 为什么不用「视觉找任务栏图标」：截图缩到 800px 宽，任务栏图标只有 10×10 像素，
      // 模型认不出来（实测它直接回 found:false，整条鼠标路径就废了）。
      // 改成从已知路径启动浏览器 —— 100% 可靠；启动之后的地址栏操作照样走鼠标，你看得见。
      let shotForBar = shot;
      let probeForBar = probe;

      if (probe && !probe.hasBrowser) {
        const exe = findBrowserExe();
        actionLog("[open_url] 没浏览器 → 准备启动", exe || "（没找到浏览器 exe）");
        if (exe) {
          try {
            const child = spawn(exe, [], { detached: true, stdio: "ignore" });
            child.on("error", () => {});
            child.unref();
            actionLog("[open_url] 已启动", exe);
          } catch (e) {
            actionLog("[open_url] 启动异常", String(e && e.message ? e.message : e));
          }
          // 等浏览器把窗口画出来（冷启动 2~4 秒，给足）
          await new Promise((r) => setTimeout(r, 3600));

          // 重新截屏 + 重新判断地址栏在哪
          const shot2 = await captureScreen({ maxWidth: 1600, format: "jpeg", quality: 82 });
          if (shot2 && shot2.ok) {
            const p2 = await onceJson(
              s,
              "你是屏幕识别助手。只回答看到的事实，不要推测。",
              [
                { type: "text", text:
                  "看这张屏幕截图（" + shot2.width + "x" + shot2.height + "）。\n" +
                  "1) 画面上有没有打开的浏览器窗口？\n" +
                  "2) 如果有，它的地址栏（能看见网址、前面有锁图标的那种输入框）在哪？\n\n" +
                  '只返回 JSON：{"hasBrowser":true或false,"addressBar":{"found":true或false,"x":整数,"y":整数}}\n' +
                  "⚠️ 如果画面上还是桌面、或者浏览器窗口还没出来，hasBrowser 就是 false。" },
                { type: "image_url", image_url: { url: "data:image/jpeg;base64," + shot2.data } },
              ]
            );
            actionLog("[open_url] 启动后再判断", JSON.stringify(p2));
            shotForBar = shot2;
            probeForBar = p2;
          }
        } else {
          actionLog("[open_url] 没找到浏览器 exe，只能走系统 API");
        }
      }

      // ================= 第 3 步：有浏览器 → 鼠标划到地址栏点一下 =================
      // 双保险：先用 Ctrl+L 把焦点强行塞进地址栏（100% 可靠），
      // 再用鼠标划过去点一下 —— 这样你看到的是「鼠标在操作」，实际聚焦不会失败。
      // 点击同一位置不会让地址栏失焦，所以两条腿不冲突。
      if (!usedMouse && probeForBar && probeForBar.hasBrowser) {
        // ① 保底：快捷键聚焦地址栏
        await pressKey("CTRL+L");
        await new Promise((r) => setTimeout(r, 220));
        actionLog("[open_url] 已用 Ctrl+L 聚焦地址栏（保底）");

        // ② 鼠标划到地址栏位置（有坐标就点，没坐标就划到窗口上部）
        let target = null;
        if (probeForBar.addressBar && probeForBar.addressBar.found) {
          const kx3 = shotForBar.displayBounds.width / shotForBar.width;
          const ky3 = shotForBar.displayBounds.height / shotForBar.height;
          target = {
            x: Math.round((shotForBar.displayBounds.x || 0) + Number(probeForBar.addressBar.x) * kx3),
            y: Math.round((shotForBar.displayBounds.y || 0) + Number(probeForBar.addressBar.y) * ky3),
          };
        }

        if (target) {
          actionLog("[open_url] 鼠标划到地址栏", target.x + "," + target.y);
          const mv = await moveTo(target.x, target.y, { arc: 0.18, jitter: 0.4, durationMs: 1500 });
          actionLog("[open_url] 移动完成", JSON.stringify({ mode: mv && mv.mode, steps: mv && mv.steps, ms: mv && mv.durationMs, arc: mv && mv.arcOffset }));
          await new Promise((r) => setTimeout(r, 450));     // 瞄准
          const cl = await mouseClick({ button: "left", clicks: 1, moveFirst: false });
          actionLog("[open_url] 点击地址栏", JSON.stringify(cl));

          // ③ 局部复查只用来「报告」，不再阻断 —— 因为聚焦已经由 Ctrl+L 保证了
          try {
            const cropW = Math.round(shotForBar.width * 0.55);
            const cropH = Math.round(shotForBar.height * 0.12);
            const kx3 = shotForBar.displayBounds.width / shotForBar.width;
            const ky3 = shotForBar.displayBounds.height / shotForBar.height;
            const left = Math.max(0, Math.min(shotForBar.width - cropW, Math.round(Number(probeForBar.addressBar.x) - cropW / 2)));
            const top = Math.max(0, Math.min(shotForBar.height - cropH, Math.round(Number(probeForBar.addressBar.y) - cropH / 2)));
            const sub = await captureScreen({ rect: { x: left * kx3, y: top * ky3, width: cropW * kx3, height: cropH * ky3 }, maxWidth: 640, format: "jpeg", quality: 80 });
            if (sub && sub.ok) {
              const chk = await onceJson(s, "你是屏幕识别助手。只回答看到的事实。", [
                { type: "text", text: "这块区域里有没有浏览器地址栏？\n只返回 JSON：{\"isAddressBar\":true或false,\"what\":\"你看到的是什么\"}" },
                { type: "image_url", image_url: { url: "data:image/jpeg;base64," + sub.data } },
              ]);
              actionLog("[open_url] 位置复查（仅记录，不阻断）", JSON.stringify(chk));
            }
          } catch {}

          usedMouse = true;
          await new Promise((r) => setTimeout(r, 300));
        } else {
          actionLog("[open_url] 没给坐标，只做了 Ctrl+L，鼠标不动");
        }
      }

      // ================= 第 4 步：鼠标方案走不通 → 系统 API 兜底 =================
      if (!usedMouse) {
        actionLog("[open_url] 没有任何浏览器窗口，回退系统 API");
        await shell.openExternal(url);
        return {
          kind: "url", value: url,
          text: "没找到能点的浏览器，我直接用系统打开了 " + url,
          mode: "fast-fallback", usedMouse: false,
        };
      }

      // ⑤ 全选旧 URL 再打（否则会拼在原地址后面）
      await pressKey("CTRL+A");
      await new Promise((r) => setTimeout(r, 120));
      // 打字放慢：62~100ms/字符，肉眼能看见一个个字符落下来
      const typed = await typeText(url, { charDelayMs: 62, jitterMs: 38 });
      actionLog("[open_url] 打字", JSON.stringify(typed));
      await new Promise((r) => setTimeout(r, 250));

      // ⑥ 回车（pressKey 内部已经按两次、每次按住 90ms）
      await pressKey("ENTER");
      actionLog("[open_url] 回车完成，等 1.2s 看有没有进去");
      await new Promise((r) => setTimeout(r, 1200));

      // ⑦ 验证：地址栏里现在是不是这个网址？不是就再补一次回车
      let landed = false;
      try {
        const shot3 = await captureScreen({ maxWidth: 1600, format: "jpeg", quality: 84 });
        if (shot3 && shot3.ok) {
          const v = await onceJson(s, "你是屏幕识别助手。只回答看到的事实，不要推测。", [
            { type: "text", text:
              "看这张浏览器截图。\n" +
              "1) 地址栏里现在显示的网址是什么？\n" +
              "2) 网页内容加载出来了吗？\n\n" +
              '只返回 JSON：{"url":"地址栏里的完整网址","loaded":true或false}' },
            { type: "image_url", image_url: { url: "data:image/jpeg;base64," + shot3.data } },
          ]);
          actionLog("[open_url] 回车后验证", JSON.stringify(v));

          const domain = url.replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0].toLowerCase();
          const shown = String((v && v.url) || "").toLowerCase();
          if (shown.includes(domain)) {
            landed = true;
            actionLog("[open_url] 确认已进入 " + domain);
          } else {
            actionLog("[open_url] 地址栏里没有 " + domain + "（显示的是 " + shown.slice(0, 60) + "），补一次回车");
            await pressKey("ENTER");
            await new Promise((r) => setTimeout(r, 1000));
            landed = true;   // 补过了就算过，不再循环
          }
        }
      } catch (e) {
        actionLog("[open_url] 验证异常", String(e && e.message ? e.message : e));
      }

      return {
        kind: "url", value: url,
        text: (usedMouse ? "已经用鼠标点开地址栏，把 " : "用快捷键聚焦地址栏，把 ") + url + " 敲进去并回车了",
        mode: "human", usedMouse, landed,
      };
    } catch (e) {
      actionLog("[open_url] 拟人模式异常，回退 fast", String(e && e.message ? e.message : e));
      await shell.openExternal(url);
      return { kind: "url", value: url, text: "已经打开了 " + url, mode: "fast-fallback" };
    }
  }

  if (a === "create_file") {
    const dirKey = String(args.dir || "desktop").trim().toLowerCase();
    const rawName = String(args.name || "").trim();
    const content = String(args.content == null ? "" : args.content);

    if (!rawName) return { kind: "file", value: "", text: "没说要建什么文件（名字是空的）", failed: true };

    // 只允许写到这几个位置，别的一律拒绝
    const DIR_MAP = { desktop: "desktop", "桌面": "desktop", documents: "documents", "文档": "documents", downloads: "downloads", "下载": "downloads", pictures: "pictures", "图片": "pictures" };
    const which = DIR_MAP[dirKey] || DIR_MAP[dirKey.replace(/[^a-z\u4e00-\u9fff]/g, "")] || "desktop";
    let baseDir = "";
    try { baseDir = app.getPath(which); } catch { baseDir = ""; }
    if (!baseDir || !fs.existsSync(baseDir)) {
      actionLog("[create_file] 目标目录不存在", which);
      return { kind: "file", value: "", text: "找不到「" + which + "」这个目录", failed: true };
    }

    // 文件名净化：去掉路径分隔符和 Windows 非法字符
    let name = rawName.replace(/[\\/:*?"<>|]/g, "_").replace(/^\.+/, "").trim();
    if (!name) name = "新建文件.txt";
    if (!/\.[a-z0-9]{1,8}$/i.test(name)) name += ".txt";

    const full = path.join(baseDir, name);

    // 已存在就不覆盖，加序号
    let finalPath = full;
    let n = 1;
    while (fs.existsSync(finalPath) && n < 100) {
      const ext = path.extname(name);
      const stem = path.basename(name, ext);
      finalPath = path.join(baseDir, stem + " (" + n + ")" + ext);
      n++;
    }

    try {
      fs.writeFileSync(finalPath, content, "utf8");
      actionLog("[create_file] 已创建", finalPath, content.length + " 字节");
      return {
        kind: "file", value: finalPath,
        text: "已经在「" + which + "」建好了 " + path.basename(finalPath) + (content ? "（写了 " + content.length + " 个字）" : "（空文件）"),
        filePath: finalPath,
      };
    } catch (e) {
      actionLog("[create_file] 写入失败", String(e && e.message ? e.message : e));
      return { kind: "file", value: full, text: "建文件失败了：" + String(e && e.message ? e.message : e), failed: true };
    }
  }

  if (a === "open_app") {
    const name = String(args.name || "").trim();
    if (!name) return null;
    actionLog("[open_app] 请求", name);

    // ① 已知路径
    const key = name.toLowerCase();
    const candidates = KNOWN_APPS[key] || KNOWN_APPS[name] || [];

    // ② 名字像浏览器 → 直接找浏览器 exe（这条能救「汽水音乐」那种模糊名字）
    if (!candidates.length && /浏览器|browser|chrome|edge|firefox|谷歌/i.test(name)) {
      const b = findBrowserExe();
      if (b) candidates.push(b);
    }

    for (const exe of candidates) {
      try {
        if (!fs.existsSync(exe)) continue;
        const child = spawn(exe, [], { detached: true, stdio: "ignore" });
        child.on("error", () => {});
        child.unref();
        actionLog("[open_app] 已启动", exe);
        return { kind: "app", value: name, text: "已经启动了 " + name, exe };
      } catch (e) {
        actionLog("[open_app] 启动失败", exe, String(e && e.message ? e.message : e));
      }
    }

    // ③ 当成完整路径
    if (/[\\/]/.test(name)) {
      try {
        if (fs.existsSync(name)) {
          const child = spawn(name, [], { detached: true, stdio: "ignore" });
          child.on("error", () => {});
          child.unref();
          return { kind: "app", value: name, text: "已经启动了 " + name };
        }
      } catch {}
    }

    // ④ 自动搜：中文名 → 英文目录名，常见安装位置找一遍
    const found = searchAppExe(name);
    if (found) {
      try {
        const child = spawn(found, [], { detached: true, stdio: "ignore" });
        child.on("error", () => {});
        child.unref();
        actionLog("[open_app] 自动搜到并启动", found);
        return { kind: "app", value: name, text: "已经启动了 " + name, exe: found };
      } catch (e) {
        actionLog("[open_app] 自动搜到但启动失败", String(e && e.message ? e.message : e));
      }
    }

    // ⑤ 最后试 shell.openPath（能打开已注册的 URI 协议和文件关联）
    try {
      const errMsg = await shell.openPath(name);
      if (!errMsg) { actionLog("[open_app] openPath 成功", name); return { kind: "app", value: name, text: "已经打开了 " + name }; }
    } catch {}

    actionLog("[open_app] 全部失败", name);
    return {
      kind: "app", value: name,
      text: "这台机器上找不到「" + name + "」。常见能开的有：Chrome / Edge / Firefox / 记事本 / 计算器 / 画图 / 资源管理器 / 任务管理器",
      failed: true,
    };
  }

  // click 已交给内置 DSH 的 pet_click（走 MCP），这里不再留快速路径
  if (a === "click") return null;

  return null;
}

/**
 * 收尾处理：剥掉 [MEM:...] 标记，把里面的内容存成 facts。
 * 她自己提炼的事实比正则抓准得多 —— 因为她知道自己记住了什么。
 */
function finalizeReply(raw, m) {
  const text = String(raw || "");
  if (!text.includes("[MEM")) return text;

  const { clean, mems } = extractMem(text);
  if (m && mems.length) {
    for (const v of mems) {
      const k = "记忆·" + String(v).replace(/\s+/g, "").slice(0, 16);
      try { m.upsertFact(k, v); } catch {}
    }
    actionLog("[MEM] 提取", mems.length + " 条", JSON.stringify(mems.slice(0, 3)).slice(0, 200));
  }
  return clean || text;
}

/** 后台压摘要，不阻塞回复。消息攒够了一定数量才动手。 */
// 摘要节流：光判「消息数 > 40」等于每条消息都触发一次，
// 实测一轮五任务烧了 5 次摘要（10 次 LLM 调用）。两个闸都要满足才跑。
let lastSummaryAt = 0;
let lastSummaryCount = 0;
const SUMMARY_MIN_GAP_MS = 5 * 60 * 1000;   // 5 分钟内不重复
const SUMMARY_MIN_NEW = 20;                  // 至少攒 20 条新消息

function kickSummaries(s, m) {
  if (!m) return;
  try {
    const n = m.countMessages();
    if (n < 40) return;
    if (Date.now() - lastSummaryAt < SUMMARY_MIN_GAP_MS) return;
    if (n - lastSummaryCount < SUMMARY_MIN_NEW) return;
    lastSummaryAt = Date.now();
    lastSummaryCount = n;
    const ask = (msgs) => askJson(s, msgs, 900);
    actionLog("[memory] 触发摘要", "消息 " + m.countMessages() + " 条");
    summarizeChat(m, { ask, log: (t, d) => actionLog(t, d) })
      .then((r) => actionLog("[memory] 对话摘要结果", JSON.stringify(r)))
      .catch((e) => actionLog("[memory] 对话摘要失败", String((e && e.message) || e).slice(0, 200)));
    summarizeDiary(m, { ask, log: (t, d) => actionLog(t, d) })
      .then((r) => actionLog("[memory] 日记摘要结果", JSON.stringify(r)))
      .catch((e) => actionLog("[memory] 日记摘要失败", String((e && e.message) || e).slice(0, 200)));
  } catch {}
}

function appendChatDiary(userText, replyText, aborted) {
  try {
    const dir = path.join(app.getPath("userData"), "memory");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const key = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0") + "-" + String(now.getDate()).padStart(2, "0");
    const f = path.join(dir, key + ".md");
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");

    let head = "";
    if (!fs.existsSync(f)) {
      head = "# " + key + " · 大肥鱼的记忆\n\n本MD由小虾仁出品\n免费共享任何人皆可转载\n\n" +
        "> 她每次偷偷看一眼屏幕、每次被摸被蹭、每次聊天，都在这里记一笔。\n\n---\n";
    }
    const entry = "\n## " + hh + ":" + mm + ":" + ss + "\n\n" +
      "- **他跟我说**：" + String(userText || "").replace(/\s+/g, " ").slice(0, 200) + "\n" +
      "- **我回**：" + String(replyText || "").replace(/\s+/g, " ").slice(0, 300) + (aborted ? "（被打断）" : "") + "\n";

    fs.appendFileSync(f, head + entry, "utf8");
  } catch { /* 静默 */ }
}
const RECENT_TURNS = 30;              // 上下文窗口：最近 8 轮（16 条）
const HISTORY_LIMIT = 200;           // chat:history 一次最多给多少条
const REGISTERED = { value: false };

const str = (v) => (typeof v === "string" ? v.trim() : "");
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// 从 renderer 传来的东西一律不信：字符串还能是 payload 本身
function normalizeSend(payload) {
  const id = payload && typeof payload === "object" ? String(payload.id || "") : "";
  const raw = typeof payload === "string" ? payload : payload && typeof payload === "object" ? payload.text : "";
  const text = String(raw ?? "").trim();
  const image = payload && typeof payload === "object" && typeof payload.image === "string" ? payload.image.trim() : "";
  const images = payload && typeof payload === "object" && Array.isArray(payload.images)
    ? payload.images.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()).slice(0, 4)
    : [];
  if (!text && !image && !images.length) return { ok: false, id, message: "空消息" };
  if (text.length > 4000) return { ok: false, id, message: "一条最多 4000 字" };
  return { ok: true, id: id || "m" + Date.now().toString(36), text, image, images };
}

function friendly(e) {
  const code = String((e && e.code) || "UNKNOWN");
  const msg = redact(e && e.message ? e.message : String(e));
  if (code === "NO_KEY") return "还没填 API Key：右键打开控制台 → AI设置，把 Key 填进去（只存在本机配置里，不进渲染进程）";
  if (code === "BUSY") return "上一条还在说，等它说完再发";
  if (code === "HTTP_401") return "Key 不对（401）。去设置里核对一下 Key 有没有粘全";
  if (code === "HTTP_402") return "账户余额不够了（402），去 DeepSeek 控制台看一下";
  if (code === "HTTP_429") return "请求太密被限流（429），缓一会儿再发";
  if (code === "HTTP_404") return "接口地址或模型名不对（404）。检查设置里的 baseURL 与 model";
  if (/^HTTP_4/.test(code)) return "请求被拒（" + code.slice(5) + "）：" + msg;
  if (code === "TIMEOUT") return msg || "等太久没响应";
  if (code === "NETWORK") return msg || "网络不通";
  return msg || "不知道哪儿出错了";
}

// ---- 场景聊天：图片消息落盘（重开窗口后还能看到）----
function saveSceneImage(src, extHint) {
  try {
    const dir = path.join(app.getPath("userData"), "chat-scene", "imgs");
    fs.mkdirSync(dir, { recursive: true });
    let buf = null;
    if (Buffer.isBuffer(src)) buf = src;
    else {
      const s = String(src || "");
      const k = s.indexOf(",");
      if (!/^data:/.test(s) || k < 0) return "";
      buf = Buffer.from(s.slice(k + 1), "base64");
    }
    if (!buf || !buf.length) return "";
    let ext = String(extHint || "").replace(/^\./, "");
    if (!ext) { const mt = (/data:image\/([a-z]+)/i.exec(String(src)) || [])[1] || "jpg"; ext = mt === "jpeg" ? "jpg" : mt; }
    const fp = path.join(dir, Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e6).toString(36) + "." + ext);
    fs.writeFileSync(fp, buf);
    return fp;
  } catch (e) { return ""; }
}

export function register(ctx) {
  if (REGISTERED.value) { ctx.log("ai", "已经注册过，跳过"); return; }

  const log = (...a) => ctx.log("ai", ...a);
  let mem = null;        // 懒打开：register() 时 app 还没 ready，getPath("userData") 会指错目录
  let memTried = false;

  const memory = () => {
    if (mem) return mem;
    if (memTried) return null;
    memTried = true;
    if (!app.isReady()) { log("app 还没 ready，这次先不开记忆"); memTried = false; return null; }
    try {
      mem = openMemory(path.join(app.getPath("userData"), DB_FILE), { log });
        try { const pr = mem.pruneFacts ? mem.pruneFacts() : 0; if (pr) log("记忆遗忘：删掉 " + pr + " 条不重要的旧事"); } catch (e) {}
    } catch (e) {
      log("记忆库打开失败（聊天仍可用，只是不落盘）", String(e));
      mem = null;
    }
    return mem;
  };

  // MCP 交给内置 DSH 管（它自己的 profile 里配了 mcp-client-pet），桌宠主进程不再起 MCP 中枢

  // 手写的 config.json（用户可能照文档直接填），只在 cfg 里没有 Key 时才看
  const readKeyFile = () => {
    try {
      const p = path.join(app.getPath("userData"), "config.json");
      if (!fs.existsSync(p)) return "";
      const j = JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "")) || {};
      return str(j.apiKey) || str(j.api_key) || str(j.DEEPSEEK_API_KEY) || str(j.ai && j.ai.apiKey);
    } catch (e) {
      log("读 config.json 失败", String(e));
      return "";
    }
  };

  // 配置视图：每次现读 ctx.getCfg()，设置页改完立刻生效
  const settings = () => {
    const c = ctx.getCfg() || {};
    const ai = c.ai && typeof c.ai === "object" ? c.ai : {};
    let apiKey = str(ai.apiKey) || str(c.apiKey);
    let keySource = apiKey ? (str(ai.apiKey) ? "config.ai" : "config") : "";
    if (!apiKey) { apiKey = readKeyFile(); if (apiKey) keySource = "config.json"; }
    if (!apiKey) { apiKey = str(process.env.DEEPSEEK_API_KEY); if (apiKey) keySource = "env"; }
    return {
      apiKey,
      keySource,
      baseURL: str(ai.baseURL) || DEFAULT_BASE_URL,
      model: str(ai.model) || DEFAULT_MODEL,
      persona: str(ai.persona) || DEFAULT_PERSONA,
      temperature: num(ai.temperature, 0.8),
      maxTokens: num(ai.maxTokens, 600),
    };
  };

  // 给渲染进程看的设置：Key 只用一个布尔表示
  const publicSettings = () => {
    const s = settings();
    const m = memory();
    return {
      hasKey: !!s.apiKey,
      // 0.4.10：DSH 的 key 优先用 cfg.dsh.apiKey；没单独填就自动用聊天那把 cfg.ai.apiKey（只填一个 API Key）
      hasDshKey: !!(s.apiKey || (ctx.getCfg() && ctx.getCfg().dsh && ctx.getCfg().dsh.apiKey)),   // 只填一个 API Key 时也算有
      keySource: s.keySource,
      baseURL: s.baseURL,
      model: s.model,
      persona: s.persona,
      personaIsDefault: s.persona === DEFAULT_PERSONA,
      temperature: s.temperature,
      maxTokens: s.maxTokens,
      thinking: "disabled",
      emotionTags: EMOTION_TAGS,
      memory: m ? { ...m.stats(), file: DB_FILE } : null,
      defaultModel: DEFAULT_MODEL,
      defaultBaseURL: DEFAULT_BASE_URL,
    };
  };

  const writeSettings = (patch) => {
    const p = patch && typeof patch === "object" ? patch : {};
    const c = ctx.getCfg() || {};
    if (!c.ai || typeof c.ai !== "object") c.ai = {};
    const ai = c.ai;

    // ---- 内置 DSH 的 API Key（和聊天用的 ai.apiKey 分开存）----
    // 为什么要分开：聊天走桌宠自己的 LLM 调用，Agent 走 spawn 起来的 DSH 进程，
    // 两者可以是不同的 key（比如聊天用小模型、Agent 用大模型）。
    if (!c.dsh || typeof c.dsh !== "object") c.dsh = {};
    if (p.clearDshKey === true) { delete c.dsh.apiKey; }
    if (typeof p.dshApiKey === "string") {
      const dk = p.dshApiKey.trim();
      if (dk) c.dsh.apiKey = dk; else delete c.dsh.apiKey;
    }

    if (p.clearKey === true) delete ai.apiKey;
    if (typeof p.apiKey === "string") {
      const k = p.apiKey.trim();
      if (k) ai.apiKey = k; else delete ai.apiKey;   // 传空串 = 清掉
    }
    if (typeof p.baseURL === "string") {
      const b = p.baseURL.trim().replace(/\/+$/, "");
      if (b) ai.baseURL = b; else delete ai.baseURL;
    }
    if (typeof p.model === "string") {
      const mo = p.model.trim();
      if (mo) ai.model = mo; else delete ai.model;
    }
    if (typeof p.persona === "string") {
      const pe = p.persona.trim();
      if (pe && pe !== DEFAULT_PERSONA) ai.persona = pe; else delete ai.persona;  // 留空/与默认一致 = 用默认人设
    }
    if (Number.isFinite(Number(p.temperature))) ai.temperature = clamp(Number(p.temperature), 0, 2);
    if (Number.isFinite(Number(p.maxTokens))) ai.maxTokens = Math.round(clamp(Number(p.maxTokens), 32, 4096));

    ctx.saveCfg();
    try { ctx.flushCfg && ctx.flushCfg(); } catch (e) {}   // 立刻落盘：别等 120ms 防抖（保存完马上退出/重启也不丢）
    log("设置已写入", JSON.stringify({ ...ai, apiKey: ai.apiKey ? "<已设置 " + String(ai.apiKey).length + " 字符>" : undefined }));
    return publicSettings();
  };

  // LLM 的关键日志（流结束、finish_reason、onDelta 抛错）也写进 action.log，
  // 否则「回复只出了几十个字」这种问题只能靠猜。
  const llmLog = (...a) => {
    log(...a);
    const s = a.join(" ");
    if (/\[llm\]/.test(s)) actionLog(...a);
  };
  const llm = createLlm({ getConfig: settings, log: llmLog });

  // 把事件只发给发起请求的那个 webContents；页面已经没了就安静丢掉
  const sender = (evt) => {
    const wc = evt && evt.sender;
    return wc && !wc.isDestroyed() ? wc : null;
  };

  const searchLinks = new Set();
  ipcMain.handle("chat:source", async (_evt, url) => {
    if (!searchLinks.has(url)) return false;
    try { await shell.openExternal(url); return true; } catch { return false; }
  });
  let chatBusyNow = false;
  let activeChat = null;
  const stopWords = /^(停|别做了|不用了|够了|停下|取消|stop|算了)[。!！?？\s]*$/i;
  let asideActive = false;
  function stageAside(start) {
    if (!start && !asideActive) return;
    asideActive = start;
    try {
      const wc = ctx.getWin?.()?.webContents;
      if (wc && !wc.isDestroyed()) void wc.executeJavaScript("(" + playAside.toString() + ")(" + start + ")").catch(() => {});
    } catch {}
  }
  function abortChat() {
    stageAside(false);
    if (!activeChat) return llm.abort();
    activeChat.abort();
    llm.abort();
    return true;
  }
  const endChat = () => { chatBusyNow = false; try { ctx.setActivity("chat", false); ctx.applyFps("chat:end"); } catch (e) {} };

  async function runChat(evt, { id, text: _text, image, images }) {
    let text = _text || "";
    stageAside(false);
    let aside = false;
    const userRawText = text;   // 用户原话
    let imageMarker = "";       // 用户发的图：存到 chat-scene\imgs 后，在历史里挂 [IMG:路径]
    const send = (channel, data) => {
      const wc = sender(evt);
      if (wc) wc.send(channel, data);
      if (channel === "chat:done") { try { ctx.moodBump && ctx.moodBump("chat"); } catch (e) {} }
    };
    // 聊天互斥：DSH 路径不经过 llm.busy，所以自己占位（否则两条消息同时跑 / 抢同一个 DSH 会话）
    if (chatBusyNow && stopWords.test(text.trim())) {
      abortChat();
      send("chat:done", { id, aborted: true, text: "" });
      return;
    }
    if (chatBusyNow) { send("chat:error", { id, code: "BUSY", message: "上一条还在回，等它说完～" }); return; }
    chatBusyNow = true;
    const controller = activeChat = new AbortController();
    const ensureActive = () => {
      if (controller.signal.aborted) throw Object.assign(Error("已取消"), { code: "ABORTED" });
    };
    try {

    const intent = !image && !images?.length && searchIntent(text, id.startsWith("pp-"));
    if (intent) {
      send("chat:progress", {id, phase:"search", text:intent.image ? "正在找图片…" : "正在搜索网页…"});
      const result = await searchChat(intent, controller.signal);
      ensureActive();
      for (const x of result.sources || []) {
        searchLinks.add(x.url);
        if (searchLinks.size > 100) searchLinks.delete(searchLinks.values().next().value);
      }
      try {
        const db = memory();
        if (db) {
          db.appendMessage("user", userRawText);
          const fp = result.images?.[0] && saveSceneImage(result.images[0].dataUrl, "jpg");
          db.appendMessage("assistant", result.text + (fp ? "\n[IMG:" + fp + "]" : ""));
        }
      } catch { log("检索结果保存失败"); }
      send("chat:done", {id, ...result, model:"bing"});
      return;
    }

    // 看图：用户发了图 → 云端视觉先看一眼，把描述拼进 text（场景窗=私聊，发来就看）
    const picList = [];
    if (image) picList.push(image);
    for (const p of (images || [])) if (p && !picList.includes(p)) picList.push(p);
    if (picList.length) {
      const parts = [];
      for (let i = 0; i < picList.length; i++) {
        let desc = "";
        try { desc = await describeImage(fs.readFileSync(picList[i])); log("看图完成", String(desc).slice(0, 60)); }
        catch (e) { log("看图失败", String(e && e.message || e)); }
        const tag = picList.length === 1 ? "用户发了一张图" : ("用户发的第 " + (i + 1) + " 张图");
        parts.push(desc ? ("[" + tag + "，图里：" + desc + "]") : ("[" + tag + "，但你现在看不清图里的内容]"));
        try { const sp = saveSceneImage(fs.readFileSync(picList[i]), path.extname(picList[i]).slice(1)); if (sp) imageMarker += "\n[IMG:" + sp + "]"; } catch (e) {}
      }
      text = (text ? text + "\n" : "") + parts.join("\n");
    }
    if (!text) text = "（发了一张图）";

    ensureActive();
    const s = settings();
    if (!s.apiKey && !String(ctx.getCfg()?.dsh?.apiKey || "").trim()) {
      send("chat:error", { id, code: "NO_KEY", message: friendly({ code: "NO_KEY" }) });
      log("没有 API Key，跳过请求", id);
      return;
    }
    // 上一条还在跑就别让这条进记忆：否则历史里会堆一串没人回的用户消息
    if (llm.isBusy()) {
      send("chat:error", { id, code: "BUSY", message: friendly({ code: "BUSY" }) });
      log("上一条还在跑，拒掉这条", id);
      return;
    }

    const m = memory();
    const recentDialogue = m?.recentMessages?.(9) || [];
    if (m) m.appendMessage("user", text + imageMarker);

    // 上下文：人设 + facts + 最近 N 轮（这一条 user 刚落库，天然在末尾）
    const messages = m
      ? m.buildContext({ system: s.persona, turns: RECENT_TURNS })
      : [{ role: "system", content: s.persona }, { role: "user", content: text }];

    // 记忆自提炼的语法说明。必须挂在 system 上 —— 放在 INTENT_RULES 里她看不见，
    // 因为纯聊天走的是 llm.chat，用的就是这一份 system。
    if (messages[0] && messages[0].role === "system") {
      messages[0].content +=
        "\n\n# 记事情\n" +
        "遇到值得长期记住的事（他的处境、他答应过的事、他对你做过的事、他说过的狠话、他自己说的重要信息），" +
        "在回复最后单独写一行：\n" +
        "[MEM:他明天要考试]\n" +
        "只记事实不记原话；闲聊、重复的、别人的事不用记；一天三五条就够。" +
        "这一行会被系统摘掉，不会显示给他，也不会念出来。";
    }

    // 情绪值（0~100）：把当前状态注入 system，让语气跟着变（只是参考，不念数字）
    try {
      const mm = ctx.getMood ? ctx.getMood() : null;
      if (mm && messages[0] && messages[0].role === "system") {
        messages[0].content +=
          "\n\n# 你现在的状态（0~100，只影响你说话的语气，不要念出数字）\n" +
          "心情 " + Math.round(mm.mood) + " · 精力 " + Math.round(mm.energy) + " · 亲密度 " + Math.round(mm.intimacy) + " · 专注 " + Math.round(mm.focus) + " · 信任 " + Math.round(mm.trust) + "\n" +
          "心情高=活泼爱聊，心情低=没精神话少；精力低=懒懒的想睡；亲密度/信任高=更亲近、撒娇、放得开，低=客气拘谨一点；专注高=认真听他讲，低=走神敷衍。";
      }
    } catch (e) {}

    // ---- 他现在的屏幕（前台窗口）----
    try {
      const fgi = ctx.getForeground ? ctx.getForeground() : null;
      if (fgi && fgi.title && messages[0] && messages[0].role === "system") {
        messages[0].content += "\n\n# 他现在的屏幕\n前台窗口：" + fgi.name + " · 「" + fgi.title + "」" + (fgi.switches10m >= 8 ? "（10 分钟切了 " + fgi.switches10m + " 次窗口）" : "");
      }
    } catch (e) {}

    let pft = "";
    try { pft = fs.readFileSync(path.join(app.getPath("userData"), "chat-persona.txt"), "utf8").trim(); } catch {}
    // ---- 弗洛伊德三结构：放 system 最前面（人格卡之前才是滤镜；放后面等于没装）----
    try {
      const mmf = ctx.getMood ? ctx.getMood() : null;
      const fl = dialogueMood(mmf, pft, userRawText, recentDialogue);
      aside = fl?.startsWith("【笑容失拍】");
      if (fl && messages[0] && messages[0].role === "system") {
        messages[0].content = "【心里】\n" + fl + "\n\n" + messages[0].content;
      }
    } catch (e) {}

    // ---- 他的档案（user-profile.md）+ 用户自定义人设（chat-persona.txt）----
    try {
      const upf = path.join(app.getPath("userData"), "user-profile.md");
      const upt = fs.existsSync(upf) ? fs.readFileSync(upf, "utf8").trim() : "";
      if (upt && upt.indexOf("（她叫我什么）") < 0 && messages[0] && messages[0].role === "system") messages[0].content += "\n\n# 他的档案（长期）\n" + upt;
      if (pft && pft !== s.persona && messages[0] && messages[0].role === "system") messages[0].content = "# 额外设定（优先级最高）\n" + pft + "\n\n" + messages[0].content;
    } catch (e) {}

    let ragBlock = "";
    // ---- RAG 记忆检索：按他这句话去知识库（记忆文件夹/日记/档案/人设/facts）里捞相关片段 ----
    try {
      if (messages[0] && messages[0].role === "system") {
        const rq = String((typeof userRawText !== "undefined" && userRawText) || text || "").trim();
        if (rq) {
          const rr = ragSearch({ userData: app.getPath("userData"), query: rq, facts: m ? m.getFacts() : [], topK: 5 });
          const rl = ragLine(rr.hits || []);
          ragBlock = rl;
          try { fs.appendFileSync(path.join(app.getPath("userData"), "rag.log"), new Date().toISOString() + " [chat] q=" + rq.slice(0, 50) + " hits=" + (rr.hits || []).length + " corpus=" + rr.corpus + " ms=" + rr.ms + "\n"); } catch (e0) {}
          if (rl) { messages[0].content += rl; log("[rag] 命中 " + (rr.hits || []).length + " 条 / " + rr.corpus + " 块 · " + rr.ms + "ms"); }
        }
      }
    } catch (e) { try { log("[rag] 失败 " + String((e && e.message) || e)); } catch (x) {} }

    // ---- 表情包：清单 + 本轮掷骰子（45% 必须带 / 55% 不许带）----
    let wantSticker = false;
    let stickerBlock = "";
    let STICKER_DIR = "";
    try {
      STICKER_DIR = path.join(app.getPath("userData"), "stickers");
      const sl = listStickers(STICKER_DIR);
      if (sl.length && messages[0] && messages[0].role === "system") {
        wantSticker = Math.random() < 0.45;
        stickerBlock = "\n\n# 表情包\n可用表情包（文件名就是意思）：" + sl.map((f) => String(f).replace(/\.[^.]+$/, "")).join("、") +
          "\n想发的时候：话说完，最后单独一行写 [STICKER:名字]（只写一个，从上面清单里挑最贴这句话的）。" +
          (wantSticker ? "\n【这次带个表情包】" : "\n【这次不发图】只写文字，不要写 [STICKER:]。");
        messages[0].content += stickerBlock;
      }
    } catch (e) {}

    let acc = "";
    const t0 = Date.now();
    ctx.setActivity("chat", true);
    ctx.applyFps("chat:start");
    log("请求开始", id, "·", text.length, "字 · 上下文", messages.length, "条 ·", s.model, "· 记忆", m ? "开" : "关");

    // ---- 意图识别：这句话是不是要让桌宠动手 ----
    // 前置做，因为一旦要动手，回复就不该是普通闲聊。
    let actionNote = "";
    // ==========================================================================
    // 全程 DSH（2026-12-13 晚）：砍掉意图识别 + 普通聊天
    //
    // 以前：先 onceJson(s, INTENT_RULES(), text) 判意图 ——
    //   · "agent"     → runViaDsh（16 个 pet_* 工具，有 pet_look）
    //   · "none"      → llm.chat（普通聊天，**一条工具都没有**）
    //   · open_url / open_app / click / create_file → runAction
    // 结果：「你猜一猜我在干什么」被判成 none，走普通聊天，没有 pet_look 可调，
    //       她只能拿记忆编 —— 说「手机竖着举，在刷抖音」，实际人家在喝水。
    //
    // 现在：不判意图了，除了「停」以外一律走 agent（内置 DSH）。
    //       每条消息都有完整的 16 个 pet_* 工具，看得见屏幕和摄像头。
    //       代价：每条消息都 spawn 一次 DSH（3~10 秒），比普通聊天慢一点。
    // ==========================================================================
    try {
      let intent;
      if (stopWords.test(String(text || "").trim())) {
        intent = { action: "stop", args: {} };
        log("[intent] 全程 DSH · 但这是「停」→ stop");
      } else {
        intent = { action: "agent", args: {} };
        log("[intent] 全程 DSH，跳过意图识别 → agent");
      }

      if (intent && intent.action && intent.action !== "none") {
        log("识别到动作", intent.action, JSON.stringify(intent.args || {}).slice(0, 100));

        // ---- 用户喊停 ----
        if (intent.action === "stop") {
          stopFlag = true;
          const reply = "行，停了。要做的时候再喊我。";
          if (m && reply) m.appendMessage("assistant", reply);
          appendChatDiary(text, reply, false);
          send("chat:done", { id, text: reply, emotion: null, usage: null, model: s.model, attempts: 1, ms: Date.now() - t0 });
          log("用户喊停");
          return;
        }

        // ---- 复杂任务：交给内置的 DSH ----
        // 为什么不再自己写循环：手搓那套（60 步 × 20 轮 + 守卫）在实测里
        // 遇到长任务会走丢上下文、失败不换方法、还会编数字。DSH 有子代理、
        // skill、上下文压缩和自己的守卫，这套东西不值得再维护一遍。
        if (intent.action === "agent") {
          log("交给内置 DSH");
          const dshHome = path.join(app.getPath("userData"), "dsh-home");
          const dshCfg = (ctx.getCfg() && ctx.getCfg().dsh) || {};
          // 复用本轮共享记忆，避免再次扫描同一批文件。
          // 内容审查是概率性的，重试最多 2 次（共 3 次机会）
          let dr;
          let lastDeltaSent = false;
          for (let attempt = 1; attempt <= 3; attempt++) {
            ensureActive();
            dr = await runViaDsh(text, {
              recentDialogue,
              signal: controller.signal,
              stickerBlock,
              ragBlock,
              fg: ctx.getForeground ? ctx.getForeground() : null,
              mood: ctx.getMood ? ctx.getMood() : null,
              apiKey: String(dshCfg.apiKey || s.apiKey || ""),   // 只填一个 API Key：DSH 没单独填就用聊天那把
              home: dshHome,
              // 只把 DSH 的关键行（完成/失败/会话）同时写进 action.log，
              // 其余照旧走 log（stdout）。全量塞进 action.log 会把它刷爆。
              log: (...a) => {
                log(...a);
                const s = a.join(" ");
                if (/\[dsh\] (完成|失败|会话|预热)/.test(s)) actionLog(...a);
              },
              // 真实进度：DSH 的 --json 会报 turn_start / step_start / step_end，
              // 转发给界面显示「第 N 步」，比三个跳动的点有用得多。
              onStatus: (st) => {
                try { send("chat:progress", { id, ...st }); } catch {}
              },
              // 流式：DSH 的 text 事件直接转成 chat:chunk，界面上就是打字机
              // 重试时不再流式，避免界面上出现重复的半截文字
              onDelta: attempt === 1
                ? (d) => { lastDeltaSent = true; send("chat:chunk", { id, delta: d }); }
                : undefined,
            });
            ensureActive();
            if (dr.ok || !dr.retryable) break;

            if (dr.pathMismatch) {
              // 旧会话记在别的目录下，删掉记录开新的（下次调用就不带 --session-id 了）
              try {
                const sf = path.join(dshHome, "session.txt");
                if (fs.existsSync(sf)) { fs.unlinkSync(sf); log("[dsh] 删掉不匹配的 session.txt"); }
              } catch {}
              log("[dsh] 会话路径不匹配，重开");
            } else {
              log("[dsh] 第 " + attempt + " 次被内容审查拦，重试");
            }
            if (attempt < 3) await new Promise((r) => setTimeout(r, 1200));
          }

          let reply = dr.ok
            ? finalizeReply(dr.reply, m)
            : ("我干不了这个 —— " + String(dr.error || "不知道哪儿出错了"));
          // 表情包（DSH 路径）：解析 [STICKER:名字]；掷中了没发就补一张
          const sceneImages2 = [];
          try {
            const ps = parseSticker(reply, STICKER_DIR);
            reply = ps.text;
            let sp = ps.stickerPath;
            if (!sp && wantSticker && reply.trim()) sp = randomSticker(STICKER_DIR);
            if (sp) { const sb = fs.readFileSync(sp); sceneImages2.push({ dataUrl: "data:" + guessMime(sb) + ";base64," + sb.toString("base64"), name: path.basename(sp) }); log("表情包", path.basename(sp)); }
          } catch (e) {}

          if (m) {
            try { for (const im of sceneImages2) if (!im.path && im.dataUrl) im.path = saveSceneImage(im.dataUrl); } catch (e) {}
            if (reply) m.appendMessage("assistant", reply + sceneImages2.map(function (im) { return im.path ? "\n[IMG:" + im.path + "]" : ""; }).join(""));
            const hhmm = new Date().toTimeString().slice(0, 5);
            // 用 assistant 角色（buildContext 只读 user/assistant，用 system 的话
            // LLM 就看不到自己上回干了什么），靠 `__pet_internal__` 标记让 chat:history 滤掉。
            // 实测踩过：先用 system 角色，结果执行记录写进去了但 LLM 完全读不到。
            m.appendMessage("assistant",
              "__pet_internal__[执行记录 " + hhmm + "] 用户让我「" + String(text).slice(0, 60) + "」，" +
              (dr.ok
                ? "内置 Agent 花了 " + Math.round(dr.ms / 1000) + " 秒做完。"
                : "失败了：" + String(dr.error || "").slice(0, 120)));
          }

          appendChatDiary(text, reply, false);
          kickSummaries(s, m);
          if (aside && dr.ok && reply && !controller.signal.aborted) stageAside(true);
          send("chat:done", { id, text: reply, emotion: null, usage: null, model: s.model, attempts: 1, ms: Date.now() - t0, images: sceneImages2.length ? sceneImages2 : undefined });
          log("DSH 完成", dr.ok ? "ok" : "失败", Math.round(dr.ms) + "ms");
          return;
        }

        // ---- 简单动作：直接执行 ----
        const r = await runAction(intent, s, log, String((ctx.getCfg() && ctx.getCfg().ai && ctx.getCfg().ai.openUrlMode) || "human"));
        if (r) {
          actionNote = r.text;
          log("动作结果", actionNote);
          // 打开网址/程序/建文件这类：动作本身就是答案，不用再问模型一遍
          if ((intent.action === "open_url" || intent.action === "open_app" || intent.action === "create_file") && !r.failed) {
            const reply = String(r.text || "");
            if (m && reply) m.appendMessage("assistant", reply);
            appendChatDiary(text, reply, false);
            send("chat:done", { id, text: reply, emotion: null, usage: null, model: s.model, attempts: 1, ms: Date.now() - t0 });
            log("动作完成，直接回话", reply.slice(0, 40));
            return;
          }
        }
      }
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      ensureActive();
      actionLog("[intent] 失败", msg);
      log("意图识别失败（跳过，按普通聊天处理）", msg);
    }

    // 动作有结果（尤其是失败/点击这类）就告诉模型，让她的话里带上
    if (actionNote) {
      messages.push({ role: "system", content: "[系统] 你刚才尝试的动作结果：" + actionNote + "。回复里自然提到这件事，一句话说清，不要再重复动作。" });
    }

    const sceneImages = [];

    try {
      const out = await llm.chat({
        id,
        messages,
        onDelta: (d) => { acc += d; send("chat:chunk", { id, delta: d }); },
        onEmotion: (emo) => { send("pet:emotion", emo); log("情绪", emo.tag, emo.intensity); },
      });

      let cleanOut = finalizeReply(out.text, m);
      // 表情包：解析 [STICKER:名字] → 图；掷中了但没发 → 补一张
      try {
        const ps = parseSticker(cleanOut, STICKER_DIR);
        cleanOut = ps.text;
        let sp = ps.stickerPath;
        if (!sp && wantSticker && cleanOut.trim() && !sceneImages.length) sp = randomSticker(STICKER_DIR);
        if (sp) {
          const sb = fs.readFileSync(sp);
          sceneImages.push({ dataUrl: "data:" + guessMime(sb) + ";base64," + sb.toString("base64"), name: path.basename(sp) });
          log("表情包", path.basename(sp));
        }
      } catch (e) {}
      try { for (const im of sceneImages) if (!im.path && im.dataUrl) im.path = saveSceneImage(im.dataUrl); } catch (e) {}
      if (m && cleanOut) m.appendMessage("assistant", cleanOut + sceneImages.map(function (im) { return im.path ? "\n[IMG:" + im.path + "]" : ""; }).join(""));
      appendChatDiary(text, cleanOut, false);
      kickSummaries(s, m);
      send("chat:done", {
        id,
        text: cleanOut,
        emotion: out.emotion,
        usage: out.usage || null,
        model: s.model,
        attempts: out.attempts,
        ms: Date.now() - t0,
        images: sceneImages.length ? sceneImages : undefined,
      });
      log("请求完成", id, "·", out.text.length, "字 ·", Date.now() - t0, "ms");
    } catch (e) {
      const code = String((e && e.code) || "UNKNOWN");
      if (code === "ABORTED") {
        // 用户主动停：已经上屏的半截也要留在历史里，不然下次接不上
        if (m && acc) m.appendMessage("assistant", acc);
        appendChatDiary(text, acc, true);
        send("chat:done", { id, text: acc, aborted: true, ms: Date.now() - t0 });
        log("请求被用户中止", id, "· 已收", acc.length, "字");
      } else {
        const message = friendly(e);
        send("chat:error", { id, code, message, partial: acc || "" });
        log("请求失败", id, "·", code, "·", message);
      }
    }
    } catch (error) {
      if (controller.signal.aborted) {
        send("chat:done", {id, text:"", aborted:true});
      } else {
        log("聊天未完成", error?.code || "CHAT_FAILED");
        send("chat:error", {id, code:error?.code || "CHAT_FAILED", message:"本次对话未完成，请检查存储和服务状态后重试。"});
      }
    } finally {
      activeChat = null;
      endChat();
    }
  }

  ipcMain.on("chat:send", (evt, payload) => {
    const p = normalizeSend(payload);
    if (!p.ok) {
      const wc = sender(evt);
      if (wc) wc.send("chat:error", { id: p.id, code: "BAD_REQUEST", message: p.message });
      return;
    }
    void runChat(evt, p);   // 不 await：IPC 的 on 不需要等，结果全走 chat:chunk / chat:done / chat:error
  });

  ipcMain.on("chat:abort", () => {
    const ok = abortChat();
    log("chat:abort", ok ? "已下发中止" : "当前没有在跑的请求");
  });

  // 多端聊天（webchat.mjs 的网页聊天）也走这个
  const chatHistory = (n) => {
    const m = memory();
    if (!m) return { messages: [], facts: [], memory: null };
    const lim = Math.max(1, Math.min(HISTORY_LIMIT, Math.floor(Number(n)) || 60));
    // __pet_internal__ 开头的消息是「执行记录」这类内部上下文：
    // 只喂给 LLM（buildContext 照常读到），不在聊天界面显示。
    // 多要一些再从里面滤，保证过滤后条数够。
    const raw = m.recentMessages(lim + 40)
      .filter((x) => x && !String(x.content || "").startsWith("__pet_internal__"));
    return { messages: raw.slice(-lim), facts: m.getFacts(), memory: m.stats() };
  };
  ipcMain.handle("chat:history", (_e, n) => chatHistory(n));

  // ---- 场景聊天特化：主动开口（解锁 / 看屏幕 / 心情好）----
  let lastProactiveAt = 0;
  async function proactiveSay(kind) {
    try {
      const c = ctx.getCfg ? ctx.getCfg() : {};
      const pc = Object.assign({ on: true, cooldownMin: 90 }, c.proactive || {});
      if (!pc.on) return { ok: false, skip: "off" };
      const now = Date.now();
      if (now - lastProactiveAt < pc.cooldownMin * 60000) return { ok: false, skip: "cooldown" };
      if (chatBusyNow || llm.isBusy()) return { ok: false, skip: "busy" };
      const s = settings();
      if (!s.apiKey) return { ok: false, skip: "nokey" };
      const mm = ctx.getMood ? ctx.getMood() : null;
      const fg = ctx.getForeground ? ctx.getForeground() : null;
      let why = "";
      if (kind === "unlock" || kind === "resume") why = "他刚回到电脑前（解锁 / 唤醒了电脑）。";
      else if (kind === "screen") {
        if (!fg || !fg.title) return { ok: false, skip: "no-fg" };
        why = "你刚才瞟了一眼他的屏幕：前台窗口是 " + fg.name + " · 「" + fg.title + "」" + (fg.switches10m >= 8 ? "（10 分钟里切了 " + fg.switches10m + " 次窗口）" : "") + "。";
      } else if (kind === "mood") why = "你现在心情不错，想主动跟他搭句话。";
      let card = "";
      try { card = fs.readFileSync(path.join(app.getPath("userData"), "chat-persona.txt"), "utf8").trim(); } catch {}
      const sys = (hasSweetJealousy(card) ? card : s.persona || "") +
        (mm ? "\n\n你现在的状态：心情 " + Math.round(mm.mood) + " · 精力 " + Math.round(mm.energy) + " · 亲密度 " + Math.round(mm.intimacy) + " · 专注 " + Math.round(mm.focus) + " · 信任 " + Math.round(mm.trust) : "") +
        "\n\n# 现在没有用户消息\n" + why + "\n如果你想主动跟他说一句，就只输出那句话（1~2 句，口语，别解释你在干什么，别用工具，别喊他）。不想说就只输出 SKIP。";
      const out = await llm.chat({ id: "proactive-" + now, messages: [{ role: "system", content: sys }] });
      const mem = memory();
      let text = String(finalizeReply(out.text || "", mem) || "").trim();
      if (!text || /^SKIP$/i.test(text) || text.length < 2) return { ok: false, skip: "ai-skip" };
      lastProactiveAt = now;
      try { if (mem) mem.appendMessage("assistant", text); } catch (e) {}
      try { const cw = ctx.getChatWin && ctx.getChatWin(); if (cw && !cw.isDestroyed()) cw.webContents.send("chat:proactive", { text: text, ts: now, kind: kind }); } catch (e) {}
      try { const w = ctx.getWin ? ctx.getWin() : null; if (w && !w.isDestroyed()) w.webContents.send("pet:command", { kind: "say", text: text, ms: 20000 }); } catch (e) {}
      log("主动开口", kind, text.slice(0, 40));
      return { ok: true, text: text };
    } catch (e) { log("主动开口失败", String(e && e.message || e)); return { ok: false, error: String(e && e.message || e) }; }
  }
  try { ctx.proactiveSay = proactiveSay; } catch (e) {}
  try { setInterval(function () { try { const mm = ctx.getMood ? ctx.getMood() : null; if (mm && mm.mood >= 70 && Math.random() < 0.35) proactiveSay("mood"); } catch (e) {} }, 5 * 60000); } catch (e) {}

  // ---- 0.5.1 多端聊天：把同一条 runChat 管线暴露给网页聊天（electron/webchat.mjs） ----
  // sink(channel, data) 会收到 chat:progress / chat:chunk / chat:done / chat:error
  // 用假的 sender 顶替 webContents —— runChat 里 send(channel, data) 就落到 sink 上
  ctx.aiChat = {
    history: chatHistory,
    send(payload, sink) {
      const p = normalizeSend(payload);
      if (!p.ok) { try { sink("chat:error", { id: p.id, code: "BAD_REQUEST", message: p.message }); } catch (e) {} return; }
      const fakeEvt = { sender: { isDestroyed: () => false, send: (ch, data) => { try { sink(ch, data); } catch (e) {} } } };
      void runChat(fakeEvt, p);
    },
    abort: abortChat,
  };

  // ---- 自测入口：PET_SELFTEST_CHAT=<文本> 启动后自动灌一条消息，走完整 runChat 链路 ----
  // 只在设了环境变量时生效，正常使用完全不影响。留着是为了没人操作鼠标时也能回归测试。
  // PET_SELFTEST_CHAT 支持多条：用 | 分隔，每条之间隔 8 秒（测多轮记忆用）
  const SELFTEST = String(process.env.PET_SELFTEST_CHAT || "").trim();
  if (SELFTEST) {
    const list = SELFTEST.split("|").map((x) => x.trim()).filter(Boolean);
    const delay = Math.max(3000, Math.min(60000, Number(process.env.PET_SELFTEST_DELAY) || 10000));
    log("自测已排队：" + list.length + " 条，", delay + "ms 后开始，间隔 8 秒");
    list.forEach((txt, i) => {
      setTimeout(() => {
        try {
          const p = normalizeSend({ id: "selftest-" + i + "-" + Date.now(), text: txt });
          if (!p.ok) { log("自测失败：", p.message); return; }
          log("自测注入 #" + (i + 1), JSON.stringify(p.text.slice(0, 40)));
          void runChat({ sender: null }, p);
        } catch (e) {
          log("自测异常", String(e && e.message ? e.message : e));
        }
      }, delay + i * 8000);
    });
  }

  // 【排查中】自主循环暂时关掉，先确认主进程能不能起来
  // const bootAutonomy = () => {
  //   try { startAutonomy(ctx, log); }
  //   catch (e) { actionLog("[auto] 启动异常", String(e && e.message ? e.message : e)); }
  // };
  // if (app.isReady()) bootAutonomy();
  // else app.whenReady().then(bootAutonomy).catch(() => setTimeout(bootAutonomy, 2000));

  ipcMain.handle("settings:get", () => publicSettings());
  ipcMain.handle("settings:set", (_e, patch) => writeSettings(patch));

  REGISTERED.value = true;
  log("IPC 就绪", "chat:send/chat:abort/chat:history/settings:get/settings:set", "· 事件 chat:chunk/chat:done/chat:error/pet:emotion");

  // ---- 冷启动预热 ----
  // DSH 第一次在一个全新的 DSH_HOME 里跑要 20~40 秒（建索引、建会话），
  // 之后稳定在 5~7 秒。用户在第一次说话时等 40 秒会觉得「这软件卡死了」。
  //
  // 做法：启动 8 秒后（界面已经画出来了），后台静默跑一次最轻的任务。
  // 这次跑完 session.txt 就写好了，dsh-home 的索引也建好了，
  // 用户真正开口时直接走热路径。
  //
  // 注意：
  //   · 只在填了 DSH key 时才预热，没填就不浪费一次启动
  //   · 失败完全静默 —— 预热失败不该打扰用户，真正要用时会再报
  //   · 只用一句「你好」，输出丢掉，目的是把进程和磁盘缓存热起来
  let dshWarmed = false;
  const warmUpDsh = () => {
    if (dshWarmed) return;
    dshWarmed = true;
    try {
      const rt = checkDshRuntime();
      if (!rt.ok) { log("[dsh] 预热跳过：运行时不全", rt.missing.join("、")); return; }
      const cfg = ctx.getCfg() || {};
      const key = String((cfg.dsh && cfg.dsh.apiKey) || settings().apiKey || "");   // 只填一个 API Key：fallback 到聊天那把
      if (!key) { log("[dsh] 预热跳过：还没填 DSH API Key"); return; }

      const home = path.join(app.getPath("userData"), "dsh-home");
      log("[dsh] 开始预热");
      const warmLog = (...a) => {
        log(...a);
        const s = a.join(" ");
        if (/\[dsh\] (完成|失败|会话|预热)/.test(s)) actionLog(...a);
      };

      // 预热用**独立的 session id**，不占用户的 pet-main。
      // 实测踩过：预热还在跑时用户开口，两个进程同时写同一个 session，
      // 后到的报 "already owned by an active write handle"，白等一轮重试。
      //
      // 但 --session-id 只能指向已存在的会话，第一次用 pet-warmup 必然报
      // "does not exist"。所以失败后立刻**不带 session-id 重试一次**，
      // 让 DSH 自己新建（新 id 会写进 session.txt，之后自然复用）。
      const warmOnce = (sid, fresh = false) => runViaDsh("你好", {
        apiKey: key,
        home,
        sessionId: sid,
        persistSession: false,
        freshSession: fresh,
        log: warmLog,
        timeoutMs: 180000,
      });

      warmOnce("pet-warmup")
        .then((r) => {
          if (r.ok) { log("[dsh] 预热完成", r.ms + "ms"); return; }
          // 预热只暖进程：会话不存在 / 不可用就不重试 —— 绝不 freshSession 新建会话覆盖用户的 session.txt
          log("[dsh] 预热没成功（不影响使用）", String(r.error || "").slice(0, 100));
        })
        .catch((e) => {
          log("[dsh] 预热异常（不影响使用）", String((e && e.message) || e).slice(0, 100));
        });
    } catch (e) {
      log("[dsh] 预热异常", String((e && e.message) || e).slice(0, 120));
    }
  };

  // 8 秒：够界面画完、够 app ready，又不会和启动动画抢 CPU
  setTimeout(warmUpDsh, 8000);
}
