"use strict";
// Project Fatfish · 看屏幕吐槽
//
// 流程：定时截屏 -> 交给视觉模型（OpenAI 兼容 /chat/completions）-> 用她自己的语气说出来
//
// 配置（plugin-config.json 里的 screen-comment 段）：
//   apiKey   API Key（必填，明文存在 plugin-config.json，注意别外传这个文件）
//   baseURL  OpenAI 兼容端点，例：
//              https://dashscope.aliyuncs.com/compatible-mode/v1     （通义千问 VL）
//              https://open.bigmodel.cn/api/paas/v4                 （智谱 GLM-4V）
//              https://api.openai.com/v1                            （GPT-4o）
//   model    视觉模型名，例：qwen-vl-max / glm-4v-flash / gpt-4o-mini
//   intervalMs  截屏间隔（默认 120000 = 2 分钟，最小 30000）
//   maxWidth    送模型的图宽（默认 960，越大越贵越准）
//   persona     让她用什么语气评论（留空用默认）

let api = null;
let timer = null;
let running = false;

// ---- 记忆：把最近几次「看到了什么 + 说了什么」存下来，下次拼进 prompt ----
// 存成纯文本，不存图（图太大）。粒度：最多 8 条，超过 6 小时的不算。
const HISTORY_MAX = 8;
const HISTORY_TTL_MS = 6 * 60 * 60 * 1000;

let fs2 = null;
let histFile = "";

function initHistory() {
  try {
    fs2 = require("node:fs");
    const os2 = require("node:os");
    const path2 = require("node:path");
    const base = process.env.APPDATA || path2.join(os2.homedir(), "AppData", "Roaming");
    histFile = path2.join(base, "大肥鱼桌宠", "screen-history.json");
  } catch (e) {
    api?.warn("记忆初始化失败：" + String(e && e.message ? e.message : e));
  }
}

/**
 * 从记忆文件夹读她的经历：昨天最后 3 条 + 今天最近 8 条。
 * 这是唯一真源 —— 不再维护 screen-history.json，避免两份数据打架。
 */
