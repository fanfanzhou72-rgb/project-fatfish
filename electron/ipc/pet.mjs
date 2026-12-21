// IPC · 桌宠行为域：动作播放 / 对话流式输出等「正在忙」的上报，直接参与帧率档位判定
import { ipcMain } from "electron";

export function register(ctx) {
  // 渲染进程（或后续的 AI / TTS 模块）报「我在干活」，ACTIVE 档期间不降帧
  ipcMain.on("pet:activity", (_e, name, on) => {
    if (typeof name !== "string" || !name) return;
    ctx.setActivity(name, !!on);
    ctx.log("activity", name, on ? "开始" : "结束", "-> 活动集合", JSON.stringify([...ctx.getActivities()]));
    ctx.applyFps("activity:" + name);
  });
}
