"use strict";
// Project Fatfish · 指哪打哪
//
// 完整闭环：定位 → 划过去 → 瞄准 → 点击 → 验证
//
// 关键约束（实测出来的）：
//   · deepseek-flash 是推理模型，max_tokens 必须 ≥ 2000，否则全被 reasoning 吃掉、正文为空
//   · 模型给的是「缩放后图片」的像素坐标，必须乘回屏幕缩放比才对得上
//   · 点击前必须真的把光标移过去（有些控件靠 hover 才响应）
//   · 点完要再截一张对比，不然你不知道到底点没点上

let api = null;
let cfg = {};

const DEFAULTS = {
  apiKey: "",
  baseURL: "https://api.deepseek.com/v1",
  model: "deepseek-flash",
  // 1600 不是 800：实测全屏 1707px 缩到 800 只剩 0.47 倍，56px 按钮变 22px，
  // 模型第 1 层就判「不在此区域」。1600 时是 0.94 倍，第 2 层起每层都在放大。
  maxWidth: 1600,
  aimMs: 180,        // 瞄准悬停时间
  settleMs: 500,     // 点完等多久再截屏验证
};

function joinUrl(base) {
  const b = String(base || "").replace(/\/+$/, "");
  return b ? b + "/chat/completions" : "";
}

/** 通用视觉调用：给图 + 提示词，返回模型正文 */
async function vision(prompt, b64, mime, maxTokens) {
  const url = joinUrl(cfg.baseURL);
  if (!url || !cfg.apiKey || !cfg.model) throw new Error("没配置 API");
  const body = {
    model: cfg.model,
    messages: [
      { role: "system", content: "你是屏幕助手。直接给答案，不要长篇思考，不要 Markdown、不要代码块标记。" },
      { role: "user", content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: "data:" + mime + ";base64," + b64 } },
      ] },
    ],
    max_tokens: maxTokens || 2500,   // 推理模型：低于 2000 正文会被 reasoning 挤空
    temperature: 0.1,
  };

  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 120000);
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.apiKey },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
  } finally { clearTimeout(t); }

  if (!res.ok) throw new Error("HTTP " + res.status + " " + (await res.text()).slice(0, 200));
  const j = await res.json();
  let out = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (Array.isArray(out)) out = out.map((x) => (typeof x === "string" ? x : (x && x.text) || "")).join("");
  return String(out || "").trim();
}

