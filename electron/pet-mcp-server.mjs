// Project Fatfish 肥鱼计划 · 桌宠 MCP server
//
// 被 DSH（或任何 MCP 客户端）当独立进程 spawn，走 stdio + JSON-RPC 2.0。
//
// 分工：
//   · 截图 / 点击 / 打字 / 按键 / 滚轮 / 拖拽  → 转发给桌宠的 vision-api（127.0.0.1:9478）
//     因为这些要用 Electron 的 desktopCapturer 和 koffi，只有桌宠主进程里有。
//   · 列窗口 / 切前台 → 本进程直接跑 PowerShell
//     这两件事不需要 Electron，本进程做更省一层转发。
//
// 端点从 vision-api 写出来的 endpoint 文件读，找不到就报错让人先开桌宠。

import { createInterface } from "node:readline";
import { exec } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROTOCOL_VERSION = "2024-11-05";
const ENDPOINT_CANDIDATES = [
  path.join(os.homedir(), "AppData", "Roaming", "大肥鱼桌宠", "vision-endpoint.json"),
  path.join(os.homedir(), ".dafeiyu-vision.json"),
];

/** 读 endpoint（拿 url + token） */
function loadEndpoint() {
  for (const p of ENDPOINT_CANDIDATES) {
    try {
      if (!fs.existsSync(p)) continue;
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      if (j && j.url && j.token) return j;
    } catch {}
  }
  return null;
}

/** 调一次 vision-api */
async function callVision(op, args) {
  const ep = loadEndpoint();
  if (!ep) {
    throw new Error("找不到桌宠的视觉端点（vision-endpoint.json）。先把桌宠打开。");
  }
  const r = await fetch(ep.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + ep.token,
    },
    body: JSON.stringify({ op, args: args || {} }),
    signal: AbortSignal.timeout(60000),
  });
  const j = await r.json().catch(() => ({ ok: false, error: "返回不是 JSON" }));
  return j;
}

