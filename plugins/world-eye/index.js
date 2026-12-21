"use strict";
// Project Fatfish · 看世界
//
// 【和「看屏幕吐槽」的区别】
//   screen-comment 拍的是屏幕（你在干什么）；
//   这个拍的是摄像头（你在哪儿、身边什么样）。
//   两条线互相独立，可以只开一个，也可以都开。
//
// 【流程】
//   定时（或手动）→ 摄像头拍一张 → 交给视觉模型 → 用她自己的语气说一句
//
// 【配置】plugin-config.json 的 world-eye 段
//   apiKey       API Key（必填）
//   baseURL      OpenAI 兼容端点
//   model        视觉模型名，例：qwen-vl-max / glm-4v-flash / gpt-4o-mini
//   intervalMs   拍照间隔（默认 300000 = 5 分钟，最小 60000）
//   maxWidth     送模型的图宽（默认 800；现实场景不用太大，省 token）
//   warmupMs     等摄像头自动曝光稳定的时间（默认 900ms，太短会拍到黑屏）
//   deviceId     指定摄像头，留空用第一个
//   mirror       是否左右翻转（默认 false —— 拍世界不该翻）
//   persona      让她用什么语气说（留空用默认）
//   quietHours   安静时段，例："23:00-07:00"，这期间不自动拍（手动调用不受限）
//
// 【隐私】
//   · 只在拍照那一下开摄像头，拍完立刻 stop（指示灯灭）
//   · 图不落盘，只在内存里过一道就发给模型
//   · 记忆里只存「看到了什么 + 说了什么」的文字，不存图
//   · autoStart 默认 false —— 要你自己在插件列表里打开

let api = null;
let timer = null;
let running = false;
let fs2 = null;
let memDir = "";

const DEFAULTS = {
  apiKey: "",
  baseURL: "",
  model: "",
  intervalMs: 300000,
  maxWidth: 1280,
  warmupMs: 900,
  deviceId: "",
  mirror: false,
  quietHours: "",
  persona:
    "你是「大肥鱼」，住在用户 Windows 电脑桌面上的胖鱼桌宠。这次你不是看屏幕，是透过摄像头看他眼前真实的世界——" +
    "他人在哪儿、周围什么样、光线如何、有没有别人。用你自己的语气（有点皮、嘴硬心软）说一句，不超过 40 字。" +
    "不要用 Markdown、不要 emoji、不要列表。如果画面很暗、糊、或者只有一片墙，就吐槽一句或者关心一句，别硬猜。",
};

function dayKey(d) {
  const t = d || new Date();
  return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0");
}

function initDir() {
  try {
    fs2 = require("node:fs");
    const path2 = require("node:path");
    const os2 = require("node:os");
    const base = process.env.APPDATA || path2.join(os2.homedir(), "AppData", "Roaming");
    memDir = path2.join(base, "大肥鱼桌宠", "memory");
    if (!fs2.existsSync(memDir)) fs2.mkdirSync(memDir, { recursive: true });
  } catch (e) {
    api?.warn("记忆目录初始化失败：" + String((e && e.message) || e));
  }
}