function loadHistory() {
  if (!fs2 || !memDir) return [];
  try {
    const today = dayKey(new Date());
    const y = new Date();
    y.setDate(y.getDate() - 1);
    const yesterday = dayKey(y);

    const parseDay = (key, limit) => {
      const f = memDir + "/" + key + ".md";
      if (!fs2.existsSync(f)) return [];
      const raw = fs2.readFileSync(f, "utf8");
      // 每条记录以 "## HH:MM:SS" 开头
      const blocks = raw.split(/\n## /).slice(1);
      const recs = blocks.map((b) => {
        const time = (b.match(/^(\d{2}:\d{2})/) || [])[1] || "";
        const scene = (b.match(/\*\*看到\*\*：(.+)/) || [])[1] || "";
        const said = (b.match(/\*\*她说\*\*：(.+)/) || [])[1] || "";
        // 互动记录：「- **用户点了我 · 腰**」，没有「看到」那行
        const interact = (b.match(/\*\*(用户[^*\n]+)\*\*/) || [])[1] || "";
        return { time, scene: scene.trim(), said: said.trim(), interact: interact.trim() };
      }).filter((r) => r.said || r.interact);
      return recs.slice(-limit);
    };

    const out = [];
    for (const r of parseDay(yesterday, 3)) out.push({ ...r, day: "昨天" });
    for (const r of parseDay(today, 8)) out.push({ ...r, day: "今天" });
    return out;
  } catch (e) {
    api?.warn("读记忆失败：" + String(e && e.message ? e.message : e));
    return [];
  }
}

function saveHistory(list) {
  if (!fs2 || !histFile) return;
  try {
    const trimmed = list.slice(-HISTORY_MAX);
    fs2.writeFileSync(histFile, JSON.stringify(trimmed, null, 1), "utf8");
  } catch (e) {
    api?.warn("记忆写入失败：" + String(e && e.message ? e.message : e));
  }
}

// ---- 她自己的记忆文件夹：每天一个 md，记下「看到什么 + 说了什么」 ----
let memDir = "";

function initDiary() {
  try {
    const path2 = require("node:path");
    const base = process.env.APPDATA || path2.join(require("node:os").homedir(), "AppData", "Roaming");
    memDir = path2.join(base, "大肥鱼桌宠", "memory");
    if (!fs2.existsSync(memDir)) fs2.mkdirSync(memDir, { recursive: true });
  } catch (e) {
    api?.warn("记忆目录创建失败：" + String(e && e.message ? e.message : e));
  }
}

function dayKey(d) {
  const t = d || new Date();
  return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0");
}

/** 往当天的记忆文件里追加一条。第一次创建时写个标题。 */
function appendDiary(scene, said) {
  if (!fs2 || !memDir) return;
  try {
    const now = new Date();
    const f = decodeURIComponent(encodeURIComponent("")) + memDir + "/" + dayKey(now) + ".md";
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");

    let head = "";
    if (!fs2.existsSync(f)) {
      head = "# " + dayKey(now) + " · 大肥鱼的记忆\n\n本MD由小虾仁出品\n免费共享任何人皆可转载\n\n" +
        "> 她每次偷偷看一眼屏幕，就在这里记一笔。\n\n---\n";
    }
    const entry = "\n## " + hh + ":" + mm + ":" + ss + "\n\n" +
      (scene ? "- **看到**（screen-comment 插件）：" + scene + "\n" : "") +
      "- **她说**：" + said + "\n";

    fs2.appendFileSync(f, head + entry, "utf8");
  } catch (e) {
    api?.warn("记忆写入失败：" + String(e && e.message ? e.message : e));
  }
}

/** 记一次互动（用户摸了我 / 蹭了我），跟「看屏幕」用同一个文件 */
function appendEvent(what, said) {
  if (!fs2 || !memDir) return;
  try {
    const now = new Date();
    const f = memDir + "/" + dayKey(now) + ".md";
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");

    let head = "";
    if (!fs2.existsSync(f)) {
      head = "# " + dayKey(now) + " · 大肥鱼的记忆\n\n本MD由小虾仁出品\n免费共享任何人皆可转载\n\n" +
        "> 她每次偷偷看一眼屏幕、每次被摸被蹭，都在这里记一笔。\n\n---\n";
    }
    const entry = "\n## " + hh + ":" + mm + ":" + ss + "\n\n" +
      "- **" + what + "**\n" +
      "- **她说**：" + (said || "（没出声，只动了动）") + "\n";

    fs2.appendFileSync(f, head + entry, "utf8");
  } catch (e) {
    api?.warn("互动记忆写入失败：" + String(e && e.message ? e.message : e));
  }
}

/** 把历史拼成一段给模型看的「你之前看到过」 */
function historyPrompt(list) {
  if (!list.length) return "";
  const lines = list.map((x) => {
    const when = (x.day || "今天") + (x.time ? " " + x.time : "");
    if (x.interact) {
      // 互动记录：他摸我哪儿 + 我当时说了什么
      return "  " + when + " " + x.interact + (x.said ? "，你回：" + x.said : "，你没出声");
    }
    const sc = x.scene ? "画面：" + x.scene + "；" : "";
    return "  " + when + " " + sc + "你说： " + x.said;
  });
  return "\n\n【你自己的记忆】你之前几次偷偷看他的屏幕：\n" + lines.join("\n") +
    "\n\n如果这次画面跟上次几乎一样，别重复说过的话，换个角度吐槽或者直接说「还是老样子」。如果画面变了，就抓住变化说。如果记忆里有跨天的连续情况（比如连着好几天都在熬夜写代码），可以点出来。\n记忆里带「用户点了/蹭了我」的是他之前摸你的记录，可以自然带一句（比如「刚才还挠我腰呢」），但别每句都提。";
}


const DEFAULTS = {
  apiKey: "",
  baseURL: "",
  model: "",
  intervalMs: 120000,
  maxWidth: 1280,
  persona: "你是「大肥鱼」，住在用户桌面上的胖鱼桌宠。用你自己的语气（有点皮、嘴硬心软）点评用户屏幕上正在做的事，一两句话，不超过 40 字。不要用 Markdown、不要 emoji、不要列表。如果画面是桌面/看不出在干什么，就吐槽一句或者关心一句。",
};

function joinUrl(base) {
  const b = String(base || "").replace(/\/+$/, "");
  if (!b) return "";
  return b + "/chat/completions";
}

// 调视觉模型
async function askVision(cfg, b64, mime) {
  const url = joinUrl(cfg.baseURL);
  const body = {
    model: cfg.model,
    messages: [
      { role: "system", content: cfg.persona },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "看一眼这个屏幕。\n" +
              "注意：屏幕右侧或右下角那个蓝头发、白裙女仆装的角色就是你自己（大肥鱼），不是别人。\n" +
              "严格只返回一个 JSON 对象，不要加代码块标记、不要加解释：\n" +
              '{"scene": "一句话说他正在干什么（不超过 25 字，不要复述屏幕上的具体文字、文件名、聊天内容；如果画面里有你自己，就写成"我在右边站着"这类第一人称）", "say": "你要说出口的那句话（不超过 40 字）"}',
          },
          { type: "image_url", image_url: { url: "data:" + mime + ";base64," + b64 } },
        ],
      },
    ],
    max_tokens: 5000,   // 单次调用上限（用户定的）
    temperature: 0.9,
  };

  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 60000);
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + cfg.apiKey,
      },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
  } finally {
    clearTimeout(t);
  }

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error("HTTP " + res.status + " " + txt.slice(0, 200));
  }

  const j = await res.json();
  const msg = j && j.choices && j.choices[0] && j.choices[0].message;
  let out = msg && msg.content;
  if (Array.isArray(out)) out = out.map((x) => (typeof x === "string" ? x : x && x.text) || "").join("");
  const raw = String(out || "").trim();

  // 模型可能带 ```json 围栏，也可能直接吐 JSON。都兜住。
  const cleaned = raw.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try {
    const o = JSON.parse(cleaned);
    if (o && typeof o === "object") {
      return { scene: String(o.scene || "").trim().slice(0, 60), say: String(o.say || "").trim().slice(0, 120) };
    }
  } catch { /* 不是 JSON，退回纯文本 */ }

  // 兜底：整段当 say，scene 留空
  return { scene: "", say: raw.slice(0, 120) };
}

