"use strict";
// Project Fatfish 肥鱼计划 · 示例插件：按时辰换表情
//
// 演示 sendEmotion（换表情）+ readState（读当前状态）+ config（读自己的配置）。
// 跟「喝水提醒」同时跑，互不干扰：各在各的 utilityProcess 里。

const DEFAULTS = { tickSeconds: 45 };

// 时间段 -> 表情名（表情名来自 src/live2d/expression.ts 里那套中文名）
function pickMood(hour) {
  if (hour >= 23 || hour < 4) return "累了";
  if (hour >= 4 && hour < 9) return "开心";
  if (hour >= 12 && hour < 14) return "惊讶";
  if (hour >= 18 && hour < 20) return "害羞";
  return "平常";
}

let timer = null;
let api = null;
let lastTag = "";

async function tick() {
  if (!api) return;
  const hour = new Date().getHours();
  const tag = pickMood(hour);
  if (tag === lastTag) return;

  try {
    await api.sendEmotion(tag, 0.8);
    lastTag = tag;
    api.log("表情 ->", tag, "（现在", hour, "点）");
  } catch (e) {
    api.error("换表情失败", String(e && e.message ? e.message : e));
  }
}

module.exports = {
  async start(pluginApi) {
    api = pluginApi;
    const cfg = await api.config.get();
    const merged = { ...DEFAULTS, ...(cfg && typeof cfg === "object" ? cfg : {}) };
    const period = Math.min(3600, Math.max(10, Math.round(Number(merged.tickSeconds) || DEFAULTS.tickSeconds)));

    api.log("启动：每 " + period + " 秒看一次时辰");
    await tick();
    timer = setInterval(() => { void tick(); }, period * 1000);
  },

  async stop() {
    if (timer) { clearInterval(timer); timer = null; }
    api = null;
  },
};