/** 跑一段 PowerShell，返回 stdout */
function ps(command, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const full = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; " + command;
    exec(full, { timeout: timeoutMs, windowsHide: true, shell: "powershell.exe", maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(String(stderr || err.message || err).slice(0, 400)));
        else resolve(String(stdout || ""));
      });
  });
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------
const TOOLS = [
  {
    name: "pet_screenshot",
    description: "截取屏幕，返回图片。整屏或指定区域。用于「看看屏幕上有什么」「找按钮在哪」。",
    inputSchema: {
      type: "object",
      properties: {
        display: { type: "number", description: "显示器序号，默认 0（主屏）" },
        maxWidth: { type: "number", description: "缩放宽度的上限，默认 1600" },
        x: { type: "number", description: "只截这一块：左上角 x" },
        y: { type: "number", description: "只截这一块：左上角 y" },
        w: { type: "number", description: "只截这一块：宽" },
        h: { type: "number", description: "只截这一块：高" },
      },
    },
  },
  {
    name: "pet_click",
    description: "在屏幕像素坐标处点击。坐标从 pet_screenshot 返回的图片里判断（注意换算到原始屏幕尺寸）。",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "屏幕 x 坐标（不是图片坐标）" },
        y: { type: "number", description: "屏幕 y 坐标" },
        button: { type: "string", enum: ["left", "right", "middle"], description: "默认 left" },
        clicks: { type: "number", description: "点几次，1-3，默认 1" },
      },
      required: ["x", "y"],
    },
  },
  {
    name: "pet_type",
    description: "往当前焦点输入文字。中英文都行（中文走剪贴板粘贴）。",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", description: "要输入的文字" } },
      required: ["text"],
    },
  },
  {
    name: "pet_key",
    description: "按一个键或组合键，如 ENTER / TAB / ALT+F4 / CTRL+S。",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "键名，组合用 + 连接" } },
      required: ["name"],
    },
  },
  {
    name: "pet_scroll",
    description: "在某处滚动滚轮。",
    inputSchema: {
      type: "object",
      properties: {
        delta: { type: "number", description: "格数，正数向上、负数向下" },
        x: { type: "number" }, y: { type: "number" },
      },
      required: ["delta"],
    },
  },
  {
    name: "pet_drag",
    description: "从一点拖到另一点（拖文件、拖滚动条、拖窗口）。坐标是屏幕像素。",
    inputSchema: {
      type: "object",
      properties: {
        fromX: { type: "number" }, fromY: { type: "number" },
        toX: { type: "number" }, toY: { type: "number" },
        button: { type: "string", enum: ["left", "right", "middle"], description: "默认 left" },
      },
      required: ["fromX", "fromY", "toX", "toY"],
    },
  },
  {
    name: "pet_memory",
    description: "读写你自己的记忆文件夹。action=list 看有哪些文件；read 读一个；write 整个覆盖；append 追加一行（自动加日期）。记忆文件是给人看的 Markdown，写在 %APPDATA%\\大肥鱼桌宠\\memory\\ 下面。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "list / read / write / append" },
        name: { type: "string", description: "文件名：索引 / 用户 / 我自己 / 关系 / 做过的 / 在做的 / 坑" },
        text: { type: "string", description: "write 和 append 时的内容" },
        maxChars: { type: "number", description: "read 时最多读多少字，默认 8000" },
      },
      required: ["action"],
    },
  },
  {
    name: "pet_notes",
    description: "读用户接入的外部记忆文件夹（他自己的笔记/资料库）。只读，不能写。action=list 看接入了哪些文件夹；tree 看目录树；search 全文搜关键词；read 读一个文件。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "list / tree / search / read" },
        folder: { type: "number", description: "第几个文件夹（list 返回的 index），默认 0" },
        depth: { type: "number", description: "tree 的层数，默认 2" },
        query: { type: "string", description: "search 的关键词" },
        path: { type: "string", description: "read 的文件路径（相对文件夹根）" },
        maxResults: { type: "number", description: "search 最多返回几条" },
      },
      required: ["action"],
    },
  },
  {
    name: "pet_face",
    description: "切换表情。可用表情见 pet_emotions。也接受情绪词：开心/难过/生气/惊讶/害羞/累了/平常。传「无」清除。",
    inputSchema: { type: "object", properties: { emotion: { type: "string", description: "表情名或情绪词" }, intensity: { type: "number", description: "0~1，默认 1" } }, required: ["emotion"] },
  },
  {
    name: "pet_emotions",
    description: "列出所有可用表情名。改表情前先调这个，别自己编名字。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "pet_pose",
    description: "摆姿态：转头、低头、歪头、身体前后倾、左右移、移视线。只传要改的字段，其余保持。传 null 清该字段。",
    inputSchema: { type: "object", properties: {
      headTurn: { type: "number", description: "-1 左 / +1 右（转头）" },
      headNod: { type: "number", description: "-1 抬头 / +1 低头" },
      headTilt: { type: "number", description: "-1 向左歪 / +1 向右歪" },
      bodyLean: { type: "number", description: "-1 前倾 / +1 后仰" },
      bodySide: { type: "number", description: "-1 左移 / +1 右移" },
      eyeX: { type: "number", description: "-1 看左 / +1 看右" },
      eyeY: { type: "number", description: "-1 看上 / +1 看下" },
    } },
  },
  {
    name: "pet_pose_clear",
    description: "清除全部姿态，交还给鼠标跟随。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "pet_pose_state",
    description: "读当前姿态。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "pet_windows",
    description: "列出当前所有带窗口的进程（id / 名字 / 标题）。判断某个程序开没开用它，比看窗口标题可靠。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "pet_focus",
    description: "把某个窗口切到前台。target 传标题里的词或进程名。",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string", description: "标题关键字或进程名" } },
      required: ["target"],
    },
  },
];

