// 模组示例：演示 setParam 与 playMotion
// 权限：setParam / playMotion / readState / notify
let timer = null;

async function tick(api) {
  try {
    const st = await api.readState();
    // 1) setParam：直接写模型参数（这里抖发梢）
    //    注意：物理每帧会覆盖输出参数，所以对「物理输出」用脉冲式写法才看得见
    for (let i = 0; i < 12; i++) {
      const v = i % 2 === 0 ? 0.35 : -0.35;
      await api.setParam("LateHairX5", v);
      await new Promise((r) => setTimeout(r, 40));
    }
    await api.setParam("LateHairX5", 0);

    // 2) playMotion：偶尔抬个手
    if (Math.random() < 0.4) await api.playMotion("raise");

    api.log("抖了一下 · 当前模型 " + (st && st.model ? st.model : "?"));
  } catch (e) {
    api.error("tick 失败: " + (e && e.message ? e.message : e));
  }
}

module.exports = {
  async start(api) {
    api.log("发梢抖动已启动（每 8 秒一次）");
    timer = setInterval(() => { void tick(api); }, 8000);
  },
  async stop() {
    if (timer) { clearInterval(timer); timer = null; }
  },
};