/** 从可能带围栏的文本里抠出 JSON */
function parseJson(raw) {
  const s = String(raw || "").replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try { return JSON.parse(s); } catch {}
  const m = s.match(/\[[\s\S]*\]|\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return null;
}

/**
 * 三步闭环。
 * @param {string} target 要点的东西，自然语言描述
 */
async function pointAt(target) {
  const t0 = Date.now();

  // ---- 1. 截屏 ----
  api.log("① 截屏…");
  const shot = await api.screen.capture({ maxWidth: cfg.maxWidth, format: "jpeg", quality: 82 });
  if (!shot || !shot.ok) throw new Error("截屏失败：" + ((shot && shot.error) || "未知"));
  api.log("   画面 " + shot.width + "x" + shot.height + "（屏幕 " + shot.displayBounds.width + "x" + shot.displayBounds.height + "）");

  // 缩放比：模型给的是 shot.width 下的坐标，要乘回去
  const kx = shot.displayBounds.width / shot.width;
  const ky = shot.displayBounds.height / shot.height;

  // ---- 2. 找目标 ----
  api.log("② 让模型找「" + target + "」…");
  const prompt =
    "图宽 " + shot.width + "px 高 " + shot.height + "px，左上角 (0,0)。\n" +
    "找出画面里的「" + target + "」，返回它可点击区域的中心点像素坐标。\n" +
    "只返回 JSON，不要代码块：{\"found\":true或false,\"x\":整数,\"y\":整数,\"label\":\"简短说明\"}";
  const ans = await vision(prompt, shot.data, "image/jpeg", 2500);
  const parsed = parseJson(ans);
  const hit = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!hit || !hit.found) {
    api.log("   没找到：" + ans.slice(0, 120));
    await api.say("我找了一圈，没看见「" + target + "」。");
    return { ok: false, stage: "locate", raw: ans };
  }

  const imgX = Math.round(Number(hit.x) || 0);
  const imgY = Math.round(Number(hit.y) || 0);
  const scrX = Math.round(shot.displayBounds.x + imgX * kx);
  const scrY = Math.round(shot.displayBounds.y + imgY * ky);
  api.log("   找到：" + (hit.label || target) + " · 图片坐标 (" + imgX + "," + imgY + ") → 屏幕坐标 (" + scrX + "," + scrY + ")");

  // ---- 3. 划过去 + 瞄准 ----
  api.log("③ 划过去…");
  const mv = await api.mouse.move(scrX, scrY, { arc: 0.16, jitter: 0.4 });
  if (!mv || !mv.ok) throw new Error("移动失败：" + ((mv && mv.error) || "未知"));
  api.log("   " + (mv.mode || "?") + " · " + (mv.steps || "?") + " 步 · " + (mv.durationMs || "?") + "ms · 弧偏 " + (mv.arcOffset || 0) + "px");

  // 瞄准：悬停一下，让控件进入 hover 态（很多按钮不发 hover 事件就不响应点击）
  api.log("④ 瞄准 " + cfg.aimMs + "ms…");
  await new Promise((r) => setTimeout(r, cfg.aimMs));
  const hovered = await api.mouse.pos();
  api.log("   光标现在 (" + (hovered && hovered.x) + "," + (hovered && hovered.y) + ")");

  // ---- 4. 点 ----
  api.log("⑤ 点击…");
  const cl = await api.mouse.click({ button: "left", clicks: 1, moveFirst: false });
  if (!cl || !cl.ok) throw new Error("点击失败：" + ((cl && cl.error) || "未知"));

  // ---- 5. 验证 ----
  api.log("⑥ 等 " + cfg.settleMs + "ms 后复查…");
  await new Promise((r) => setTimeout(r, cfg.settleMs));
  const after = await api.screen.capture({ maxWidth: cfg.maxWidth, format: "jpeg", quality: 82 });
  if (!after || !after.ok) {
    api.log("   复查截屏失败，没法确认");
    return { ok: true, unverified: true, x: scrX, y: scrY };
  }

  const vPrompt =
    "这是你刚刚点了「" + target + "」之后的屏幕。\n" +
    "只返回 JSON，不要代码块：{\"changed\":true或false,\"what\":\"一句话说画面变成什么样了（不超过 20 字）\"}";
  const vAns = await vision(vPrompt, after.data, "image/jpeg", 2500);
  const vParsed = parseJson(vAns) || {};
  const changed = !!vParsed.changed;
  const what = String(vParsed.what || "").trim();

  api.log("   验证：" + (changed ? "有变化" : "没变化") + (what ? " · " + what : ""));
  api.log("完成 · 总耗时 " + (Date.now() - t0) + "ms");

  return {
    ok: true,
    target,
    label: hit.label || target,
    screen: { x: scrX, y: scrY },
    image: { x: imgX, y: imgY },
    changed,
    what,
    ms: Date.now() - t0,
  };
}

module.exports = {
  async start(pluginApi) {
    api = pluginApi;
    cfg = Object.assign({}, DEFAULTS, (await api.config.get()) || {});

    api.log("启动 · " + cfg.baseURL + " · " + cfg.model);

    // 菜单：几个常用目标
    try {
      await api.menu.register([
        { id: "point-custom", label: "点我指定的东西（改 config 里的 target）" },
        { id: "demo-addressbar", label: "演示：点浏览器地址栏" },
        { id: "demo-taskbar", label: "演示：点任务栏" },
      ]);
    } catch (e) {
      api.warn("注册菜单失败：" + String(e && e.message ? e.message : e));
    }

    api.onEvent("menu", async (kind, payload) => {
      const id = String((payload && payload.id) || "");
      let target = "";
      if (id === "demo-addressbar") target = "浏览器地址栏";
      else if (id === "demo-taskbar") target = "Windows 任务栏";
      else if (id === "point-custom") target = String(cfg.target || "").trim();
      if (!target) {
        if (id === "point-custom") await api.say("还没设目标，去 plugin-config.json 的 point-click 段写 target。");
        return;
      }
      try {
        const r = await pointAt(target);
        if (r && r.ok) {
          const msg = r.changed
            ? "点完了，" + (r.what || "画面变了") + "。"
            : "点到了，但好像没反应。";
          await api.say(msg);
        }
      } catch (e) {
        api.error("闭环失败：" + String(e && e.message ? e.message : e));
        await api.say("没点成：" + String(e && e.message ? e.message : e).slice(0, 40)).catch(() => {});
      }
    });

    api.log("就绪。右键 → 插件 → 指哪打哪");
  },

  async stop() {
    if (api) api.log("已停止");
    api = null;
  },
};
