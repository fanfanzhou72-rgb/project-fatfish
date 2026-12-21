// 万物插件：把新扩展的系统级能力都演示一遍
let apiRef = null;

module.exports = {
  async start(api) {
    apiRef = api;
    api.log("万物插件启动");

    // 1) model：读模型信息
    const params = await api.model.params();
    const motions = await api.model.motions();
    const exps = await api.model.expressions();
    api.log("参数 " + (params.data ? params.data.length : 0) + " 个 · 动作 " +
      (motions.data ? motions.data.length : 0) + " 个 · 表情 " +
      (exps.data ? exps.data.length : 0) + " 个");

    // 2) menu：注册自己的菜单项
    await api.menu.register([
      { id: "wave", label: "挥挥手（插件）" },
      { id: "peek", label: "探头看看（插件）" },
    ]);

    // 3) onEvent：订阅事件
    await api.subscribe(["click", "chat", "motion"]);
    api.onEvent((kind, payload) => {
      api.log("收到事件 " + kind + " " + JSON.stringify(payload));
      if (kind === "click") {
        // 被点一下就抬手
        api.playMotion("raise").catch(() => {});
      }
    });

    // 4) window：读窗口位置
    const b = await api.window.getBounds();
    api.log("窗口位置 " + JSON.stringify(b));
  },

  async stop() { apiRef = null; },

  // 菜单项被点时会调到这里
  async onMenu(id) {
    const api = apiRef;
    if (!api) return;
    if (id === "wave") {
      await api.playMotion("raise");
      await api.chat("（插件替我发了句话）");
    } else if (id === "peek") {
      const b = await api.window.getBounds();
      await api.window.moveTo((b.x || 0) + 60, (b.y || 0) - 40);
      setTimeout(() => { api.window.moveTo(b.x || 0, b.y || 0).catch(() => {}); }, 1200);
    }
  },
};
