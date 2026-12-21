// IPC · 应用级域：退出 / 开发者工具 / 版本信息 / 设置
import { ipcMain, app } from "electron";

export function register(ctx) {
  ipcMain.on("pet:quit", () => ctx.quitApp());
  ipcMain.on("pet:devtools", () => {
    const win = ctx.getWin();
    if (win && !win.isDestroyed()) win.webContents.toggleDevTools();
  });
  ipcMain.on("pet:settings", () => ctx.openSettings());
  ipcMain.handle("pet:info", () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    platform: process.platform,
  }));
}