// 一轮：截屏 -> 模型 -> 说话
async function tick(reason) {
  if (!api || running) return;
  running = true;
  try {
    const cfg = Object.assign({}, DEFAULTS, await api.config.get() || {});
    if (!cfg.apiKey || !cfg.baseURL || !cfg.model) {
      api.warn("还没配置 API（apiKey / baseURL / model），跳过");
      return;
    }

    const shot = await api.screen.capture({ maxWidth: cfg.maxWidth, format: "jpeg", quality: 80 });
    if (!shot || !shot.ok) {
      api.error("截屏失败：" + String((shot && shot.error) || "未知"));
      return;
    }
    api.log((reason || "看屏幕") + "：" + shot.width + "x" + shot.height + " " + Math.round(shot.bytes / 1024) + "KB");

    // 读历史，拼进 persona
    const hist = loadHistory();
    const cfgWithMem = Object.assign({}, cfg, { persona: cfg.persona + historyPrompt(hist) });
    if (hist.length) api.log("记忆：带入 " + hist.length + " 条历史");

    const r = await askVision(cfgWithMem, shot.data, "image/jpeg");
    const scene = String((r && r.scene) || "").trim();
    const text = String((r && r.say) || "").trim();
    if (!text) {
      api.warn("模型返回空内容");
      return;
    }
    api.log("看到：" + (scene || "（没给描述）"));
    api.log("评论：" + text.slice(0, 120));

    // 只写记忆文件夹（唯一真源）。拼 prompt 时从那里读回来。
    appendDiary(scene, text);
    // 三条路一起走：气泡（头顶）+ 系统通知（右上角，最显眼）+ 聊天面板
    try { await api.say(text); } catch (e) { api.warn("说话失败：" + String(e && e.message ? e.message : e)); }
    try {
      await api.notify({ title: "大肥鱼看了一眼你的屏幕", body: text, silent: false });
      api.log("通知已发");
    } catch (e) { api.warn("通知失败：" + String(e && e.message ? e.message : e)); }
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    api.error("失败：" + msg);
  } finally {
    running = false;
  }
}

