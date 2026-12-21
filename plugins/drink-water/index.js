"use strict";
// Project Fatfish 肥鱼计划 · 示例插件：喝水提醒
//
// 用到 4 个权限：
//   readState   —— 读当前模型名 / 表情，写进通知正文（只读，改不了任何东西）
//   notify      —— 弹系统通知
//   say         —— 往聊天窗口推一句话
//   config      —— 读写自己的配置段（intervalSeconds / firstDelaySeconds / message）
//
// 宿主会在独立进程里调这里的 start(api) / stop(api)；
// 任何时候 throw 都只会让这个插件变「失败」，主程序照常跑。

const DEFAULTS = {
  intervalSeconds: 600,      // 每 10 分钟提醒一次
  firstDelaySeconds: 10,     // 启动后 10 秒先提醒一次（好确认装没装上）
  message: "",               // 自定义文案；空 = 用内置轮换文案
};

const LINES = [
  "该喝水了，本鱼盯着你。",
  "杯子空了没？倒了再坐下。",
  "别装忙，喝口水再继续。",
  "水。现在。",
  "你已经很久没起身了，顺手接杯水吧。",
];

let intervalTimer = null;
let firstTimer = null;
let api = null;
let round = 0;

const int = (v, lo, hi, dflt) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.round(n)));
};

async function tick() {
  if (!api) return;
  round += 1;
  let who = "";
  try {
    const st = await api.readState();
    const model = st && st.model ? st.model.label || st.model.id : "";
    const emo = st && st.face ? st.face.emotion : "";
    who = [model, emo].filter(Boolean).join(" · ");
  } catch (e) {
    api.warn("readState 失败（不影响提醒）", String(e && e.message ? e.message : e));
  }

  const cfg = await api.config.get().catch(() => ({}));
  const line = (cfg && cfg.message) ? String(cfg.message) : LINES[(round - 1) % LINES.length];

  try {
    await api.notify({
      title: "喝水提醒 · 第 " + round + " 次",
      body: line + (who ? "（当前：" + who + "）" : ""),
    });
  } catch (e) {
    api.error("通知没发出去", String(e && e.message ? e.message : e));
  }

  try {
    await api.say("💧 " + line);
  } catch (e) {
    api.warn("推聊天窗口失败", String(e && e.message ? e.message : e));
  }

  api.log("第 " + round + " 次提醒完成", who ? "· " + who : "");
}

module.exports = {
  async start(pluginApi) {
    api = pluginApi;
    const cfg = await api.config.get();
    const merged = { ...DEFAULTS, ...(cfg && typeof cfg === "object" ? cfg : {}) };

    const interval = int(merged.intervalSeconds, 10, 86400, DEFAULTS.intervalSeconds);
    const delay = int(merged.firstDelaySeconds, 1, 3600, DEFAULTS.firstDelaySeconds);

    api.log("启动：每 " + interval + " 秒提醒一次，首次 " + delay + " 秒后");
    intervalTimer = setInterval(() => { void tick(); }, interval * 1000);
    firstTimer = setTimeout(() => { void tick(); }, delay * 1000);
  },

  async stop() {
    if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
    api = null;
  },
};
