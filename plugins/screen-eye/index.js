"use strict";
// Project Fatfish 肥鱼计划 · 看屏幕 + 摸鼠标
//
// 演示两个系统级权限，并各自带一个开关：
//   screen -> api.screen.capture({ display, rect, maxWidth })  返回 { ok, width, height, data(base64), bytes }
//   mouse  -> api.mouse.pos() / .move(x,y) / .click(opts) / .scroll(opts) / .drag(opts)
//
// 开关状态存在本插件自己的 config 段里，重启后还记得。

let api = null;
let timer = null;

const DEFAULTS = {
  screenEnabled: true,   // 允许截屏
  mouseEnabled: true,    // 允许控制鼠标
  watchSeconds: 0,       // >0 时定时截屏（只打印尺寸）
};

let st = { ...DEFAULTS };

async function save() {
  try { await api.config.set(st); } catch (e) {
    api.error("保存配置失败：" + String(e && e.message ? e.message : e));
  }
}

// 菜单标签跟着开关走
async function refreshMenu() {
  try {
    await api.menu.register([
      { id: "toggle-screen", label: st.screenEnabled ? "✓ 截屏已开（点我关掉）" : "✗ 截屏已关（点我打开）" },
      { id: "toggle-mouse", label: st.mouseEnabled ? "✓ 鼠标控制已开（点我关掉）" : "✗ 鼠标控制已关（点我打开）" },
      { id: "peek", label: "看一眼我的屏幕" },
      { id: "cursor", label: "光标现在在哪" },
      { id: "center", label: "把鼠标送到屏幕中央" },
    ]);
  } catch (e) {
    api.log("注册菜单失败：" + String(e && e.message ? e.message : e));
  }
}

// 截屏（受开关约束）
async function peek(reason) {
  if (!api) return null;
  if (!st.screenEnabled) {
    api.log("截屏已关，跳过（" + (reason || "看一眼") + "）");
    return { ok: false, error: "截屏开关是关的" };
  }
  try {
    const r = await api.screen.capture({ maxWidth: 800, format: "png" });
    if (!r || !r.ok) {
      api.error("截屏失败：" + String((r && r.error) || "未知"));
      return null;
    }
    api.log((reason || "看一眼") + "：画面 " + r.width + "x" + r.height +
      "，" + Math.round(r.bytes / 1024) + "KB");
    return r;
  } catch (e) {
    api.error("截屏异常：" + String(e && e.message ? e.message : e));
    return null;
  }
}

// 鼠标：受开关约束
async function mouseCall(fn, label) {
  if (!st.mouseEnabled) {
    api.log("鼠标控制已关，跳过（" + label + "）");
    return { ok: false, error: "鼠标开关是关的" };
  }
  return await fn();
}

async function whereIsMouse() {
  if (!st.mouseEnabled) return "鼠标控制是关的";
  try {
    const p = await api.mouse.pos();
    if (!p || !p.ok) return "鼠标控制不可用：" + String((p && p.error) || "未知");
    return "光标在 (" + p.x + ", " + p.y + ")";
  } catch (e) {
    return "读光标异常：" + String(e && e.message ? e.message : e);
  }
}

async function moveToCenter() {
  if (!st.mouseEnabled) return "鼠标控制是关的";
  try {
    const info = await api.screen.info();
    if (!info || !info.ok || !info.displays || !info.displays.length) return "拿不到显示器信息";
    const d = info.displays[0];
    const cx = Math.round(d.workArea.x + d.workArea.width / 2);
    const cy = Math.round(d.workArea.y + d.workArea.height / 2);
    const r = await api.mouse.move(cx, cy, { smooth: true, steps: 12, durationMs: 420 });
    if (!r || !r.ok) return "移动失败：" + String((r && r.error) || "未知");
    return "光标送到 (" + cx + ", " + cy + ")";
  } catch (e) {
    return "移动异常：" + String(e && e.message ? e.message : e);
  }
}

module.exports = {
  async start(pluginApi) {
    api = pluginApi;

    const cfg = await api.config.get();
    st = Object.assign({}, DEFAULTS, cfg && typeof cfg === "object" ? cfg : {});

    api.log("启动：截屏 " + (st.screenEnabled ? "开" : "关") + " / 鼠标 " + (st.mouseEnabled ? "开" : "关"));

    try {
      const info = await api.screen.info();
      if (info && info.ok) {
        const mMouse = info.mouse && info.mouse.available ? "鼠标驱动可用" : "鼠标驱动不可用（" + ((info.mouse && info.mouse.error) || "?") + "）";
        api.log("环境：" + info.displays.length + " 个显示器，" + mMouse);
      }
    } catch (e) {
      api.log("环境探测失败：" + String(e && e.message ? e.message : e));
    }

    await refreshMenu();

    api.onEvent("menu", async (kind, payload) => {
      const id = String((payload && payload.id) || "");
      try {
        if (id === "toggle-screen") {
          st.screenEnabled = !st.screenEnabled;
          await save();
          await refreshMenu();
          api.log("截屏 → " + (st.screenEnabled ? "开" : "关"));
          await api.say(st.screenEnabled ? "行，我睁眼了。" : "那我不看了。");
        } else if (id === "toggle-mouse") {
          st.mouseEnabled = !st.mouseEnabled;
          await save();
          await refreshMenu();
          api.log("鼠标 → " + (st.mouseEnabled ? "开" : "关"));
          await api.say(st.mouseEnabled ? "手放开了。" : "手绑起来了。");
        } else if (id === "peek") {
          const r = await peek("手动");
          if (r && r.ok) await api.say("我看到 " + r.width + "x" + r.height + " 的画面，" + Math.round(r.bytes / 1024) + "KB。");
          else if (r && r.error) await api.say(r.error);
        } else if (id === "cursor") {
          const msg = await whereIsMouse();
          api.log(msg);
          await api.say(msg);
        } else if (id === "center") {
          const msg = await moveToCenter();
          api.log(msg);
          await api.say(msg);
        }
      } catch (e) {
        api.error("菜单 " + id + " 失败：" + String(e && e.message ? e.message : e));
      }
    });

    const watch = Math.max(0, Math.min(3600, Math.round(Number(st.watchSeconds) || 0)));
    if (watch > 0) {
      timer = setInterval(() => { void peek("定时"); }, watch * 1000);
      api.log("定时截屏：每 " + watch + " 秒");
    }

    api.log("就绪。右键菜单 → 插件 → 看屏幕 + 摸鼠标");
  },

  async stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (api) api.log("已停止");
    api = null;
  },
};