module.exports = {
  async start(pluginApi) {
    api = pluginApi;
    initHistory();
    initDiary();
    const cfg = Object.assign({}, DEFAULTS, await api.config.get() || {});
    const period = Math.max(30000, Math.min(1800000, Math.round(Number(cfg.intervalMs) || DEFAULTS.intervalMs)));

    if (!cfg.apiKey || !cfg.baseURL || !cfg.model) {
      api.log("未配置 API。在 plugin-config.json 的 screen-comment 段填 apiKey / baseURL / model 后重启插件。");
    } else {
      api.log("已配置：" + cfg.baseURL + " · " + cfg.model + " · 每 " + Math.round(period / 1000) + " 秒");
    }

    try {
      await api.menu.register([
        { id: "peek", label: "看看我在干什么" },
        { id: "toggle", label: "开关定时吐槽" },
        { id: "open-memory", label: "打开她的记忆文件夹" },
      ]);
    } catch (e) {
      api.log("注册菜单失败：" + String(e && e.message ? e.message : e));
    }

    // ⚠️ handlers.event 只有一个槽位：所有事件必须在这一个回调里分发，
    // 分成两次 onEvent 调用会互相覆盖（后注册的赢）。
    api.onEvent(["click", "rub", "menu"], async (kind, payload) => {
      const p = payload || {};

      // ---- 用户摸我 / 蹭我 ----
      if (kind === "click") {
        try {
          const zone = String(p.zoneLabel || p.zone || "身上");
          appendEvent("用户点了我 · " + zone, String(p.line || "").trim());
          api.log("记住了：点" + zone + (p.line ? " → " + String(p.line).slice(0, 30) : "（没出声）"));
        } catch (e) { api.warn("互动记忆失败：" + String(e && e.message ? e.message : e)); }
        return;
      }
      if (kind === "rub") {
        try {
          const region = String(p.regionLabel || p.region || "脸");
          appendEvent("用户蹭了我 · " + region, String(p.line || "").trim());
          api.log("记住了：蹭" + region + (p.line ? " → " + String(p.line).slice(0, 30) : "（只动不说）"));
        } catch (e) { api.warn("互动记忆失败：" + String(e && e.message ? e.message : e)); }
        return;
      }

      // ---- 菜单点击 ----
      const id = String(p.id || "");
      if (id === "open-memory") {
        try {
          const { execFile } = require("node:child_process");
          execFile("explorer.exe", [memDir], (e) => {
            if (e) api.warn("打开记忆文件夹失败：" + String(e.message || e));
            else api.log("已打开记忆文件夹：" + memDir);
          });
          await api.say("记忆都在这儿，随便翻。");
        } catch (e) {
          api.error("打开失败：" + String(e && e.message ? e.message : e));
        }
        return;
      }
      if (id === "peek") {
        await tick("手动");
      } else if (id === "toggle") {
        if (timer) {
          clearInterval(timer); timer = null;
          api.log("定时吐槽：关");
          await api.say("行吧，我不看了。");
        } else {
          timer = setInterval(() => { void tick("定时"); }, period);
          api.log("定时吐槽：开（每 " + Math.round(period / 1000) + " 秒）");
          await api.say("那我盯着你的屏幕了。");
        }
      }
    });

    api.log("就绪。右键菜单 → 插件 → 看屏幕吐槽");

    // 启动后先自己看一眼（不用点菜单）
    if (cfg.apiKey && cfg.baseURL && cfg.model) {
      setTimeout(() => { void tick("开机自检"); }, 5000);
      // 之后按时段自动看
      timer = setInterval(() => { void tick("定时"); }, period);
      api.log("自动盯屏：每 " + Math.round(period / 1000) + " 秒（5 秒后先看一眼）");
    }
  },

  async stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (api) api.log("已停止");
    api = null;
  },
};
