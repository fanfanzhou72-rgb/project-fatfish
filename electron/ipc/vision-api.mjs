// Project Fatfish 肥鱼计划 · 视觉 API（给外部 MCP 客户端用的 HTTP 中转）
//
// 为什么要这一层：
//   DSH 被当作独立进程 spawn 起来，它拿不到 Electron 的 desktopCapturer。
//   所以桌宠在自己进程内起一个小 HTTP 服务，把 screen.mjs 的能力暴露出去，
//   外部的 pet-mcp-server.mjs 再转发过来。
//
// 设计取舍：
//   · 只监听 127.0.0.1，配一个启动时随机生成的 token，请求必须带 Authorization。
//   · 不做 AI 视觉判断 —— 截图原样返回，怎么点由调用方的模型决定。
//     （之前的 clickOnScreen 用二分/直出定位，那是给「自然语言目标」用的；
//       这里给的是像素坐标，走不通那条路也不需要。）
//   · 端口被占用时自动 +1 重试，最多 10 次，把最终端口写进 endpoint 文件。

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { captureScreen, click as mouseClick, typeText, pressKey, scroll as mouseScroll, drag as mouseDrag, waitUserIdle } from "./screen.mjs";
import { captureCamera, listCameras } from "./camera.mjs";
import { listMemory, readMemory, writeMemory, appendMemory } from "../memory-folder.mjs";
import { normalizeNotesCfg, listFolders, treeNotes, searchNotes, readNote } from "../notes-folder.mjs";

const MAX_BODY = 8 * 1024 * 1024;

/**
 * 起一个视觉 API 服务。
 * @param {object} o
 * @param {number} [o.port=9478]   起始端口
 * @param {string} o.endpointPath   把 {url, token, pid} 写到这里，给 MCP server 读
 * @param {Function} [o.log]
 */