/** 从记忆文件夹读最近几条「看世界」记录，拼进 prompt */
function loadHistory(limit) {
  if (!fs2 || !memDir) return [];
  const max = Math.max(1, Math.min(20, limit || 6));
  try {
    const today = dayKey(new Date());
    const y = new Date();
    y.setDate(y.getDate() - 1);
    const yesterday = dayKey(y);

    const parseDay = (key, take) => {
      const f = memDir + "/" + key + ".md";
      if (!fs2.existsSync(f)) return [];
      const raw = fs2.readFileSync(f, "utf8");
      const blocks = raw.split(/\n## /).slice(1);
      const recs = blocks.map((b) => {
        const time = (b.match(/^(\d{2}:\d{2})/) || [])[1] || "";
        // 只认「看世界」写的那些，别把看屏幕的记录混进来
        if (b.indexOf("**看到的世界**") < 0) return null;
        const world = (b.match(/\*\*看到的世界\*\*：(.+)/) || [])[1] || "";
        const said = (b.match(/\*\*她说\*\*：(.+)/) || [])[1] || "";
        return { time, world: world.trim(), said: said.trim() };
      }).filter(Boolean);
      return recs.slice(-take);
    };

    const out = [];
    for (const r of parseDay(yesterday, 2)) out.push({ ...r, day: "昨天" });
    for (const r of parseDay(today, max)) out.push({ ...r, day: "今天" });
    return out;
  } catch (e) {
    api?.warn("读记忆失败：" + String((e && e.message) || e));
    return [];
  }
}

/** 往当天记忆文件追加一条「看世界」记录 */
function appendDiary(world, said) {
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
        "> 她每次偷偷看一眼屏幕、透过摄像头看看你身边、被摸被蹭，都在这里记一笔。\n\n---\n";
    }
    const entry = "\n## " + hh + ":" + mm + ":" + ss + "\n\n" +
      (world ? "- **看到的世界**（world-eye 插件）：" + world + "\n" : "") +
      "- **她说**：" + said + "\n";
    fs2.appendFileSync(f, head + entry, "utf8");
  } catch (e) {
    api?.warn("记忆写入失败：" + String((e && e.message) || e));
  }
}

function historyPrompt(list) {
  if (!list.length) return "";
  const lines = list.map((x) => {
    const when = (x.day || "今天") + (x.time ? " " + x.time : "");
    return "  " + when + " 你看到：" + (x.world || "（没记下画面）") + "；你说：" + x.said;
  });
  return "\n\n【你自己的记忆】你之前几次透过摄像头看到的：\n" + lines.join("\n") +
    "\n\n如果这次看到的环境跟上次几乎一样（还是同一个房间、同一张桌子），别重复说过的话——" +
    "换个角度说，或者直接说「还是老地方」。如果变了（换房间了、出门了、天黑了、来人了），就抓住变化说。" +
    "如果记忆里有跨天的连续情况（比如连着好几天深夜都还在这个桌前），可以点出来，但别每次都提。";
}

/** 安静时段判断。格式 "23:00-07:00"，支持跨零点 */
function inQuietHours(spec) {
  const s = String(spec || "").trim();
  if (!s) return false;
  const m = s.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return false;
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  const a = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  const b = parseInt(m[3], 10) * 60 + parseInt(m[4], 10);
  // 跨零点：23:00-07:00 → cur >= 23:00 或 cur < 07:00
  return a <= b ? (cur >= a && cur < b) : (cur >= a || cur < b);
}

function joinUrl(base) {
  const b = String(base || "").replace(/\/+$/, "");
  if (!b) return "";
  return b + "/chat/completions";
}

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
            text:
              "这是用户电脑摄像头刚拍的一张照片，代表他此刻眼前真实的世界。\n" +
              "严格只返回一个 JSON 对象，不要加代码块标记、不要加解释：\n" +
              '{"world": "一句话说他此刻身处什么环境（不超过 30 字，说环境不说人：房间/光线/桌面/窗外/有没有别人在场；不要复述能认出身份的细节，不要读屏幕上的字）", "say": "你要说出口的那句话（不超过 40 字）"}',
          },
          { type: "image_url", image_url: { url: "data:" + mime + ";base64," + b64 } },
        ],
      },
    ],
    // 单次调用上限 5000（用户定的）。实测 1280 宽的图 prompt≈1063，
    // 输出 737~1218，5000 留足余量；记忆累积后 prompt 变大也不怕。
    max_tokens: 5000,
    temperature: 0.9,
  };

  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 60000);
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.apiKey },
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
  if (Array.isArray(out)) out = out.map((x) => (typeof x === "string" ? x : (x && x.text) || "")).join("");
  const raw = String(out || "").trim();

  const cleaned = raw.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try {
    const o = JSON.parse(cleaned);
    if (o && typeof o === "object") {
      return { world: String(o.world || "").trim().slice(0, 70), say: String(o.say || "").trim().slice(0, 120) };
    }
  } catch { /* 不是 JSON */ }
  return { world: "", say: raw.slice(0, 120) };
}