// ---------------------------------------------------------------------------
// 工具实现
// ---------------------------------------------------------------------------
async function callTool(name, args) {
  const a = args || {};

  if (name === "pet_screenshot") {
    const rect = (a.x != null && a.y != null && a.w != null && a.h != null)
      ? { x: Number(a.x), y: Number(a.y), width: Number(a.w), height: Number(a.h) }
      : null;
    const r = await callVision("screenshot", {
      display: a.display, maxWidth: a.maxWidth, rect,
    });
    if (!r.ok) return { content: [{ type: "text", text: "截图失败：" + (r.error || "未知") }], isError: true };
    return {
      content: [
        { type: "image", data: r.image, mimeType: r.mimeType || "image/jpeg" },
        {
          type: "text",
          text: "截图 " + r.width + "x" + r.height +
            (r.display ? "（对应原始屏幕 " + r.display.w + "x" + r.display.h +
              (r.display.x || r.display.y ? "，原点 " + r.display.x + "," + r.display.y : "") + "）" : "") +
            "。点之前把图片坐标按比例换算成原始屏幕坐标。",
        },
      ],
    };
  }

  if (name === "pet_click") {
    const r = await callVision("click", { x: a.x, y: a.y, button: a.button, clicks: a.clicks });
    return { content: [{ type: "text", text: r.ok ? r.text : "点击失败：" + r.error }], isError: !r.ok };
  }

  if (name === "pet_type") {
    const r = await callVision("type", { text: a.text });
    return { content: [{ type: "text", text: r.ok ? r.text : "输入失败：" + r.error }], isError: !r.ok };
  }

  if (name === "pet_key") {
    const r = await callVision("key", { name: a.name });
    return { content: [{ type: "text", text: r.ok ? r.text : "按键失败：" + r.error }], isError: !r.ok };
  }

  if (name === "pet_scroll") {
    const r = await callVision("scroll", { delta: a.delta, x: a.x, y: a.y });
    return { content: [{ type: "text", text: r.ok ? r.text : "滚动失败：" + r.error }], isError: !r.ok };
  }

  if (name === "pet_drag") {
    const r = await callVision("drag", {
      fromX: a.fromX, fromY: a.fromY, toX: a.toX, toY: a.toY, button: a.button,
    });
    return { content: [{ type: "text", text: r.ok ? r.text : "拖拽失败：" + r.error }], isError: !r.ok };
  }

  if (name === "pet_memory") {
    const act = String(a.action || "list").toLowerCase();
    if (act === "list") {
      const r = await callVision("memoryList", {});
      if (!r.ok) return { content: [{ type: "text", text: "读记忆目录失败：" + r.error }], isError: true };
      const lines = (r.files || []).map((f) => "· " + f.label + "  " + f.file + "  " + (f.exists ? f.size + " 字节" : "（还没建）") + "\n  " + f.desc);
      return { content: [{ type: "text", text: "你的记忆文件夹：" + r.root + "\n\n" + lines.join("\n") }], isError: false };
    }
    if (act === "read") {
      const r = await callVision("memoryRead", { name: a.name, maxChars: a.maxChars });
      if (!r.ok) return { content: [{ type: "text", text: "读不到：" + r.error }], isError: true };
      return { content: [{ type: "text", text: "【" + r.label + "】" + r.file + "（" + r.chars + " 字）\n\n" + r.text }], isError: false };
    }
    if (act === "write") {
      const r = await callVision("memoryWrite", { name: a.name, text: a.text });
      if (!r.ok) return { content: [{ type: "text", text: "写不进：" + r.error }], isError: true };
      return { content: [{ type: "text", text: "已写入 " + r.file + "（" + r.chars + " 字）" }], isError: false };
    }
    if (act === "append") {
      const r = await callVision("memoryAppend", { name: a.name, text: a.text });
      if (!r.ok) return { content: [{ type: "text", text: "追加失败：" + r.error }], isError: true };
      return { content: [{ type: "text", text: "已追加到 " + r.file + "：\n" + r.line }], isError: false };
    }
    return { content: [{ type: "text", text: "action 只能是 list / read / write / append" }], isError: true };
  }

  if (name === "pet_notes") {
    const act = String(a.action || "list").toLowerCase();
    if (act === "list") {
      const r = await callVision("notesList", {});
      if (!r.ok) return { content: [{ type: "text", text: r.error }], isError: true };
      const lines = (r.folders || []).map((f) =>
        f.index + ". " + f.path + "\n   " + (f.exists ? (f.files + " 个文件，" + f.matched + " 个可读，" + (f.bytes / 1048576).toFixed(1) + "MB") : "路径不存在"));
      return { content: [{ type: "text", text: "接入的外部记忆：" + (lines.length ? "\n\n" + lines.join("\n\n") : "（还没配）") }], isError: false };
    }
    if (act === "tree") {
      const r = await callVision("notesTree", { folder: a.folder, depth: a.depth });
      if (!r.ok) return { content: [{ type: "text", text: r.error }], isError: true };
      return { content: [{ type: "text", text: r.tree }], isError: false };
    }
    if (act === "search") {
      const r = await callVision("notesSearch", { query: a.query, folder: a.folder, maxResults: a.maxResults });
      if (!r.ok) return { content: [{ type: "text", text: r.error }], isError: true };
      if (!r.hits || !r.hits.length) return { content: [{ type: "text", text: "关键词「" + r.query + "」扫了 " + r.scanned + " 个文件，一条都没命中。" }], isError: false };
      const body = r.hits.map((h, i) => (i + 1) + ". " + h.path + "（第 " + h.line + " 行）\n" + (h.around || []).map((l) => "   " + l.n + "│ " + l.text).join("\n")).join("\n\n");
      return { content: [{ type: "text", text: "找到 " + r.total + " 条（扫了 " + r.scanned + " 个文件）：\n\n" + body }], isError: false };
    }
    if (act === "read") {
      const r = await callVision("notesRead", { path: a.path, folder: a.folder });
      if (!r.ok) return { content: [{ type: "text", text: r.error }], isError: true };
      return { content: [{ type: "text", text: "【" + r.path + "】" + r.chars + " 字 / " + r.lines + " 行\n\n" + r.text }], isError: false };
    }
    return { content: [{ type: "text", text: "action 只能是 list / tree / search / read" }], isError: true };
  }

  if (name === "pet_face") {
    const r = await callVision("face", { emotion: a.emotion, intensity: a.intensity });
    return { content: [{ type: "text", text: r.ok ? ("换了表情：" + (r.emotion || a.emotion)) : ("换表情失败：" + r.error) }], isError: !r.ok };
  }
  if (name === "pet_emotions") {
    const r = await callVision("emotionList", {});
    return { content: [{ type: "text", text: r.ok ? ("可用表情（" + r.emotions.length + " 个）：" + r.emotions.join("、") + "\n\n也可以是情绪词：开心 难过 生气 惊讶 害羞 累了 平常") : ("读取失败：" + r.error) }], isError: !r.ok };
  }
  if (name === "pet_pose") {
    const spec = { headTurn: a.headTurn, headNod: a.headNod, headTilt: a.headTilt, bodyLean: a.bodyLean, bodySide: a.bodySide, eyeX: a.eyeX, eyeY: a.eyeY };
    const r = await callVision("pose", spec);
    return { content: [{ type: "text", text: r.ok ? ("姿态已设：" + JSON.stringify(r.pose)) : ("设姿态失败：" + r.error) }], isError: !r.ok };
  }
  if (name === "pet_pose_clear") {
    const r = await callVision("poseClear", {});
    return { content: [{ type: "text", text: r.ok ? "姿态已清除，交还鼠标跟随" : ("失败：" + r.error) }], isError: !r.ok };
  }
  if (name === "pet_pose_state") {
    const r = await callVision("poseState", {});
    return { content: [{ type: "text", text: r.ok ? ("当前姿态：" + JSON.stringify(r.pose)) : ("读取失败：" + r.error) }], isError: !r.ok };
  }

  if (name === "pet_windows") {
    try {
      const out = await ps(
        "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | " +
        "Select-Object Id, ProcessName, @{N='Title';E={$_.MainWindowTitle}} | ConvertTo-Json -Compress"
      );
      let list = [];
      try { const j = JSON.parse(out.trim() || "[]"); list = Array.isArray(j) ? j : [j]; } catch {}
      const rows = list.filter((x) => x && String(x.Title || "").trim());
      if (!rows.length) return { content: [{ type: "text", text: "现在没有带窗口的进程。" }] };
      const text = rows.map((x) => "  " + x.Id + "  " + x.ProcessName + "  「" + String(x.Title).slice(0, 60) + "」").join("\n");
      return { content: [{ type: "text", text: "带窗口的进程（" + rows.length + " 个）：\n" + text }] };
    } catch (e) {
      return { content: [{ type: "text", text: "列窗口失败：" + String((e && e.message) || e).slice(0, 200) }], isError: true };
    }
  }

  if (name === "pet_focus") {
    const t = String(a.target || "").trim().replace(/'/g, "''");
    if (!t) return { content: [{ type: "text", text: "没说切哪个窗口" }], isError: true };
    try {
      const out = await ps(
        'Add-Type @"' + "\n" +
        "using System;\n" +
        "using System.Runtime.InteropServices;\n" +
        "public class W { [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h); }\n" +
        '"@; ' + "\n" +
        "$p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -like '*" + t + "*' -or $_.ProcessName -like '*" + t + "*') } | Select-Object -First 1; " +
        "if ($p) { [void][W]::SetForegroundWindow($p.MainWindowHandle); 'ok ' + $p.ProcessName + ' ' + $p.Id } else { 'notfound' }"
      );
      const s = out.trim();
      if (s.startsWith("ok")) return { content: [{ type: "text", text: "已切到前台：" + s.slice(3).trim() }] };
      return { content: [{ type: "text", text: "没找到标题或进程名含「" + a.target + "」的窗口。先用 pet_windows 看看都有什么。" }], isError: true };
    } catch (e) {
      return { content: [{ type: "text", text: "切窗口失败：" + String((e && e.message) || e).slice(0, 200) }], isError: true };
    }
  }

  return { content: [{ type: "text", text: "没有这个工具：" + name }], isError: true };
}

// ---------------------------------------------------------------------------
// JSON-RPC over stdio
// ---------------------------------------------------------------------------
const send = (msg) => { process.stdout.write(JSON.stringify(msg) + "\n"); };

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }
  if (msg.id == null) return;   // 通知，不用回

  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });

  try {
    switch (msg.method) {
      case "initialize":
        reply({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "dafeiyu-pet", version: "0.4.5" },
        });
        break;

      case "tools/list":
        reply({ tools: TOOLS });
        break;

      case "tools/call": {
        const name = String((msg.params && msg.params.name) || "");
        const args = (msg.params && msg.params.arguments) || {};
        const r = await callTool(name, args);
        reply(r);
        break;
      }

      default:
        fail(-32601, "不支持的方法：" + msg.method);
    }
  } catch (e) {
    fail(-32000, String((e && e.message) || e).slice(0, 300));
  }
});

process.stderr.write("桌宠 MCP server 已启动，等 DSH 连接\n");