export async function startVisionApi({ port = 9478, endpointPath, log = () => {}, userDataDir = null, evalInRenderer = null } = {}) {
  const token = crypto.randomBytes(24).toString("hex");

  /** 读 desk-pet.json 的 notes 段。每次都重读，改了立即生效。 */
  const readNotesCfg = () => {
    if (!userDataDir) return { error: "userDataDir 没传进来" };
    try {
      const cfgPath = path.join(userDataDir, "desk-pet.json");
      const raw = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
      return { cfg: normalizeNotesCfg(raw && raw.notes) };
    } catch (e) {
      return { error: "读配置失败：" + String((e && e.message) || e) };
    }
  };

  // ---- 各个动作 ----
  const ops = {
    // ---- 姿态 / 表情（0.4.6）：转发到渲染层的 window.__pet ----
    // 这些不能走 screen.mjs —— 改的是 Live2D 的物理输入参数，只有渲染进程能碰。
    async face(a) {
      if (!evalInRenderer) return { ok: false, error: "渲染层通道没接上" };
      const name = String((a && a.emotion) || "").slice(0, 40);
      const intensity = Number.isFinite(Number(a && a.intensity)) ? Math.max(0, Math.min(1, Number(a.intensity))) : 1;
      const code = "(window.__pet && window.__pet.setEmotion) ? (window.__pet.setEmotion(" + JSON.stringify(name) + "," + intensity + "), { ok: true, emotion: " + JSON.stringify(name) + ", intensity: " + intensity + " }) : null";
      const r = await evalInRenderer(code);
      return r || { ok: false, error: "渲染层还没就绪" };
    },
    async emotionList() {
      if (!evalInRenderer) return { ok: false, error: "渲染层通道没接上" };
      const r = await evalInRenderer("(window.__pet && window.__pet.emotionNames) ? window.__pet.emotionNames : null");
      return r ? { ok: true, emotions: r } : { ok: false, error: "渲染层还没就绪" };
    },
    async pose(a) {
      if (!evalInRenderer) return { ok: false, error: "渲染层通道没接上" };
      const spec = a && typeof a === "object" ? a : {};
      const ALLOW = ["headTurn", "headNod", "headTilt", "bodyLean", "bodySide", "eyeX", "eyeY"];
      const clean = {};
      for (const k of ALLOW) {
        const v = spec[k];
        if (v === null) clean[k] = null;
        else if (typeof v === "number" && Number.isFinite(v)) clean[k] = Math.max(-1, Math.min(1, v));
      }
      const code = "(window.__pet && window.__pet.pose) ? window.__pet.pose(" + JSON.stringify(clean) + ") : null";
      const r = await evalInRenderer(code);
      return r ? { ok: true, pose: r } : { ok: false, error: "渲染层还没就绪" };
    },
    async poseClear() {
      if (!evalInRenderer) return { ok: false, error: "渲染层通道没接上" };
      const r = await evalInRenderer("(window.__pet && window.__pet.poseClear) ? window.__pet.poseClear() : null");
      return r !== null ? { ok: true, pose: r } : { ok: false, error: "渲染层还没就绪" };
    },
    async poseState() {
      if (!evalInRenderer) return { ok: false, error: "渲染层通道没接上" };
      const r = await evalInRenderer("(window.__pet && window.__pet.poseState) ? window.__pet.poseState() : null");
      return r !== null ? { ok: true, pose: r } : { ok: false, error: "渲染层还没就绪" };
    },

    // ---- 记忆文件夹（0.4.6）：她能主动读写自己的记忆 ----
    async memoryList() {
      if (!userDataDir) return { ok: false, error: "userDataDir 没传进来" };
      return listMemory(userDataDir);
    },
    async memoryRead(a) {
      if (!userDataDir) return { ok: false, error: "userDataDir 没传进来" };
      return readMemory(userDataDir, a && a.name, { maxChars: Number(a && a.maxChars) || 8000 });
    },
    async memoryWrite(a) {
      if (!userDataDir) return { ok: false, error: "userDataDir 没传进来" };
      return writeMemory(userDataDir, a && a.name, a && a.text);
    },
    async memoryAppend(a) {
      if (!userDataDir) return { ok: false, error: "userDataDir 没传进来" };
      return appendMemory(userDataDir, a && a.name, a && a.text, { dated: a && a.dated !== false });
    },

    // ---- 外部记忆文件夹（0.4.6）：用户自己的笔记/资料，她只读 ----
    async notesList() {
      const c = readNotesCfg();
      if (c.error) return { ok: false, error: c.error };
      return listFolders(c.cfg);
    },
    async notesTree(a) {
      const c = readNotesCfg();
      if (c.error) return { ok: false, error: c.error };
      return treeNotes(c.cfg, { folder: Number(a && a.folder) || 0, depth: Number(a && a.depth) || 2 });
    },
    async notesSearch(a) {
      const c = readNotesCfg();
      if (c.error) return { ok: false, error: c.error };
      return searchNotes(c.cfg, { query: a && a.query, folder: a && a.folder != null ? Number(a.folder) : null, maxResults: a && a.maxResults });
    },
    async notesRead(a) {
      const c = readNotesCfg();
      if (c.error) return { ok: false, error: c.error };
      return readNote(c.cfg, { path: a && a.path, folder: Number(a && a.folder) || 0 });
    },

    async screenshot(a) {
      const shot = await captureScreen({
        display: Number(a.display) || 0,
        rect: a.rect && typeof a.rect === "object" ? a.rect : null,
        maxWidth: Math.max(320, Math.min(3840, Number(a.maxWidth) || 1600)),
        format: a.format === "png" ? "png" : "jpeg",
        quality: Math.max(30, Math.min(95, Number(a.quality) || 82)),
      });
      if (!shot || !shot.ok) return { ok: false, error: String((shot && shot.error) || "截屏失败") };
      return {
        ok: true,
        // 原样给 MCP 客户端，它自己决定转成 image content 还是别的
        image: shot.data,
        mimeType: shot.format === "png" ? "image/png" : "image/jpeg",
        width: shot.width,
        height: shot.height,
        display: shot.displayBounds
          ? { x: shot.displayBounds.x, y: shot.displayBounds.y, w: shot.displayBounds.width, h: shot.displayBounds.height }
          : null,
      };
    },
    /**
     * 拍一张现实世界的照片（摄像头）。
     * 和 screenshot 并列：一个看屏幕，一个看他身边。
     * args: { deviceId, maxWidth, format, quality, mirror, warmupMs }
     */
    async camera(a) {
      const r = await captureCamera({
        deviceId: String((a && a.deviceId) || ""),
        // 1280 起：暗处靠分辨率补细节，眼镜框这种细线条 640 宽会糊成一团
        maxWidth: Math.max(160, Math.min(2048, Number(a && a.maxWidth) || 1280)),
        format: a && a.format === "png" ? "png" : "jpeg",
        quality: Math.max(30, Math.min(95, Number(a && a.quality) || 82)),
        mirror: !!(a && a.mirror),
        warmupMs: Number.isFinite(Number(a && a.warmupMs)) ? Number(a.warmupMs) : 900,
      }, { log });
      return r;
    },
    /** 摄像头列表 */
    async cameraList() {
      return await listCameras({ log });
    },

    async click(a) {
      const idle = await waitUserIdle(1500, 10000);
      if (!idle.ok) return { ok: false, error: idle.reason };
      const x = Number(a.x), y = Number(a.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, error: "click 需要数字坐标 x / y" };
      const r = await mouseClick({ x, y, button: String(a.button || "left"), clicks: Number(a.clicks) || 1 });
      if (!r.ok) return { ok: false, error: r.error };
      return { ok: true, text: "点了 " + Math.round(x) + "," + Math.round(y) };
    },

    async move(a) {
      const idle = await waitUserIdle(1500, 10000);
      if (!idle.ok) return { ok: false, error: idle.reason };
      const { moveTo } = await import("./screen.mjs");
      await moveTo(Number(a.x), Number(a.y));
      return { ok: true, text: "光标移到 " + Math.round(Number(a.x)) + "," + Math.round(Number(a.y)) };
    },

    async type(a) {
      const idle = await waitUserIdle(1500, 10000);
      if (!idle.ok) return { ok: false, error: idle.reason };
      const r = await typeText(String(a.text || ""));
      if (!r.ok) return { ok: false, error: r.error };
      return { ok: true, text: "打了 " + r.typed + " 个字" + (r.method === "clipboard" ? "（走剪贴板）" : "") };
    },

    async key(a) {
      const idle = await waitUserIdle(1200, 8000);
      if (!idle.ok) return { ok: false, error: idle.reason };
      const name = String(a.name || "").trim().toUpperCase();
      if (!name) return { ok: false, error: "key 需要 name" };
      await pressKey(name);
      return { ok: true, text: "按了 " + name };
    },

    async scroll(a) {
      const idle = await waitUserIdle(1200, 8000);
      if (!idle.ok) return { ok: false, error: idle.reason };
      const r = await mouseScroll({
        delta: Number(a.delta) || 0,
        x: a.x != null ? Number(a.x) : null,
        y: a.y != null ? Number(a.y) : null,
      });
      if (!r.ok) return { ok: false, error: r.error };
      return { ok: true, text: "滚了 " + r.delta + " 格" };
    },

    async drag(a) {
      const idle = await waitUserIdle(1200, 8000);
      if (!idle.ok) return { ok: false, error: idle.reason };
      const r = await mouseDrag({
        fromX: Number(a.fromX), fromY: Number(a.fromY),
        toX: Number(a.toX), toY: Number(a.toY),
        button: String(a.button || "left"),
      });
      if (!r.ok) return { ok: false, error: r.error };
      return { ok: true, text: "从 " + a.fromX + "," + a.fromY + " 拖到 " + a.toX + "," + a.toY };
    },

    async wait(a) {
      const sec = Math.max(0.1, Math.min(60, Number(a.seconds) || 2));
      await new Promise((r) => setTimeout(r, Math.round(sec * 1000)));
      return { ok: true, text: "等了 " + sec + " 秒" };
    },
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("请求体太大")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(obj));
    };

    // 认证：只认 Authorization: Bearer <token>
    const auth = String(req.headers["authorization"] || "");
    if (auth !== "Bearer " + token) return send(401, { ok: false, error: "unauthorized" });

    if (req.method === "GET" && req.url === "/ping") {
      return send(200, { ok: true, ops: Object.keys(ops) });
    }

    if (req.method !== "POST") return send(405, { ok: false, error: "只接受 POST" });

    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); }
    catch { return send(400, { ok: false, error: "body 不是合法 JSON" }); }

    const op = String(body && body.op || "");
    const fn = ops[op];
    if (!fn) return send(404, { ok: false, error: "不认识的 op：" + op + "（可用：" + Object.keys(ops).join("/") + "）" });

    try {
      const r = await fn(body.args || {});
      // 截图带 base64，别写进日志
      if (op === "screenshot") log("[vision-api]", op, r.ok ? r.width + "x" + r.height : "失败");
      else log("[vision-api]", op, JSON.stringify(r).slice(0, 160));
      return send(r.ok === false ? 400 : 200, r);
    } catch (e) {
      log("[vision-api] 异常", op, String((e && e.message) || e));
      return send(500, { ok: false, error: String((e && e.message) || e).slice(0, 300) });
    }
  });

  // 端口占用就往后挪
  let actualPort = port;
  let lastErr = null;
  for (let i = 0; i < 10; i++) {
    try {
      await new Promise((resolve, reject) => {
        const onErr = (e) => { server.removeListener("listening", onOk); reject(e); };
        const onOk = () => { server.removeListener("error", onErr); resolve(); };
        server.once("error", onErr);
        server.once("listening", onOk);
        server.listen(port + i, "127.0.0.1");
      });
      actualPort = port + i;
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) throw lastErr;

  const url = "http://127.0.0.1:" + actualPort;

  // 把端点写出来给 MCP server 读
  try {
    if (endpointPath) {
      fs.mkdirSync(path.dirname(endpointPath), { recursive: true });
      fs.writeFileSync(endpointPath, JSON.stringify({ url, port: actualPort, token, pid: process.pid, at: Date.now() }, null, 2), "utf8");
    }
  } catch (e) {
    log("[vision-api] 写 endpoint 失败", String((e && e.message) || e));
  }

  log("[vision-api] 已启动", url, "· 端点写到", endpointPath);

  return {
    port: actualPort,
    url,
    token,
    close() { try { server.close(); } catch {} },
  };
}