async function tick(reason) {
  if (!api || running) return;
  running = true;
  const t0 = Date.now();
  try {
    // ⚠ 空字符串不能覆盖默认值。
    //   配置里 persona 常是 ""（用户没填），直接 Object.assign 会把 DEFAULTS 里那段
    //   完整提示词覆盖成空串 → system prompt 是空的 → 模型不知道要输出 JSON，
    //   答案全写进 reasoning_content 里，content 留空 → 报「模型返回空内容」。
    //   实测：同样的图和 token，有 persona 稳出 JSON，没 persona 就空。
    const raw = (await api.config.get()) || {};
    const cfg = Object.assign({}, DEFAULTS);
    for (const k of Object.keys(DEFAULTS)) {
      if (!(k in raw)) continue;
      const v = raw[k];
      if (typeof DEFAULTS[k] === "string" && typeof v === "string") {
        if (v.trim() !== "") cfg[k] = v;      // 文本字段：空串不覆盖
      } else if (v !== null && v !== undefined) {
        cfg[k] = v;                            // 其他字段（含 deviceId:""）照常
      }
    }
    if (!cfg.apiKey || !cfg.baseURL || !cfg.model) {
      api.warn("还没配置 API（apiKey / baseURL / model），跳过");
      return;
    }

    // 拍
    const shot = await api.camera.capture({
      deviceId: cfg.deviceId || "",
      maxWidth: cfg.maxWidth,
      format: "jpeg",
      quality: 82,
      mirror: !!cfg.mirror,
      warmupMs: cfg.warmupMs,
    });
    if (!shot || !shot.ok) {
      api.error("拍照失败：" + String((shot && shot.error) || "未知"));
      return;
    }
    api.log((reason || "看世界") + "：" + shot.width + "x" + shot.height + " " +
      Math.round(shot.bytes / 1024) + "KB · " + (shot.deviceLabel || "摄像头") + " · " + (Date.now() - t0) + "ms");

    // 记忆
    const hist = loadHistory(6);
    const cfgWithMem = Object.assign({}, cfg, { persona: cfg.persona + historyPrompt(hist) });
    if (hist.length) api.log("记忆：带入 " + hist.length + " 条");

    // 问
    const r = await askVision(cfgWithMem, shot.data, shot.mime || "image/jpeg");
    const world = String((r && r.world) || "").trim();
    const text = String((r && r.say) || "").trim();
    if (!text) { api.warn("模型返回空内容"); return; }

    api.log("看到的世界：" + (world || "（没给描述）"));
    api.log("评论：" + text.slice(0, 120));

    // 记 + 说 + 通知
    appendDiary(world, text);
    try { await api.say(text); } catch (e) { api.warn("说话失败：" + String((e && e.message) || e)); }
    try {
      await api.notify({ title: "大肥鱼看了一眼你身边", body: text, silent: false });
      api.log("通知已发");
    } catch (e) { api.warn("通知失败：" + String((e && e.message) || e)); }
  } catch (e) {
    api.error("失败：" + String((e && e.message) || e));
  } finally {
    running = false;
  }
}

module.exports = {
  async start(pluginApi) {
    api = pluginApi;
    initDir();

    const raw0 = (await api.config.get()) || {};
    const cfg = Object.assign({}, DEFAULTS);
    for (const k of Object.keys(DEFAULTS)) {
      if (!(k in raw0)) continue;
      const v = raw0[k];
      if (typeof DEFAULTS[k] === "string" && typeof v === "string") {
        if (v.trim() !== "") cfg[k] = v;
      } else if (v !== null && v !== undefined) {
        cfg[k] = v;
      }
    }
    const period = Math.max(60000, Math.min(3600000, Math.round(Number(cfg.intervalMs) || DEFAULTS.intervalMs)));

    if (!cfg.apiKey || !cfg.baseURL || !cfg.model) {
      api.log("未配置 API。在 plugin-config.json 的 world-eye 段填 apiKey / baseURL / model 后重启插件。");
    } else {
      api.log("已配置：" + cfg.baseURL + " · " + cfg.model + " · 每 " + Math.round(period / 1000) + " 秒" +
        (cfg.quietHours ? " · 安静时段 " + cfg.quietHours : ""));
    }

    // 摄像头列表（失败不阻塞）
    try {
      const cams = await api.camera.list();
      if (cams && cams.ok && cams.devices && cams.devices.length) {
        api.log("摄像头 " + cams.devices.length + " 个：" + cams.devices.map((d) => d.label).join(" / "));
      } else {
        api.warn("没枚举到摄像头：" + String((cams && cams.error) || "未知"));
      }
    } catch (e) {
      api.warn("枚举摄像头失败：" + String((e && e.message) || e));
    }

    try {
      await api.menu.register([
        { id: "peek", label: "看看我现在在哪儿" },
        { id: "toggle", label: "开关定时看世界" },
        { id: "cams", label: "摄像头列表" },
        { id: "open-memory", label: "打开她的记忆文件夹" },
      ]);
    } catch (e) {
      api.log("注册菜单失败：" + String((e && e.message) || e));
    }

    // ⚠️ onEvent 只有一个槽位，所有事件必须在这一个回调里分发
    api.onEvent(["menu"], async (kind, payload) => {
      const p = payload || {};
      const id = String(p.id || "");

      if (id === "open-memory") {
        try {
          const { execFile } = require("node:child_process");
          execFile("explorer.exe", [memDir], (e) => {
            if (e) api.warn("打开记忆文件夹失败：" + String(e.message || e));
            else api.log("已打开记忆文件夹：" + memDir);
          });
          await api.say("记忆都在这儿，随便翻。");
        } catch (e) { api.error("打开失败：" + String((e && e.message) || e)); }
        return;
      }

      if (id === "cams") {
        try {
          const r = await api.camera.list();
          if (r && r.ok && r.devices.length) {
            api.log("可用摄像头：" + r.devices.map((d, i) => "[" + i + "] " + d.label).join(" · "));
            await api.say("我有 " + r.devices.length + " 个摄像头可用。");
          } else {
            api.warn("没有摄像头：" + String((r && r.error) || ""));
            await api.say("没找到摄像头，你看看是不是被别的程序占着。");
          }
        } catch (e) { api.error("枚举失败：" + String((e && e.message) || e)); }
        return;
      }

      if (id === "peek") { await tick("手动"); return; }

      if (id === "toggle") {
        if (timer) {
          clearInterval(timer); timer = null;
          api.log("定时看世界：关");
          await api.say("行，我不看了。");
        } else {
          timer = setInterval(() => {
            if (inQuietHours(cfg.quietHours)) { api.log("安静时段，跳过"); return; }
            void tick("定时");
          }, period);
          api.log("定时看世界：开（每 " + Math.round(period / 1000) + " 秒）");
          await api.say("那我看看你身边啥样了。");
        }
      }
    });

    api.log("就绪。右键菜单 → 插件 → 看世界");

    if (cfg.apiKey && cfg.baseURL && cfg.model) {
      setTimeout(() => { void tick("开机自检"); }, 8000);
      timer = setInterval(() => {
        if (inQuietHours(cfg.quietHours)) { api.log("安静时段，跳过"); return; }
        void tick("定时");
      }, period);
      api.log("自动看世界：每 " + Math.round(period / 1000) + " 秒（8 秒后先看一眼）");
    }
  },

  async stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (api) api.log("已停止");
    api = null;
  },
};
